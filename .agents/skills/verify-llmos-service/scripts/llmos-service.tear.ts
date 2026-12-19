/**
 * Tear MBT model of how `llmos service serve` processes start, stop, and crash
 * on one host (1:1 port of the service lifecycle specification).
 *
 * Three starter processes (`s1`, `s2`, `s3`) compete to hold the start lock,
 * probe `service.sock`, remove a dead socket file, bind, release the lock,
 * serve, and later close. Up to `MAX_CRASHES = 1` process may crash (SIGKILL)
 * at any step.
 *
 * Under `lock: "kernel"` (the real code), `KernelAcquire`, `Release`, and
 * `Crash` exercise the real `tryLock()` SQLite exclusive transaction in
 * `cli/src/lock.ts` on a per-trial `service.lock.db` file inside `ctx.dataDir`.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";
import { type HeldLock, tryLock } from "../../../../cli/src/lock.ts";

export const PROCS = ["s1", "s2", "s3"] as const;
export type Proc = (typeof PROCS)[number];

export const NO_PROC = "none" as const;
export type MaybeProc = Proc | typeof NO_PROC;
export type LockContent = MaybeProc | "";

export const MAX_CRASHES = 1;

export const PCS = [
  "start",
  "write",
  "read",
  "rmlock",
  "probe",
  "rmsock",
  "bind",
  "relServe",
  "relExit",
  "relFail",
  "serving",
  "closeRm",
  "done",
  "dead",
] as const;
export type Pc = (typeof PCS)[number];

const VALID_PROCS: ReadonlySet<string> = new Set(PROCS);
const VALID_PCS: ReadonlySet<string> = new Set(PCS);

/** The steps between taking the start lock and releasing it. */
export const HOLDING: ReadonlySet<Pc> = new Set<Pc>([
  "write",
  "probe",
  "rmsock",
  "bind",
  "relServe",
  "relExit",
  "relFail",
]);

export type LockMode = "kernel" | "file";

export interface VariantConfig {
  readonly lock: LockMode;
  readonly closeRemoves: boolean;
}

export const BUG_VARIANTS: Readonly<Record<string, VariantConfig>> = {
  "file-close-removes": { lock: "file", closeRemoves: true },
  "file-lock": { lock: "file", closeRemoves: false },
  "close-removes": { lock: "kernel", closeRemoves: true },
};

function resolveConfig(bug: string | undefined): VariantConfig {
  if (bug === undefined) return { lock: "kernel", closeRemoves: false };
  const found = BUG_VARIANTS[bug];
  if (!found) {
    throw new Error(
      `unknown bug variant "${bug}"; expected one of: ${Object.keys(BUG_VARIANTS).join(", ")}`,
    );
  }
  return found;
}

export interface LockFileState {
  readonly creator: MaybeProc;
  readonly content: LockContent;
}

const NO_FILE: LockFileState = { creator: NO_PROC, content: NO_PROC };

function isNoFile(file: LockFileState): boolean {
  return file.creator === NO_PROC && file.content === NO_PROC;
}

export type Action =
  | { readonly op: "FileCreate"; readonly proc: Proc }
  | { readonly op: "FileWrite"; readonly proc: Proc }
  | { readonly op: "FileRead"; readonly proc: Proc }
  | { readonly op: "FileBreak"; readonly proc: Proc }
  | { readonly op: "KernelAcquire"; readonly proc: Proc }
  | { readonly op: "Probe"; readonly proc: Proc }
  | { readonly op: "RemoveSocket"; readonly proc: Proc }
  | { readonly op: "Bind"; readonly proc: Proc }
  | { readonly op: "Release"; readonly proc: Proc }
  | { readonly op: "Close"; readonly proc: Proc }
  | { readonly op: "CloseRemove"; readonly proc: Proc }
  | { readonly op: "Crash"; readonly proc: Proc };

export interface ClusterSnap {
  readonly config: VariantConfig;
  readonly pc: Record<Proc, Pc>;
  readonly lockFile: LockFileState;
  readonly kernelHolder: MaybeProc;
  readonly socket: MaybeProc;
  readonly listening: readonly Proc[];
  readonly crashes: number;
  readonly brokeLock: boolean;
  readonly brokeSocket: boolean;
  readonly unexpectedLockBusy: boolean;
  readonly lastEvents: readonly string[];
}

class ServiceCluster {
  private readonly pc: Record<Proc, Pc> = { s1: "start", s2: "start", s3: "start" };
  private lockFile: LockFileState = NO_FILE;
  private kernelHolder: MaybeProc = NO_PROC;
  private socket: MaybeProc = NO_PROC;
  private readonly listening = new Set<Proc>();
  private crashes = 0;
  private brokeLock = false;
  private brokeSocket = false;
  private unexpectedLockBusy = false;
  private lastEvents: string[] = [];
  private readonly heldLocks = new Map<Proc, HeldLock>();

  constructor(
    readonly config: VariantConfig,
    private readonly lockPath: string,
  ) {}

  /** A lock file whose creator is still between its open and its release. */
  private liveLock(file: LockFileState): boolean {
    return !isNoFile(file) && file.creator !== NO_PROC && HOLDING.has(this.pc[file.creator]);
  }

  /** The socket file at the path belongs to a service that still listens. */
  private liveSocket(): boolean {
    return this.socket !== NO_PROC && this.listening.has(this.socket);
  }

  step(action: Action): { op: Action["op"]; proc: Proc; pc: Pc } {
    this.lastEvents = [];
    const p = action.proc;
    switch (action.op) {
      case "FileCreate": {
        if (isNoFile(this.lockFile)) {
          this.lockFile = { creator: p, content: "" };
          this.pc[p] = "write";
        } else {
          this.pc[p] = "read";
        }
        this.lastEvents.push("file-create");
        break;
      }
      case "FileWrite": {
        if (this.lockFile.creator === p) {
          this.lockFile = { creator: this.lockFile.creator, content: p };
        }
        this.pc[p] = "probe";
        this.lastEvents.push("file-write");
        break;
      }
      case "FileRead": {
        if (isNoFile(this.lockFile)) {
          this.pc[p] = "start";
        } else if (
          this.lockFile.content === "" ||
          (this.lockFile.content !== NO_PROC && this.pc[this.lockFile.content] === "dead")
        ) {
          this.pc[p] = "rmlock";
        } else {
          this.pc[p] = "start";
        }
        this.lastEvents.push("file-read");
        break;
      }
      case "FileBreak": {
        this.brokeLock = this.brokeLock || this.liveLock(this.lockFile);
        this.lockFile = NO_FILE;
        this.pc[p] = "start";
        this.lastEvents.push("file-break");
        break;
      }
      case "KernelAcquire": {
        // Real exclusive SQLite transaction via cli/src/lock.ts.
        const wasFree = this.heldLocks.size === 0;
        const held = tryLock(this.lockPath);
        if (held === null) {
          if (wasFree) this.unexpectedLockBusy = true;
          this.lastEvents.push("kernel-acquire-busy");
        } else {
          this.heldLocks.set(p, held);
          this.kernelHolder = p;
          this.pc[p] = "probe";
          this.lastEvents.push("kernel-acquire");
        }
        break;
      }
      case "Probe": {
        const live = this.liveSocket();
        if (live) {
          this.pc[p] = "relExit";
          this.lastEvents.push("probe-live");
        } else {
          if (this.socket !== NO_PROC) this.lastEvents.push("probe-stale");
          this.pc[p] = "rmsock";
          this.lastEvents.push("probe-dead");
        }
        break;
      }
      case "RemoveSocket": {
        this.brokeSocket = this.brokeSocket || this.liveSocket();
        this.socket = NO_PROC;
        this.pc[p] = "bind";
        this.lastEvents.push("remove-socket");
        break;
      }
      case "Bind": {
        if (this.socket === NO_PROC) {
          this.socket = p;
          this.listening.add(p);
          this.pc[p] = "relServe";
          this.lastEvents.push("bind");
        } else {
          this.pc[p] = "relFail";
          this.lastEvents.push("bind-fail");
        }
        break;
      }
      case "Release": {
        const prev = this.pc[p];
        if (this.config.lock === "file") {
          this.brokeLock =
            this.brokeLock || (this.lockFile.creator !== p && this.liveLock(this.lockFile));
          this.lockFile = NO_FILE;
        } else {
          const held = this.heldLocks.get(p);
          if (held) {
            held.release();
            this.heldLocks.delete(p);
          }
          if (this.kernelHolder === p) {
            const remaining = this.heldLocks.keys().next().value;
            this.kernelHolder = remaining ?? NO_PROC;
          }
        }
        this.pc[p] = prev === "relServe" ? "serving" : "done";
        this.lastEvents.push("release");
        if (prev === "relServe") this.lastEvents.push("release-serve");
        else if (prev === "relExit") this.lastEvents.push("release-exit");
        break;
      }
      case "Close": {
        this.brokeSocket = this.brokeSocket || (this.socket !== p && this.liveSocket());
        this.socket = NO_PROC;
        this.listening.delete(p);
        this.pc[p] = this.config.closeRemoves ? "closeRm" : "done";
        this.lastEvents.push("close");
        break;
      }
      case "CloseRemove": {
        this.brokeSocket = this.brokeSocket || this.liveSocket();
        this.socket = NO_PROC;
        this.pc[p] = "done";
        this.lastEvents.push("close-remove");
        break;
      }
      case "Crash": {
        const wasServing = this.pc[p] === "serving";
        const wasHolding = HOLDING.has(this.pc[p]);
        const wasListening = this.listening.has(p);
        this.crashes += 1;
        this.listening.delete(p);
        if (this.config.lock === "kernel") {
          const held = this.heldLocks.get(p);
          if (held) {
            // Kernel drops the SQLite lock when the process dies.
            held.release();
            this.heldLocks.delete(p);
          }
          if (this.kernelHolder === p) {
            const remaining = this.heldLocks.keys().next().value;
            this.kernelHolder = remaining ?? NO_PROC;
          }
        }
        this.pc[p] = "dead";
        if (wasHolding) this.lastEvents.push("crash-holding");
        if (wasListening) this.lastEvents.push("crash-listening");
        if (wasServing) this.lastEvents.push("crash-serving");
        if (!wasHolding && !wasListening) this.lastEvents.push("crash-idle");
        break;
      }
    }
    return { op: action.op, proc: p, pc: this.pc[p] };
  }

  snapshot(): ClusterSnap {
    return {
      config: this.config,
      pc: { ...this.pc },
      lockFile: { ...this.lockFile },
      kernelHolder: this.kernelHolder,
      socket: this.socket,
      listening: [...this.listening].sort(),
      crashes: this.crashes,
      brokeLock: this.brokeLock,
      brokeSocket: this.brokeSocket,
      unexpectedLockBusy: this.unexpectedLockBusy,
      lastEvents: [...this.lastEvents],
    };
  }

  close(): void {
    for (const held of this.heldLocks.values()) held.release();
    this.heldLocks.clear();
  }
}

const clusterHost = host<
  ServiceCluster,
  Action,
  { op: Action["op"]; proc: Proc; pc: Pc },
  ClusterSnap
>({
  open(ctx) {
    const config = resolveConfig(ctx.bug);
    mkdirSync(ctx.dataDir, { recursive: true, mode: 0o700 });
    return new ServiceCluster(config, join(ctx.dataDir, "service.lock.db"));
  },
  act(cluster, action) {
    return cluster.step(action);
  },
  observe(cluster) {
    return cluster.snapshot();
  },
  close(cluster) {
    cluster.close();
  },
});

export default test<Action, undefined, { cluster: typeof clusterHost }>({
  id: "llmos-service",
  description:
    "Concurrent `llmos service serve` starts, idle stops, and crashes leave one reachable service and never break a live lock or socket.",
  maxSteps: 32,
  bug: "file-close-removes",
  cover: {
    "kernel-acquire": 50,
    "kernel-acquire-busy": 10,
    "probe-live": 10,
    "probe-dead": 50,
    "probe-stale": 5,
    "remove-socket": 50,
    bind: 50,
    release: 50,
    "release-serve": 50,
    "release-exit": 10,
    close: 25,
    "crash-holding": 10,
    "crash-listening": 10,
    "crash-serving": 5,
  },
  hosts: { cluster: clusterHost },
  choices(w): Choice<Action>[] {
    const snap = w.snapshots.cluster;
    const { config, pc, kernelHolder, crashes } = snap;
    const out: Choice<Action>[] = [];

    for (const proc of PROCS) {
      const state = pc[proc];
      if (state === "done" || state === "dead") continue;

      if (config.lock === "file") {
        if (state === "start") out.push(choice({ op: "FileCreate", proc }, 12));
        else if (state === "write") out.push(choice({ op: "FileWrite", proc }, 6));
        else if (state === "read") out.push(choice({ op: "FileRead", proc }, 12));
        else if (state === "rmlock") out.push(choice({ op: "FileBreak", proc }, 12));
      } else if (state === "start") {
        // Attempt real tryLock both when free (progress) and while held (SQLITE_BUSY contention).
        out.push(choice({ op: "KernelAcquire", proc }, kernelHolder === NO_PROC ? 12 : 4));
      }

      if (state === "probe") out.push(choice({ op: "Probe", proc }, 12));
      else if (state === "rmsock") out.push(choice({ op: "RemoveSocket", proc }, 12));
      else if (state === "bind") out.push(choice({ op: "Bind", proc }, 12));
      else if (state === "relServe" || state === "relExit" || state === "relFail") {
        out.push(choice({ op: "Release", proc }, 12));
      } else if (state === "serving") out.push(choice({ op: "Close", proc }, 6));
      else if (state === "closeRm") out.push(choice({ op: "CloseRemove", proc }, 6));

      if (crashes < MAX_CRASHES) {
        // Keep every legal Crash enabled, while weighting active crashes so trials don't spend
        // their single crash on an idle starter before any process holds the lock or serves.
        const crashWeight = state === "serving" ? 10 : HOLDING.has(state) ? 3 : 1;
        out.push(choice({ op: "Crash", proc }, crashWeight));
      }
    }

    return out;
  },
  act(w, action) {
    w.hosts.cluster.send(action);
  },
  check(w) {
    const snap = w.snapshots.cluster;

    // 1. TypeOK
    const pcsValid = PROCS.every((p) => VALID_PCS.has(snap.pc[p]));
    const socketValid = snap.socket === NO_PROC || VALID_PROCS.has(snap.socket);
    const listeningValid = snap.listening.every((p) => VALID_PROCS.has(p));
    const holderValid = snap.kernelHolder === NO_PROC || VALID_PROCS.has(snap.kernelHolder);
    const lockFileValid =
      (snap.lockFile.creator === NO_PROC || VALID_PROCS.has(snap.lockFile.creator)) &&
      (snap.lockFile.content === NO_PROC ||
        snap.lockFile.content === "" ||
        VALID_PROCS.has(snap.lockFile.content));
    const crashesValid = snap.crashes >= 0 && snap.crashes <= MAX_CRASHES;
    assert(
      pcsValid && socketValid && listeningValid && holderValid && lockFileValid && crashesValid,
      "TypeOK",
      `state outside domain: ${JSON.stringify(snap)}`,
    );

    // Real SQLite tryLock must never return SQLITE_BUSY when no process holds the lock.
    assert(
      !snap.unexpectedLockBusy,
      "MutualExclusion",
      "tryLock returned SQLITE_BUSY while no process held the lock",
    );

    // 2. MutualExclusion: at most one starter is between taking the start lock and releasing it.
    const holders = PROCS.filter((p) => HOLDING.has(snap.pc[p]));
    assert(
      holders.length <= 1,
      "MutualExclusion",
      `multiple starters hold the start lock: ${holders.join(", ")}`,
    );

    // 3. NoOrphan: every service that listens is the one bound at service.sock.
    const orphans = snap.listening.filter((p) => snap.socket !== p);
    assert(
      orphans.length === 0,
      "NoOrphan",
      `listening service(s) ${orphans.join(", ")} orphaned (service.sock=${snap.socket})`,
    );

    // 4. NoLiveLockBroken: nobody removes a lock file that its creator still holds.
    assert(!snap.brokeLock, "NoLiveLockBroken", "a process removed a live start lock");

    // 5. NoLiveSocketDeleted: nobody removes the socket file of another service that still listens.
    assert(!snap.brokeSocket, "NoLiveSocketDeleted", "a process removed a live service's socket");

    // Record reach probes for the transition that just ran.
    for (const tag of snap.lastEvents) w.collect(tag);
  },
});

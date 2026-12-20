/**
 * Model-based verification of the sync lock (`tryLock` in `cli/src/lock.ts`,
 * used by `withLock` in `cli/src/hooks/sync.ts`, memory project lock in
 * `cli/src/memory.ts`, service start lock in `cli/src/service.ts`, and
 * `withNoteLock` in `cli/src/write.ts`).
 *
 * Direct TypeScript port of the lock state machine into `@anomaly/tear`:
 * - `lock: "kernel"` is the code: exclusive SQLite transaction (`BEGIN EXCLUSIVE`),
 *   released by `db.close()` or dropped by the kernel on crash.
 * - `lock: "rm"` is the pre-token mutant: stale lock removed with `rmSync(path)`
 *   and unguarded release.
 * - `lock: "token"` is the pre-kernel mutant: `openSync(path, "wx")` + token,
 *   stale takeover via `renameSync` / `linkSync`, token-checked release. Holds
 *   for 2 runs, breaks `MutualExclusion` for 3 runs racing over a stale lock.
 */

import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";

type LockMode = "kernel" | "rm" | "token";
export type SyncLockRule = "MutualExclusion";

type LockPc =
  | "create"
  | "stat"
  | "rmStale"
  | "rename"
  | "statTaken"
  | "linkBack"
  | "rmTakenLive"
  | "rmTakenStale"
  | "hold"
  | "readOwn"
  | "rmPath"
  | "release"
  | "done";

interface SyncLockConfig {
  runs: readonly string[];
  lock: LockMode;
}

type LockAction =
  | { op: "InitClean" }
  | { op: "InitOrphan" }
  | { op: "Create"; run: string }
  | { op: "Stat"; run: string }
  | { op: "RmStale"; run: string }
  | { op: "Rename"; run: string }
  | { op: "StatTaken"; run: string }
  | { op: "LinkBack"; run: string }
  | { op: "RmTakenLive"; run: string }
  | { op: "RmTakenStale"; run: string }
  | { op: "Work"; run: string }
  | { op: "ReadOwn"; run: string }
  | { op: "RmPath"; run: string }
  | { op: "Release"; run: string }
  | { op: "Crash"; run: string };

interface WeightedChoice {
  action: LockAction;
  weight: number;
}

interface SyncLockSnap {
  choices: WeightedChoice[];
  lastEvents: string[];
  holders: string[];
}

const NO_FILE = "none";
const ORPHAN = "orphan";

function isStale(file: string): boolean {
  return file === ORPHAN;
}

class SyncLockModel {
  readonly cfg: SyncLockConfig;
  initialized: boolean;
  path: string;
  taken: Record<string, string>;
  pc: Record<string, LockPc>;
  attempt: Record<string, number>;
  lastEvents: string[];

  constructor(cfg: SyncLockConfig) {
    this.cfg = cfg;
    // Kernel locks have no orphan file on disk; file-lock mutants start in
    // either `{NoFile, "orphan"}` via an explicit step-1 choice.
    this.initialized = cfg.lock === "kernel";
    this.path = NO_FILE;
    this.taken = {};
    this.pc = {};
    this.attempt = {};
    for (const r of cfg.runs) {
      this.taken[r] = NO_FILE;
      this.pc[r] = "create";
      this.attempt[r] = 0;
    }
    this.lastEvents = [];
  }

  private emit(tag: string): void {
    if (!this.lastEvents.includes(tag)) this.lastEvents.push(tag);
  }

  private nextAttempt(r: string): void {
    if ((this.attempt[r] ?? 0) === 0) {
      this.attempt[r] = 1;
      this.pc[r] = "create";
    } else {
      this.pc[r] = "done";
    }
  }

  enabledChoices(): WeightedChoice[] {
    if (!this.initialized) {
      return [
        { action: { op: "InitClean" }, weight: 1 },
        { action: { op: "InitOrphan" }, weight: 3 },
      ];
    }

    const out: WeightedChoice[] = [];
    for (const r of this.cfg.runs) {
      const pc = this.pc[r];
      switch (pc) {
        case "create":
          out.push({ action: { op: "Create", run: r }, weight: 2 });
          break;
        case "stat":
          out.push({ action: { op: "Stat", run: r }, weight: 2 });
          break;
        case "rmStale":
          out.push({ action: { op: "RmStale", run: r }, weight: 2 });
          break;
        case "rename":
          out.push({ action: { op: "Rename", run: r }, weight: 2 });
          break;
        case "statTaken":
          out.push({ action: { op: "StatTaken", run: r }, weight: 2 });
          break;
        case "linkBack":
          out.push({ action: { op: "LinkBack", run: r }, weight: 2 });
          break;
        case "rmTakenLive":
          out.push({ action: { op: "RmTakenLive", run: r }, weight: 2 });
          break;
        case "rmTakenStale":
          out.push({ action: { op: "RmTakenStale", run: r }, weight: 2 });
          break;
        case "hold":
          out.push({ action: { op: "Work", run: r }, weight: 1 });
          if (this.cfg.lock === "kernel") {
            out.push({ action: { op: "Crash", run: r }, weight: 1 });
          }
          break;
        case "readOwn":
          out.push({ action: { op: "ReadOwn", run: r }, weight: 2 });
          break;
        case "rmPath":
          out.push({ action: { op: "RmPath", run: r }, weight: 2 });
          break;
        case "release":
          out.push({ action: { op: "Release", run: r }, weight: 2 });
          break;
        case "done":
        case undefined:
          break;
      }
    }
    return out;
  }

  step(action: LockAction): string {
    this.lastEvents = [];
    switch (action.op) {
      case "InitClean":
        this.initialized = true;
        this.path = NO_FILE;
        return action.op;
      case "InitOrphan":
        this.initialized = true;
        this.path = ORPHAN;
        return action.op;
      case "Create": {
        const r = action.run;
        if (this.path === NO_FILE) {
          this.path = r;
          this.pc[r] = "hold";
          this.emit("lock-acquire");
        } else {
          this.pc[r] = this.cfg.lock === "kernel" ? "done" : "stat";
          this.emit("lock-contend");
        }
        return `${action.op}(${r})`;
      }
      case "Stat": {
        const r = action.run;
        if (this.path !== NO_FILE && !isStale(this.path)) {
          this.pc[r] = "done";
        } else {
          this.pc[r] = this.cfg.lock === "token" ? "rename" : "rmStale";
        }
        return `${action.op}(${r})`;
      }
      case "RmStale": {
        const r = action.run;
        this.path = NO_FILE;
        this.nextAttempt(r);
        return `${action.op}(${r})`;
      }
      case "Rename": {
        const r = action.run;
        if (this.path === NO_FILE) {
          this.nextAttempt(r);
        } else {
          this.taken[r] = this.path;
          this.path = NO_FILE;
          this.pc[r] = "statTaken";
        }
        return `${action.op}(${r})`;
      }
      case "StatTaken": {
        const r = action.run;
        this.pc[r] = isStale(this.taken[r] ?? NO_FILE) ? "rmTakenStale" : "linkBack";
        return `${action.op}(${r})`;
      }
      case "LinkBack": {
        const r = action.run;
        if (this.path === NO_FILE) {
          this.path = this.taken[r] ?? NO_FILE;
        }
        this.pc[r] = "rmTakenLive";
        this.emit("token-link-back");
        return `${action.op}(${r})`;
      }
      case "RmTakenLive": {
        const r = action.run;
        this.taken[r] = NO_FILE;
        this.pc[r] = "done";
        return `${action.op}(${r})`;
      }
      case "RmTakenStale": {
        const r = action.run;
        this.taken[r] = NO_FILE;
        this.nextAttempt(r);
        this.emit("token-stale-takeover");
        return `${action.op}(${r})`;
      }
      case "Work": {
        const r = action.run;
        this.pc[r] =
          this.cfg.lock === "kernel" ? "release" : this.cfg.lock === "token" ? "readOwn" : "rmPath";
        return `${action.op}(${r})`;
      }
      case "ReadOwn": {
        const r = action.run;
        this.pc[r] = this.path === r ? "rmPath" : "done";
        return `${action.op}(${r})`;
      }
      case "RmPath": {
        const r = action.run;
        this.path = NO_FILE;
        this.pc[r] = "done";
        this.emit("lock-release");
        return `${action.op}(${r})`;
      }
      case "Release": {
        const r = action.run;
        this.path = NO_FILE;
        this.pc[r] = "done";
        this.emit("lock-release");
        return `${action.op}(${r})`;
      }
      case "Crash": {
        const r = action.run;
        this.path = NO_FILE;
        this.pc[r] = "done";
        this.emit("lock-crash");
        return `${action.op}(${r})`;
      }
    }
  }

  snapshot(): SyncLockSnap {
    const holders = this.cfg.runs.filter((r) => this.pc[r] === "hold");
    return {
      choices: this.enabledChoices(),
      lastEvents: [...this.lastEvents],
      holders,
    };
  }
}

function makeSyncLockTest(options: {
  id: string;
  description: string;
  config: SyncLockConfig;
  cover?: Record<string, number>;
}) {
  const lockHost = host<SyncLockModel, LockAction, string, SyncLockSnap>({
    open: () => new SyncLockModel(options.config),
    act: (model, action) => model.step(action),
    observe: (model) => model.snapshot(),
  });

  return test<LockAction, Record<string, never>, { lock: typeof lockHost }>({
    id: options.id,
    description: options.description,
    maxSteps: 36,
    ...(options.cover ? { cover: options.cover } : {}),
    hosts: { lock: lockHost },
    choices(w): Choice<LockAction>[] {
      return w.snapshots.lock.choices.map((item) => choice(item.action, item.weight));
    },
    act(w, action) {
      w.hosts.lock.send(action);
    },
    check(w) {
      const snap = w.snapshots.lock;
      for (const tag of snap.lastEvents) {
        w.collect(tag);
      }
      assert(
        snap.holders.length <= 1,
        "MutualExclusion",
        `multiple runs hold the lock concurrently: ${snap.holders.join(", ")}`,
      );
    },
  });
}

const KERNEL_COVER: Record<string, number> = {
  "lock-acquire": 0,
  "lock-contend": 0,
  "lock-release": 0,
  "lock-crash": 0,
};

export const lockCode2Runs = makeSyncLockTest({
  id: "lock-code-2-runs",
  description: "lock, code (Lock=kernel), 2 runs",
  config: { runs: ["s1", "s2"], lock: "kernel" },
  cover: KERNEL_COVER,
});

export const lockCode3Runs = makeSyncLockTest({
  id: "lock-code-3-runs",
  description: "lock, code (Lock=kernel), 3 runs",
  config: { runs: ["s1", "s2", "s3"], lock: "kernel" },
  cover: KERNEL_COVER,
});

export const lockRm2Runs = makeSyncLockTest({
  id: "lock-rm-2-runs",
  description: "lock, rm mutant (Lock=rm), 2 runs -> MutualExclusion breaks",
  config: { runs: ["s1", "s2"], lock: "rm" },
});

export const lockToken2Runs = makeSyncLockTest({
  id: "lock-token-2-runs",
  description: "lock, token-file mutant (Lock=token), 2 runs -> MutualExclusion holds",
  config: { runs: ["s1", "s2"], lock: "token" },
  cover: {
    "lock-acquire": 0,
    "lock-contend": 0,
    "lock-release": 0,
    "token-link-back": 0,
    "token-stale-takeover": 0,
  },
});

export const lockToken3Runs = makeSyncLockTest({
  id: "lock-token-3-runs",
  description: "lock, token-file mutant (Lock=token), 3 runs -> MutualExclusion breaks",
  config: { runs: ["s1", "s2", "s3"], lock: "token" },
});

export default lockCode2Runs;

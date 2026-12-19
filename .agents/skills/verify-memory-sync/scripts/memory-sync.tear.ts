/**
 * Model-based verification of the shared-memory Git sync (`syncOnStop` in
 * `cli/src/hooks/sync.ts` and `pushNotes` in `cli/src/digest.ts`, both through
 * `publish` in `cli/src/git.ts`) in one vault checkout with its other writers
 * and remote.
 *
 * A commit is a set of parent IDs and a tree (a set of changes, each its own
 * file; content only grows, so a change missing from a later tree was
 * reverted).
 *
 * Direct TypeScript port of the commit-DAG state machine into `@anomaly/tear`.
 */

import { assert, type Choice, choice, host, test } from "@anomaly/tear/mbt";

type DigestMode = "none" | "publish" | "legacy-rebase";
type IdsMode = "fixed" | "names";
export type MemorySyncRule = "TypeOK" | "NoRemoteRevert" | "NoLocalLoss" | "OnlyCheckedPush";

type SyncPc =
  | "gate"
  | "lock"
  | "commit"
  | "fetch"
  | "readOrigin"
  | "readTip"
  | "ffOrigin"
  | "mergeTree"
  | "commitTree"
  | "ffMerge"
  | "push"
  | "nBehind"
  | "nAhead"
  | "nFF"
  | "nMergeTree"
  | "nCommitTree"
  | "nFFMerge"
  | "nCheck"
  | "nPush"
  | "release"
  | "done";

type DigestPc = "commit" | "fetch" | "detach" | "replay" | "push" | "done";

interface Commit {
  par: number[];
  tree: Set<string>;
}

interface MemorySyncConfig {
  runs: readonly string[];
  memEdits: readonly string[];
  remoteEdits: readonly string[];
  privateEdits: readonly string[];
  digestEdits: readonly string[];
  digest: DigestMode;
  ids: IdsMode;
  mutex: boolean;
}

type SyncAction =
  | { op: "SGate"; run: string }
  | { op: "SLock"; run: string }
  | { op: "SCommit"; run: string }
  | { op: "SFetch"; run: string }
  | { op: "SFail"; run: string }
  | { op: "SReadOrigin"; run: string }
  | { op: "SReadTip"; run: string }
  | { op: "SFFOrigin"; run: string }
  | { op: "SMergeTree"; run: string }
  | { op: "SMergeTreeConflict"; run: string }
  | { op: "SCommitTree"; run: string }
  | { op: "SFFMerge"; run: string }
  | { op: "SPush"; run: string }
  | { op: "SPushFail"; run: string }
  | { op: "SNBehind"; run: string }
  | { op: "SNAhead"; run: string }
  | { op: "SNFF"; run: string }
  | { op: "SNMergeTree"; run: string }
  | { op: "SNMergeTreeConflict"; run: string }
  | { op: "SNCommitTree"; run: string }
  | { op: "SNFFMerge"; run: string }
  | { op: "SNCheck"; run: string }
  | { op: "SNPush"; run: string }
  | { op: "SNPushFail"; run: string }
  | { op: "SRelease"; run: string }
  | { op: "RemotePush"; edit: string }
  | { op: "UserCommit"; edit: string }
  | { op: "UserFetch" }
  | { op: "DCommit" }
  | { op: "DFetch" }
  | { op: "DRebase" }
  | { op: "DReplay" }
  | { op: "DReplayAbort" }
  | { op: "DPush" }
  | { op: "DPushFail" };

interface WeightedChoice {
  action: SyncAction;
  weight: number;
}

interface MemorySyncSnap {
  choices: WeightedChoice[];
  lastEvents: string[];
  violations: Partial<Record<MemorySyncRule, string>>;
}

const NONE = 0;
const NO_RUN = "none";
const DG = "digest";

function unionSets(a: Iterable<string>, b: Iterable<string>): Set<string> {
  const out = new Set<string>(a);
  for (const item of b) out.add(item);
  return out;
}

function isSubset(sub: Iterable<string>, sup: Set<string>): boolean {
  for (const item of sub) {
    if (!sup.has(item)) return false;
  }
  return true;
}

class MemorySyncModel {
  readonly cfg: MemorySyncConfig;
  readonly procs: string[];
  readonly memory: Set<string>;
  readonly digestAllowed: Set<string>;

  cs: Commit[];
  remote: number;
  tracking: number;
  branch: number;
  detached: number;
  wtMem: Set<string>;
  made: Set<string>;
  holder: string;
  spc: Record<string, SyncPc>;
  paths: Record<string, string[]>;
  origin: Record<string, number>;
  tip: Record<string, number>;
  mtree: Record<string, string[]>;
  mid: Record<string, number>;
  dpc: DigestPc;
  dorig: number;
  dup: number;
  lastEvents: string[];

  constructor(cfg: MemorySyncConfig) {
    this.cfg = cfg;
    this.procs = cfg.digest === "publish" ? [...cfg.runs, DG] : [...cfg.runs];
    this.memory = unionSets(cfg.memEdits, cfg.remoteEdits);
    this.digestAllowed = unionSets(this.memory, cfg.digestEdits);

    // 1-indexed commit IDs: commit 1 is the initial empty root commit.
    this.cs = [{ par: [], tree: new Set() }];
    this.remote = 1;
    this.tracking = 1;
    this.branch = 1;
    this.detached = NONE;
    this.wtMem = new Set(cfg.memEdits);
    this.made = new Set(cfg.memEdits);
    this.holder = NO_RUN;

    this.spc = {};
    this.paths = {};
    this.origin = {};
    this.tip = {};
    this.mtree = {};
    this.mid = {};
    for (const r of this.procs) {
      // Dg starts at commit: the digest runs no sync gate and takes no lock.
      this.spc[r] = r === DG ? "commit" : "gate";
      this.paths[r] = [];
      this.origin[r] = NONE;
      this.tip[r] = NONE;
      this.mtree[r] = [];
      this.mid[r] = NONE;
    }

    this.dpc = cfg.digest === "legacy-rebase" ? "commit" : "done";
    this.dorig = NONE;
    this.dup = NONE;
    this.lastEvents = [];
  }

  private commit(id: number): Commit {
    const c = this.cs[id - 1];
    if (!c) throw new Error(`missing commit ${id}`);
    return c;
  }

  private head(): number {
    return this.detached !== NONE ? this.detached : this.branch;
  }

  private tree(id: number): Set<string> {
    return this.commit(id).tree;
  }

  private isMerge(id: number): boolean {
    return this.commit(id).par.length > 1;
  }

  private anc(id: number): Set<number> {
    const seen = new Set<number>();
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === undefined || seen.has(cur)) continue;
      seen.add(cur);
      for (const p of this.commit(cur).par) {
        if (!seen.has(p)) stack.push(p);
      }
    }
    return seen;
  }

  /** What a non-merge commit changed against its parents. */
  private chg(id: number): Set<string> {
    const c = this.commit(id);
    const parentUnion = new Set<string>();
    for (const p of c.par) {
      for (const item of this.tree(p)) parentUnion.add(item);
    }
    const diff = new Set<string>();
    for (const item of c.tree) {
      if (!parentUnion.has(item)) diff.add(item);
    }
    return diff;
  }

  /** `git rev-list --count a..b` > 0 */
  private count(a: number, b: number): boolean {
    const ancA = this.anc(a);
    for (const x of this.anc(b)) {
      if (!ancA.has(x)) return true;
    }
    return false;
  }

  private allowed(r: string): Set<string> {
    return r === DG ? this.digestAllowed : this.memory;
  }

  /**
   * `changedBetween(base, tip)` in `publish`: paths outside what run `r` may
   * push that non-merge commits `base..tip` touch, plus (for `ids === "fixed"`)
   * the net diff between `base` and `tip`.
   */
  private others(r: string, base: number, tip: number): Set<string> {
    const ancBase = this.anc(base);
    const log = new Set<string>();
    for (const x of this.anc(tip)) {
      if (!ancBase.has(x) && !this.isMerge(x)) {
        for (const item of this.chg(x)) log.add(item);
      }
    }
    const touched = new Set<string>(log);
    if (this.cfg.ids === "fixed") {
      const tTip = this.tree(tip);
      const tBase = this.tree(base);
      for (const item of tTip) {
        if (!tBase.has(item)) touched.add(item);
      }
      for (const item of tBase) {
        if (!tTip.has(item)) touched.add(item);
      }
    }
    const ok = this.allowed(r);
    const out = new Set<string>();
    for (const item of touched) {
      if (!ok.has(item)) out.add(item);
    }
    return out;
  }

  private addCommit(parents: number[], tree: Iterable<string>): number {
    // Parents are a set in TLA+ (`{HEAD, tracking}` deduplicates when equal).
    const par = [...new Set(parents)];
    this.cs.push({ par, tree: new Set(tree) });
    return this.cs.length;
  }

  private setHead(c: number): void {
    if (this.detached !== NONE) this.detached = c;
    else this.branch = c;
  }

  private canPush(c: number): boolean {
    return this.anc(c).has(this.remote);
  }

  private rebasePicks(): Set<string> {
    const ancDup = this.anc(this.dup);
    const picks = new Set<string>();
    for (const x of this.anc(this.dorig)) {
      if (!ancDup.has(x) && !this.isMerge(x)) {
        for (const item of this.chg(x)) picks.add(item);
      }
    }
    return picks;
  }

  private emit(tag: string): void {
    if (!this.lastEvents.includes(tag)) this.lastEvents.push(tag);
  }

  private checkConcurrentSync(): void {
    if (this.cfg.mutex) return;
    let active = 0;
    for (const r of this.cfg.runs) {
      const pc = this.spc[r];
      if (pc !== "gate" && pc !== "lock" && pc !== "done") active += 1;
    }
    if (active >= 2) this.emit("concurrent-sync");
  }

  enabledChoices(): WeightedChoice[] {
    const out: WeightedChoice[] = [];

    // Weight one-shot external writers and lock-skip probes lower than active
    // actor pipelines so early, mid-merge, pre-push, and post-push phases
    // (including behind-only fast-forward on a second run) all receive steady
    // coverage without changing any enabled transition.
    const anySyncActive = this.cfg.runs.some((p) => {
      const state = this.spc[p];
      return state !== "gate" && state !== "done";
    });
    const waitingBehindPush = this.branch === this.remote && this.branch > 1;
    for (const r of this.procs) {
      const pc = this.spc[r];
      switch (pc) {
        case "gate": {
          const gateWeight =
            this.wtMem.size === 0 && this.count(this.tracking, this.head())
              ? 6
              : anySyncActive
                ? 1
                : 4;
          out.push({ action: { op: "SGate", run: r }, weight: gateWeight });
          break;
        }
        case "lock": {
          const wouldSkip = this.cfg.mutex && this.holder !== NO_RUN;
          const noPaths = (this.paths[r]?.length ?? 0) === 0;
          const lockWeight = wouldSkip ? 1 : noPaths && anySyncActive ? 1 : 7;
          out.push({ action: { op: "SLock", run: r }, weight: lockWeight });
          break;
        }
        case "commit": {
          if (r === DG) {
            out.push({ action: { op: "SCommit", run: r }, weight: waitingBehindPush ? 1 : 2 });
            break;
          }
          const noPaths = (this.paths[r]?.length ?? 0) === 0;
          const otherPushing = this.procs.some((p) => {
            if (p === r) return false;
            const state = this.spc[p];
            return state !== "gate" && state !== "lock" && state !== "done";
          });
          out.push({
            action: { op: "SCommit", run: r },
            weight: noPaths && (otherPushing || waitingBehindPush) ? 1 : 8,
          });
          break;
        }
        case "fetch": {
          const noPaths = r !== DG && (this.paths[r]?.length ?? 0) === 0;
          const waitingForRemote = noPaths && this.tracking === this.remote;
          out.push({ action: { op: "SFetch", run: r }, weight: waitingForRemote ? 1 : 8 });
          out.push({ action: { op: "SFail", run: r }, weight: 1 });
          break;
        }
        case "readOrigin":
          out.push({ action: { op: "SReadOrigin", run: r }, weight: 8 });
          break;
        case "readTip":
          out.push({ action: { op: "SReadTip", run: r }, weight: 8 });
          break;
        case "ffOrigin":
          out.push({ action: { op: "SFFOrigin", run: r }, weight: 8 });
          break;
        case "mergeTree":
          out.push({ action: { op: "SMergeTree", run: r }, weight: 8 });
          out.push({ action: { op: "SMergeTreeConflict", run: r }, weight: 1 });
          break;
        case "commitTree":
          out.push({ action: { op: "SCommitTree", run: r }, weight: 8 });
          break;
        case "ffMerge":
          out.push({ action: { op: "SFFMerge", run: r }, weight: 8 });
          break;
        case "push": {
          const o = this.origin[r] ?? NONE;
          const t = this.tip[r] ?? NONE;
          const canSend = this.others(r, o, t).size === 0 && this.canPush(t);
          out.push({ action: { op: "SPush", run: r }, weight: 8 });
          if (canSend) out.push({ action: { op: "SPushFail", run: r }, weight: 1 });
          break;
        }
        case "nBehind":
          out.push({ action: { op: "SNBehind", run: r }, weight: 6 });
          break;
        case "nAhead":
          out.push({ action: { op: "SNAhead", run: r }, weight: 6 });
          break;
        case "nFF":
          out.push({ action: { op: "SNFF", run: r }, weight: 6 });
          break;
        case "nMergeTree":
          out.push({ action: { op: "SNMergeTree", run: r }, weight: 6 });
          out.push({ action: { op: "SNMergeTreeConflict", run: r }, weight: 1 });
          break;
        case "nCommitTree":
          out.push({ action: { op: "SNCommitTree", run: r }, weight: 2 });
          break;
        case "nFFMerge":
          out.push({ action: { op: "SNFFMerge", run: r }, weight: 6 });
          break;
        case "nCheck":
          out.push({ action: { op: "SNCheck", run: r }, weight: 6 });
          break;
        case "nPush":
          out.push({ action: { op: "SNPush", run: r }, weight: 4 });
          if (this.canPush(this.head())) {
            out.push({ action: { op: "SNPushFail", run: r }, weight: 1 });
          }
          break;
        case "release":
          out.push({ action: { op: "SRelease", run: r }, weight: 8 });
          break;
        case "done":
        case undefined:
          break;
      }
    }

    const remoteWeight = waitingBehindPush ? 8 : 1;
    for (const edit of this.cfg.remoteEdits) {
      if (!this.made.has(edit)) {
        out.push({ action: { op: "RemotePush", edit }, weight: remoteWeight });
      }
    }

    for (const edit of this.cfg.privateEdits) {
      if (!this.made.has(edit)) {
        out.push({ action: { op: "UserCommit", edit }, weight: 1 });
      }
    }

    if (this.tracking !== this.remote) {
      out.push({ action: { op: "UserFetch" }, weight: 3 });
    }

    switch (this.dpc) {
      case "commit":
        out.push({ action: { op: "DCommit" }, weight: 3 });
        break;
      case "fetch":
        out.push({ action: { op: "DFetch" }, weight: 4 });
        break;
      case "detach":
        out.push({ action: { op: "DRebase" }, weight: 4 });
        break;
      case "replay":
        out.push({ action: { op: "DReplay" }, weight: 2 });
        if (this.rebasePicks().size > 0) {
          out.push({ action: { op: "DReplayAbort" }, weight: 3 });
        }
        break;
      case "push":
        out.push({ action: { op: "DPush" }, weight: 6 });
        if (this.canPush(this.branch)) {
          out.push({ action: { op: "DPushFail" }, weight: 1 });
        }
        break;
      case "done":
        break;
    }

    return out;
  }

  step(action: SyncAction): string {
    this.lastEvents = [];
    switch (action.op) {
      case "SGate": {
        const r = action.run;
        if (
          this.detached !== NONE ||
          (this.wtMem.size === 0 && !this.count(this.tracking, this.head()))
        ) {
          this.spc[r] = "done";
        } else {
          this.paths[r] = [...this.wtMem];
          this.spc[r] = "lock";
        }
        return `${action.op}(${r})`;
      }
      case "SLock": {
        const r = action.run;
        if (!this.cfg.mutex) {
          this.spc[r] = "commit";
        } else if (this.holder === NO_RUN) {
          this.holder = r;
          this.spc[r] = "commit";
        } else {
          this.spc[r] = "done";
          this.emit("lock-skip");
        }
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SCommit": {
        const r = action.run;
        if (r === DG) {
          const id = this.addCommit(
            [this.head()],
            unionSets(this.tree(this.head()), this.cfg.digestEdits),
          );
          this.setHead(id);
          for (const edit of this.cfg.digestEdits) this.made.add(edit);
          this.spc[r] = "fetch";
        } else {
          const planned = this.paths[r] ?? [];
          if (planned.length === 0) {
            this.spc[r] = "fetch";
          } else {
            const present = planned.filter((edit) => this.wtMem.has(edit));
            if (present.length === 0) {
              this.spc[r] = "release";
            } else {
              const id = this.addCommit([this.head()], unionSets(this.tree(this.head()), present));
              this.setHead(id);
              for (const edit of planned) this.wtMem.delete(edit);
              this.spc[r] = "fetch";
            }
          }
        }
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SFetch": {
        const r = action.run;
        this.tracking = this.remote;
        this.spc[r] = this.cfg.ids === "fixed" || r === DG ? "readOrigin" : "nBehind";
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SFail": {
        const r = action.run;
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SReadOrigin": {
        const r = action.run;
        this.origin[r] = this.tracking;
        this.spc[r] = "readTip";
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SReadTip": {
        const r = action.run;
        const h = this.head();
        this.tip[r] = h;
        const o = this.origin[r] ?? NONE;
        const behind = this.count(h, o);
        const ahead = this.count(o, h);
        if (behind && !ahead) this.spc[r] = "ffOrigin";
        else if (!ahead) this.spc[r] = "release";
        else if (behind) this.spc[r] = "mergeTree";
        else this.spc[r] = "push";
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SFFOrigin": {
        const r = action.run;
        const target = this.origin[r] ?? NONE;
        if (this.anc(target).has(this.head())) {
          this.setHead(target);
          this.emit("ff-origin");
        }
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SMergeTree": {
        const r = action.run;
        const o = this.origin[r] ?? NONE;
        const t = this.tip[r] ?? NONE;
        this.mtree[r] = [...unionSets(this.tree(o), this.tree(t))];
        this.spc[r] = "commitTree";
        this.emit("merge-tree");
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SMergeTreeConflict": {
        const r = action.run;
        this.spc[r] = "release";
        this.emit("merge-conflict");
        return `${action.op}(${r})`;
      }
      case "SCommitTree": {
        const r = action.run;
        const t = this.tip[r] ?? NONE;
        const o = this.origin[r] ?? NONE;
        this.mid[r] = this.addCommit([t, o], this.mtree[r] ?? []);
        this.spc[r] = "ffMerge";
        this.emit("commit-tree");
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SFFMerge": {
        const r = action.run;
        const m = this.mid[r] ?? NONE;
        if (this.anc(m).has(this.head())) {
          this.setHead(m);
          this.tip[r] = m;
          this.spc[r] = "push";
          this.emit("ff-merge");
        } else {
          this.spc[r] = "release";
        }
        this.checkConcurrentSync();
        return `${action.op}(${r})`;
      }
      case "SPush": {
        const r = action.run;
        const o = this.origin[r] ?? NONE;
        const t = this.tip[r] ?? NONE;
        const blocked = this.others(r, o, t).size > 0;
        const ff = this.canPush(t);
        if (blocked) {
          this.emit("private-note-abort");
        } else if (!ff) {
          this.emit("remote-push-race");
        } else {
          this.remote = t;
          this.tracking = t;
          this.emit("push-ok");
          if (r === DG) this.emit("digest-publish");
        }
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SPushFail": {
        const r = action.run;
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SNBehind": {
        const r = action.run;
        this.spc[r] = this.count(this.head(), this.tracking) ? "nAhead" : "nCheck";
        return `${action.op}(${r})`;
      }
      case "SNAhead": {
        const r = action.run;
        this.spc[r] = this.count(this.tracking, this.head()) ? "nMergeTree" : "nFF";
        return `${action.op}(${r})`;
      }
      case "SNFF": {
        const r = action.run;
        if (this.anc(this.tracking).has(this.head())) {
          this.setHead(this.tracking);
          this.spc[r] = "nCheck";
        } else {
          this.spc[r] = "release";
        }
        return `${action.op}(${r})`;
      }
      case "SNMergeTree": {
        const r = action.run;
        this.mtree[r] = [...unionSets(this.tree(this.tracking), this.tree(this.head()))];
        this.spc[r] = "nCommitTree";
        return `${action.op}(${r})`;
      }
      case "SNMergeTreeConflict": {
        const r = action.run;
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SNCommitTree": {
        const r = action.run;
        this.mid[r] = this.addCommit([this.head(), this.tracking], this.mtree[r] ?? []);
        this.spc[r] = "nFFMerge";
        return `${action.op}(${r})`;
      }
      case "SNFFMerge": {
        const r = action.run;
        const m = this.mid[r] ?? NONE;
        if (this.anc(m).has(this.head())) {
          this.setHead(m);
          this.spc[r] = "nCheck";
        } else {
          this.spc[r] = "release";
        }
        return `${action.op}(${r})`;
      }
      case "SNCheck": {
        const r = action.run;
        this.spc[r] = this.others(r, this.tracking, this.head()).size === 0 ? "nPush" : "release";
        return `${action.op}(${r})`;
      }
      case "SNPush": {
        const r = action.run;
        const h = this.head();
        if (this.canPush(h)) {
          this.remote = h;
          this.tracking = h;
        }
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SNPushFail": {
        const r = action.run;
        this.spc[r] = "release";
        return `${action.op}(${r})`;
      }
      case "SRelease": {
        const r = action.run;
        if (this.holder === r) this.holder = NO_RUN;
        this.spc[r] = "done";
        return `${action.op}(${r})`;
      }
      case "RemotePush": {
        const id = this.addCommit([this.remote], unionSets(this.tree(this.remote), [action.edit]));
        this.remote = id;
        this.made.add(action.edit);
        return `${action.op}(${action.edit})`;
      }
      case "UserCommit": {
        const id = this.addCommit([this.head()], unionSets(this.tree(this.head()), [action.edit]));
        this.setHead(id);
        this.made.add(action.edit);
        return `${action.op}(${action.edit})`;
      }
      case "UserFetch": {
        this.tracking = this.remote;
        return action.op;
      }
      case "DCommit": {
        const id = this.addCommit(
          [this.head()],
          unionSets(this.tree(this.head()), this.cfg.digestEdits),
        );
        this.setHead(id);
        for (const edit of this.cfg.digestEdits) this.made.add(edit);
        this.dpc = "fetch";
        return action.op;
      }
      case "DFetch": {
        this.tracking = this.remote;
        this.dup = this.remote;
        this.dpc = "detach";
        return action.op;
      }
      case "DRebase": {
        if (this.anc(this.branch).has(this.dup)) {
          this.dpc = "push";
        } else {
          this.dorig = this.branch;
          this.detached = this.dup;
          this.dpc = "replay";
        }
        return action.op;
      }
      case "DReplay": {
        const picks = this.rebasePicks();
        if (isSubset(picks, this.tree(this.detached))) {
          this.branch = this.detached;
        } else {
          this.branch = this.addCommit([this.detached], unionSets(this.tree(this.detached), picks));
        }
        this.detached = NONE;
        this.dpc = "push";
        return action.op;
      }
      case "DReplayAbort": {
        this.detached = NONE;
        this.dpc = "done";
        return action.op;
      }
      case "DPush": {
        if (this.canPush(this.branch)) {
          this.remote = this.branch;
          this.tracking = this.branch;
        }
        this.dpc = "done";
        return action.op;
      }
      case "DPushFail": {
        this.dpc = "done";
        return action.op;
      }
    }
  }

  violations(): Partial<Record<MemorySyncRule, string>> {
    const found: Partial<Record<MemorySyncRule, string>> = {};
    const n = this.cs.length;

    if (
      this.remote < 1 ||
      this.remote > n ||
      this.tracking < 1 ||
      this.tracking > n ||
      this.branch < 1 ||
      this.branch > n ||
      this.detached < 0 ||
      this.detached > n
    ) {
      found.TypeOK = `out-of-range ref (remote=${this.remote}, tracking=${this.tracking}, branch=${this.branch}, detached=${this.detached}, cs=${n})`;
    }

    const remoteTree = this.tree(this.remote);
    for (const c of this.anc(this.remote)) {
      const cTree = this.tree(c);
      if (!isSubset(cTree, remoteTree)) {
        const missing = [...cTree].filter((item) => !remoteTree.has(item));
        found.NoRemoteRevert = `remote commit ${this.remote} reverted {${missing.join(",")}} from ancestor commit ${c}`;
        break;
      }
    }

    if (this.detached === NONE) {
      const survived = unionSets(this.tree(this.branch), remoteTree);
      for (let id = 1; id <= n; id++) {
        const cTree = this.tree(id);
        if (!isSubset(cTree, survived)) {
          const lost = [...cTree].filter((item) => !survived.has(item));
          found.NoLocalLoss = `commit ${id} changes {${lost.join(",")}} missing from branch ${this.branch} and remote ${this.remote}`;
          break;
        }
      }
    }

    const leaked = this.cfg.privateEdits.filter((edit) => remoteTree.has(edit));
    if (leaked.length > 0) {
      found.OnlyCheckedPush = `remote commit ${this.remote} received private edit(s): ${leaked.join(",")}`;
    }

    return found;
  }

  snapshot(): MemorySyncSnap {
    return {
      choices: this.enabledChoices(),
      lastEvents: [...this.lastEvents],
      violations: this.violations(),
    };
  }
}

const ALL_RULES: readonly MemorySyncRule[] = [
  "TypeOK",
  "NoRemoteRevert",
  "NoLocalLoss",
  "OnlyCheckedPush",
];

function makeMemorySyncTest(options: {
  id: string;
  description: string;
  config: MemorySyncConfig;
  rules: readonly MemorySyncRule[];
  cover?: Record<string, number>;
}) {
  const syncHost = host<MemorySyncModel, SyncAction, string, MemorySyncSnap>({
    open: () => new MemorySyncModel(options.config),
    act: (model, action) => model.step(action),
    observe: (model) => model.snapshot(),
  });

  return test<SyncAction, Record<string, never>, { sync: typeof syncHost }>({
    id: options.id,
    description: options.description,
    maxSteps: 40,
    ...(options.cover ? { cover: options.cover } : {}),
    hosts: { sync: syncHost },
    choices(w): Choice<SyncAction>[] {
      return w.snapshots.sync.choices.map((item) => choice(item.action, item.weight));
    },
    act(w, action) {
      w.hosts.sync.send(action);
    },
    check(w) {
      const snap = w.snapshots.sync;
      for (const tag of snap.lastEvents) {
        w.collect(tag);
      }
      for (const rule of options.rules) {
        const reason = snap.violations[rule];
        assert(reason === undefined, rule, reason);
      }
    },
  });
}

const BASE_SYNC: MemorySyncConfig = {
  runs: ["s1", "s2"],
  memEdits: ["m1"],
  remoteEdits: ["r1", "r2"],
  privateEdits: ["p1"],
  digestEdits: ["d1"],
  digest: "none",
  ids: "fixed",
  mutex: true,
};

const BASE_DIGEST: MemorySyncConfig = {
  runs: ["s1", "s2"],
  memEdits: ["m1"],
  remoteEdits: ["r1"],
  privateEdits: ["p1"],
  digestEdits: ["d1"],
  digest: "publish",
  ids: "fixed",
  mutex: true,
};

const SYNC_REACH_COVER: Record<string, number> = {
  "ff-origin": 0,
  "merge-tree": 0,
  "commit-tree": 0,
  "ff-merge": 0,
  "merge-conflict": 0,
  "private-note-abort": 0,
  "remote-push-race": 0,
  "push-ok": 0,
};

export const syncCode = makeMemorySyncTest({
  id: "sync-code",
  description: "sync, code (Ids=fixed, Mutex=true, Digest=none)",
  config: BASE_SYNC,
  rules: ALL_RULES,
  cover: { ...SYNC_REACH_COVER, "lock-skip": 0 },
});

export const syncCodeNoLock = makeMemorySyncTest({
  id: "sync-code-no-lock",
  description: "sync, code, no lock at all (Ids=fixed, Mutex=false, Digest=none)",
  config: { ...BASE_SYNC, mutex: false },
  rules: ALL_RULES,
  cover: { ...SYNC_REACH_COVER, "concurrent-sync": 0 },
});

export const syncNamesNoRemoteRevert = makeMemorySyncTest({
  id: "sync-names-no-remote-revert",
  description: "sync, names mutant (Ids=names) -> NoRemoteRevert breaks",
  config: { ...BASE_SYNC, ids: "names" },
  rules: ["NoRemoteRevert"],
});

export const syncNamesNoLocalLoss = makeMemorySyncTest({
  id: "sync-names-no-local-loss",
  description: "sync, names mutant (Ids=names) -> NoLocalLoss breaks",
  config: { ...BASE_SYNC, ids: "names" },
  rules: ["NoLocalLoss"],
});

export const syncNamesOnlyCheckedPush = makeMemorySyncTest({
  id: "sync-names-only-checked-push",
  description: "sync, names mutant (Ids=names) -> OnlyCheckedPush breaks",
  config: { ...BASE_SYNC, ids: "names" },
  rules: ["OnlyCheckedPush"],
});

export const syncDigestCode = makeMemorySyncTest({
  id: "sync-digest-code",
  description: "sync + digest push, code (Ids=fixed, Mutex=true, Digest=publish)",
  config: BASE_DIGEST,
  rules: ALL_RULES,
  cover: { ...SYNC_REACH_COVER, "digest-publish": 0, "lock-skip": 0 },
});

export const syncDigestCodeNoLock = makeMemorySyncTest({
  id: "sync-digest-code-no-lock",
  description: "sync + digest push, code, no lock at all (Ids=fixed, Mutex=false, Digest=publish)",
  config: { ...BASE_DIGEST, mutex: false },
  rules: ALL_RULES,
  cover: { ...SYNC_REACH_COVER, "digest-publish": 0, "concurrent-sync": 0 },
});

export const syncDigestRebaseNoLocalLoss = makeMemorySyncTest({
  id: "sync-digest-rebase-no-local-loss",
  description: "sync + digest push, rebase mutant, no private notes -> NoLocalLoss breaks",
  config: { ...BASE_DIGEST, digest: "legacy-rebase", privateEdits: [] },
  rules: ["NoLocalLoss"],
});

export const syncDigestRebaseOnlyCheckedPush = makeMemorySyncTest({
  id: "sync-digest-rebase-only-checked-push",
  description: "sync + digest push, rebase mutant -> OnlyCheckedPush breaks",
  config: { ...BASE_DIGEST, digest: "legacy-rebase" },
  rules: ["OnlyCheckedPush"],
});

export default syncCode;

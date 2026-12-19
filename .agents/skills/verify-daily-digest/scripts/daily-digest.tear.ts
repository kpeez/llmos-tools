import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  assert,
  type Choice,
  expect,
  g,
  generated,
  type HostCtx,
  host,
  test,
} from "@anomaly/tear/mbt";
import {
  type Day,
  isoDate,
  MARKER_END,
  MARKER_START,
  MachineOwnedBlock,
  parseDay,
} from "../../../../cli/src/daily.ts";
import type * as DigestMod from "../../../../cli/src/digest.ts";
import { tryLock, vaultLockPath } from "../../../../cli/src/lock.ts";
import { expandDailyTemplate } from "../../../../cli/src/template.ts";
import { appendThought, createNote } from "../../../../cli/src/write.ts";

const DEFAULT_DIGEST_URL = new URL("../../../../cli/src/digest.ts", import.meta.url).href;
const digestUrl = process.env.VERIFY_DIGEST_MODULE
  ? pathToFileURL(process.env.VERIFY_DIGEST_MODULE).href
  : DEFAULT_DIGEST_URL;
const digestMod = (await import(digestUrl)) as typeof DigestMod;

const DAY = parseDay("2026-07-16") as Day;
const DATE = isoDate(DAY);
const NOTE_REL = `daily/${DATE}.md`;
const OWNERS = ["kpeez"] as const;
const DAILY_TEMPLATE =
  '---\nstatus: active\ncreated: "{{date:YYYY-MM-DD}}"\n' +
  'updated: "{{date:YYYY-MM-DD}}"\ncategories:\n  - "[[Reviews]]"\n' +
  "---\n\n# {{date:YYYY-MM-DD}}\n\n## Thoughts\n\n## Projects\n\n" +
  `${MARKER_START} -->\n${MARKER_END}\n`;

type WriterKind = "cli" | "obsidian-template" | "obsidian-bare";
type ThoughtStyle = "plain" | "wikilink" | "quote" | "multiline" | "code";
type ActivityMode = "new" | "same" | "empty";

interface MidWriteSpec {
  writer: WriterKind;
  style: ThoughtStyle;
}

type Act =
  | { op: "write_thought"; writer: WriterKind; style: ThoughtStyle }
  | {
      op: "run_digest";
      activityMode: ActivityMode;
      midWrites: MidWriteSpec[];
      retryOnce: boolean;
      neutralizeProbe: boolean;
    };

interface DigestStepRecord {
  outcome: string;
  expectedOutcome: string;
  summarizeCalls: number;
  bytesBefore: string | null;
}

interface VaultSnap {
  diskText: string | null;
  diskHash: string | null;
  written: string[];
  digestWroteNote: boolean;
  lastExpectedHash: string | null;
  lastExpectedUrl: string | null;
  lockHeldDuringSummarize: boolean;
  strayTempFiles: string[];
  lastAction: string;
  lastDigest: DigestStepRecord | null;
  lastStepProbes: string[];
  bareRefusalMutatedDisk: boolean;
}

interface TrialVault {
  trialDir: string;
  root: string;
  notePath: string;
  noteLockPath: string;
  nextThoughtId: number;
  written: string[];
  activityRev: number;
  digestRuns: number;
  digestWroteNote: boolean;
  lastExpectedHash: string | null;
  lastExpectedUrl: string | null;
  lockHeldDuringSummarize: boolean;
  lastAction: string;
  lastDigest: DigestStepRecord | null;
  lastStepProbes: string[];
  bareRefusalMutatedDisk: boolean;
}

function writeFileEnsureDir(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function formatThought(id: number, style: ThoughtStyle): string {
  switch (style) {
    case "plain":
      return `Thought-${id}: keep this daily entry.`;
    case "wikilink":
      return `Thought-${id}: follow up on [[alpha|Alpha Project]].`;
    case "quote":
      return `Thought-${id}: > quoted "note" & check #1.`;
    case "multiline":
      return `Thought-${id} first line.\nThought-${id} second line.`;
    case "code":
      return `Thought-${id}: verify \`processDay\` <!-- user-comment --> ok.`;
  }
}

function obsidianInsertThought(text: string, thought: string): string {
  const heading = "## Thoughts";
  const at = text.indexOf(heading);
  if (at === -1) throw new Error("obsidian writer: missing ## Thoughts heading");
  const start = at + heading.length;
  const rest = text.slice(start);
  const nextHeading = rest.indexOf("\n## ");
  const nextMarker = rest.indexOf(MARKER_START);
  let cut = -1;
  if (nextHeading !== -1 && nextMarker !== -1) cut = Math.min(nextHeading, nextMarker);
  else if (nextHeading !== -1) cut = nextHeading;
  else if (nextMarker !== -1) cut = nextMarker;
  const [section, tail] = cut === -1 ? [rest, ""] : [rest.slice(0, cut), rest.slice(cut)];
  const sep = tail.startsWith("\n") || tail === "" ? "" : "\n";
  return `${text.slice(0, start)}${section.replace(/\n+$/, "")}\n\n${thought.trim()}\n${sep}${tail}`;
}

function applyThought(
  vault: TrialVault,
  writer: WriterKind,
  style: ThoughtStyle,
  probes: Set<string>,
): { saved: boolean; created: boolean } {
  const existed = existsSync(vault.notePath);
  const id = vault.nextThoughtId++;
  const thought = formatThought(id, style);

  if (writer === "cli") {
    const before = existed ? readFileSync(vault.notePath, "utf8") : null;
    if (!existed) {
      createNote(vault.root, NOTE_REL, expandDailyTemplate(vault.root, DATE));
    }
    try {
      appendThought(vault.root, NOTE_REL, thought);
    } catch (error) {
      if (error instanceof MachineOwnedBlock) {
        probes.add("cli-refused-bare-note");
        const after = existsSync(vault.notePath) ? readFileSync(vault.notePath, "utf8") : null;
        if (after !== before) vault.bareRefusalMutatedDisk = true;
        return { saved: false, created: false };
      }
      throw error;
    }
    vault.written.push(thought);
    return { saved: true, created: !existed };
  }

  if (!existed) {
    const content =
      writer === "obsidian-bare"
        ? `# ${DATE}\n\n## Thoughts\n\n${thought}\n`
        : obsidianInsertThought(expandDailyTemplate(vault.root, DATE), thought);
    writeFileEnsureDir(vault.notePath, content);
    vault.written.push(thought);
    return { saved: true, created: true };
  }

  const current = readFileSync(vault.notePath, "utf8");
  writeFileSync(vault.notePath, obsidianInsertThought(current, thought));
  vault.written.push(thought);
  return { saved: true, created: false };
}

function makeGh(rev: number | null): DigestMod.Gh {
  return (args) => {
    if (args[0] === "repo" && args[1] === "list") {
      return [{ nameWithOwner: "kpeez/alpha" }];
    }
    if (rev === null) return [];
    const prNumber = 100 + rev;
    if (args[0] === "search" && args[1] === "prs" && args.includes("--merged-at")) {
      return [
        {
          number: prNumber,
          title: `Digest PR ${rev}`,
          body: `Implements change revision ${rev}.`,
          url: `https://github.com/kpeez/alpha/pull/${prNumber}`,
          repository: { nameWithOwner: "kpeez/alpha" },
          state: "merged",
        },
      ];
    }
    if (args[0] === "search" && args[1] === "commits") {
      return [
        {
          sha: `sha${rev}`,
          commit: { message: `commit revision ${rev}` },
          repository: { fullName: "kpeez/alpha" },
          url: `https://github.com/kpeez/alpha/commit/sha${rev}`,
        },
      ];
    }
    return [];
  };
}

function expectedHashForRev(vault: TrialVault, rev: number): { hash: string; url: string } {
  const gh = makeGh(rev);
  const orgRepos = digestMod.listOrgRepos(OWNERS, gh);
  const [monitored, unseen] = digestMod.readProjects(vault.root, orgRepos);
  const prNumber = 100 + rev;
  const url = `https://github.com/kpeez/alpha/pull/${prNumber}`;
  const activity: DigestMod.Activity = {
    merged_prs: [
      {
        number: prNumber,
        title: `Digest PR ${rev}`,
        body: `Implements change revision ${rev}.`,
        url,
        repository: { nameWithOwner: "kpeez/alpha" },
        state: "merged",
      },
    ],
    opened_prs: [],
    issues_created: [],
    issues_closed: [],
    commits: [
      {
        sha: `sha${rev}`,
        commit: { message: `commit revision ${rev}` },
        repository: { fullName: "kpeez/alpha" },
        url: `https://github.com/kpeez/alpha/commit/sha${rev}`,
      },
    ],
  };
  const grouped = digestMod.groupByProject(activity, monitored);
  return { hash: digestMod.blockHash(grouped, unseen), url };
}

function runDigestAction(
  vault: TrialVault,
  action: Extract<Act, { op: "run_digest" }>,
  probes: Set<string>,
): DigestStepRecord {
  const noteExistedBefore = existsSync(vault.notePath);
  const bytesBefore = noteExistedBefore ? readFileSync(vault.notePath, "utf8") : null;
  const prevDigestRuns = vault.digestRuns;

  let activeRev: number | null;
  if (action.activityMode === "empty") {
    activeRev = null;
  } else if (action.activityMode === "new" || vault.activityRev === 0) {
    vault.activityRev += 1;
    activeRev = vault.activityRev;
  } else {
    activeRev = vault.activityRev;
  }

  const gh = makeGh(activeRev);
  const target = activeRev === null ? null : expectedHashForRev(vault, activeRev);
  const hashAlreadyMatches =
    target !== null && bytesBefore !== null && digestMod.existingHash(bytesBefore) === target.hash;

  let summarizeCalls = 0;
  let midCreated = false;
  let midSavedCount = 0;

  const runMidBatch = (batch: readonly MidWriteSpec[]): void => {
    for (const mw of batch) {
      const existedBeforeWrite = existsSync(vault.notePath);
      const res = applyThought(vault, mw.writer, mw.style, probes);
      if (!res.saved) continue;
      midSavedCount += 1;
      if (!existedBeforeWrite) {
        midCreated = true;
        if (mw.writer === "cli") probes.add("mid-create-cli");
        else if (mw.writer === "obsidian-bare") probes.add("mid-create-obsidian-bare");
        else probes.add("mid-create-obsidian-template");
      } else {
        if (mw.writer === "cli") probes.add("mid-append-cli");
        else probes.add("mid-append-obsidian");
      }
    }
  };

  const summarizeCb: DigestMod.Summarizer = () => {
    summarizeCalls += 1;
    // The note lock must never be held across the slow model call.
    const held = tryLock(vault.noteLockPath);
    if (held === null) {
      vault.lockHeldDuringSummarize = true;
    } else {
      held.release();
    }

    if (action.retryOnce) {
      if (summarizeCalls === 1) {
        runMidBatch(action.midWrites.slice(0, 1));
        probes.add("digest-omission-retry");
        return "### Alpha Project\n- Draft summary that omits the required link.";
      }
      runMidBatch(action.midWrites.slice(1));
    } else if (summarizeCalls === 1) {
      runMidBatch(action.midWrites);
    }

    if (midSavedCount >= 2) probes.add("mid-multi-thought");

    const prNumber = 100 + (activeRev as number);
    const suffix = action.neutralizeProbe ? " <!-- model-comment -->" : "";
    return `### Alpha Project\n- Shipped [#${prNumber}](${target?.url}) rev ${activeRev}.${suffix}`;
  };

  const outcome = digestMod.processDay(DAY, vault.root, {
    owners: OWNERS,
    gh,
    summarize: summarizeCb,
  });

  let expectedOutcome: string;
  if (activeRev === null) {
    expectedOutcome = noteExistedBefore ? "silent (note untouched)" : "silent (no note created)";
    probes.add("digest-silent");
  } else if (hashAlreadyMatches) {
    expectedOutcome = "unchanged (hash match, no model call)";
    probes.add("digest-hash-unchanged");
  } else if (noteExistedBefore || midCreated) {
    expectedOutcome = "updated";
    vault.digestRuns += 1;
    vault.digestWroteNote = true;
    vault.lastExpectedHash = target?.hash ?? null;
    vault.lastExpectedUrl = target?.url ?? null;
    if (prevDigestRuns > 0) probes.add("digest-repeated-update");
  } else {
    expectedOutcome = "created";
    vault.digestRuns += 1;
    vault.digestWroteNote = true;
    vault.lastExpectedHash = target?.hash ?? null;
    vault.lastExpectedUrl = target?.url ?? null;
    probes.add("digest-created-fresh");
  }

  return {
    outcome,
    expectedOutcome,
    summarizeCalls,
    bytesBefore,
  };
}

function listStrayTempFiles(vault: TrialVault): string[] {
  const dailyDir = join(vault.root, "daily");
  if (!existsSync(dailyDir)) return [];
  return readdirSync(dailyDir).filter((name) => name !== `${DATE}.md`);
}

const vaultHost = host<TrialVault, Act, string, VaultSnap>({
  open(ctx: HostCtx): TrialVault {
    const baseDir = ctx.dataDir && existsSync(ctx.dataDir) ? ctx.dataDir : tmpdir();
    const trialDir = mkdtempSync(join(baseDir, "digest-trial-"));
    const root = join(trialDir, "vault");
    const stateHome = join(trialDir, "xdg-state");
    mkdirSync(root, { recursive: true });
    mkdirSync(stateHome, { recursive: true, mode: 0o700 });
    process.env.XDG_STATE_HOME = stateHome;
    process.env.GIT_CEILING_DIRECTORIES = realpathSync(trialDir);

    writeFileEnsureDir(
      join(root, "projects", "alpha", "alpha.md"),
      "---\nstatus: active\n---\n\n# Alpha Project\n",
    );
    writeFileEnsureDir(
      join(root, "projects", "norepo", "norepo.md"),
      "---\nstatus: active\n---\n\n# Norepo Project\n",
    );
    writeFileEnsureDir(join(root, "categories", "templates", "daily-note.md"), DAILY_TEMPLATE);

    const noteLockPath = vaultLockPath(root, "notes", realpathSync(root), process.env);

    return {
      trialDir,
      root,
      notePath: join(root, NOTE_REL),
      noteLockPath,
      nextThoughtId: 1,
      written: [],
      activityRev: 0,
      digestRuns: 0,
      digestWroteNote: false,
      lastExpectedHash: null,
      lastExpectedUrl: null,
      lockHeldDuringSummarize: false,
      lastAction: "init",
      lastDigest: null,
      lastStepProbes: [],
      bareRefusalMutatedDisk: false,
    };
  },

  close(vault: TrialVault): void {
    rmSync(vault.trialDir, { recursive: true, force: true });
  },

  act(vault: TrialVault, action: Act): string {
    const probes = new Set<string>();
    vault.lastDigest = null;
    vault.bareRefusalMutatedDisk = false;

    if (action.op === "write_thought") {
      vault.lastAction = `write_thought(${action.writer}, ${action.style})`;
      const res = applyThought(vault, action.writer, action.style, probes);
      if (res.saved) {
        probes.add(vault.digestRuns === 0 ? "pre-digest-thought" : "post-digest-thought");
      }
      vault.lastStepProbes = [...probes];
      return res.saved ? (res.created ? "created" : "appended") : "refused";
    }

    vault.lastAction = `run_digest(${action.activityMode}, mid=${action.midWrites.map((m) => m.writer).join("+") || "none"}, retry=${action.retryOnce})`;
    const record = runDigestAction(vault, action, probes);
    vault.lastDigest = record;
    vault.lastStepProbes = [...probes];
    return record.outcome;
  },

  observe(vault: TrialVault): VaultSnap {
    const diskText = existsSync(vault.notePath) ? readFileSync(vault.notePath, "utf8") : null;
    return {
      diskText,
      diskHash: diskText === null ? null : digestMod.existingHash(diskText),
      written: [...vault.written],
      digestWroteNote: vault.digestWroteNote,
      lastExpectedHash: vault.lastExpectedHash,
      lastExpectedUrl: vault.lastExpectedUrl,
      lockHeldDuringSummarize: vault.lockHeldDuringSummarize,
      strayTempFiles: listStrayTempFiles(vault),
      lastAction: vault.lastAction,
      lastDigest: vault.lastDigest,
      lastStepProbes: [...vault.lastStepProbes],
      bareRefusalMutatedDisk: vault.bareRefusalMutatedDisk,
    };
  },
});

const writerGen = g.element(["cli", "obsidian-template", "obsidian-bare"] as const);
const styleGen = g.element(["plain", "wikilink", "quote", "multiline", "code"] as const);

export default test<Act, Record<string, never>, { vault: typeof vaultHost }>({
  id: "daily-digest-note-write",
  description:
    "Drives real processDay, appendThought, createNote, replaceBlock, newNoteText, atomicWrite, and withNoteLock on scratch vaults to verify NoThoughtLost across concurrent writes before, during, and after summarize().",
  maxSteps: 6,
  hosts: { vault: vaultHost },
  cover: {
    "pre-digest-thought": 15,
    "post-digest-thought": 15,
    "mid-create-cli": 2,
    "mid-create-obsidian-bare": 2,
    "mid-create-obsidian-template": 2,
    "mid-append-cli": 10,
    "mid-append-obsidian": 15,
    "mid-multi-thought": 10,
    "digest-created-fresh": 5,
    "digest-repeated-update": 15,
    "digest-hash-unchanged": 15,
    "digest-omission-retry": 15,
    "digest-silent": 10,
    "cli-refused-bare-note": 2,
  },
  choices(): Choice<Act>[] {
    return [
      generated(
        "write_thought",
        g.object({
          op: "write_thought" as const,
          writer: writerGen,
          style: styleGen,
        }),
        3,
      ),
      generated(
        "run_digest",
        g.object({
          op: "run_digest" as const,
          activityMode: g.frequency(
            [5, g.constant("new" as const)],
            [2, g.constant("same" as const)],
            [1, g.constant("empty" as const)],
          ),
          midWrites: g.array(
            g.object({
              writer: writerGen,
              style: styleGen,
            }),
            { minLen: 0, maxLen: 2 },
          ),
          retryOnce: g.bool(),
          neutralizeProbe: g.bool(),
        }),
        4,
      ),
    ];
  },
  act(w, action) {
    w.hosts.vault.send(action);
  },
  check(w) {
    const snap = w.snapshots.vault;
    for (const probe of snap.lastStepProbes) {
      w.collect(probe);
    }

    // Check NoThoughtLost FIRST so any stale-write bug fails specifically on assert:NoThoughtLost.
    if (snap.written.length > 0) {
      assert(
        snap.diskText !== null,
        "NoThoughtLost",
        `daily note disappeared after ${snap.lastAction}; lost thoughts: ${snap.written.join(" | ")}`,
      );
      const markerAt = snap.diskText.indexOf(MARKER_START);
      const thoughtsRegion = markerAt === -1 ? snap.diskText : snap.diskText.slice(0, markerAt);
      for (const thought of snap.written) {
        assert(
          thoughtsRegion.includes(thought),
          "NoThoughtLost",
          `thought lost from ## Thoughts after ${snap.lastAction}: ${JSON.stringify(thought)}`,
        );
      }
    }

    expect(snap.strayTempFiles, "NoTempFilesLeft").toEqual([]);
    assert(
      !snap.bareRefusalMutatedDisk,
      "BareRefusalPreservesDisk",
      "appendThought modified disk despite throwing MachineOwnedBlock",
    );
    assert(
      !snap.lockHeldDuringSummarize,
      "LockNotHeldDuringSummarize",
      "withNoteLock was held while summarize() executed",
    );

    if (snap.diskText !== null) {
      const starts = snap.diskText.split(MARKER_START).length - 1;
      const ends = snap.diskText.split(MARKER_END).length - 1;
      if (snap.digestWroteNote || starts > 0 || ends > 0) {
        assert(
          starts === 1 && ends === 1,
          "MarkersValid",
          `expected 1 start and 1 end marker after ${snap.lastAction}, got starts=${starts} ends=${ends}`,
        );
        const startIdx = snap.diskText.indexOf(MARKER_START);
        const endIdx = snap.diskText.indexOf(MARKER_END);
        assert(
          startIdx < endIdx,
          "MarkersValid",
          `end marker (${endIdx}) precedes start marker (${startIdx})`,
        );
        if (snap.lastExpectedHash !== null) {
          expect(snap.diskHash, "MarkersValid").toEqual(snap.lastExpectedHash);
        }
        if (snap.lastExpectedUrl !== null) {
          const blockSlice = snap.diskText.slice(startIdx, endIdx + MARKER_END.length);
          assert(
            blockSlice.includes(snap.lastExpectedUrl),
            "MarkersValid",
            `activity block missing latest PR URL ${snap.lastExpectedUrl}`,
          );
          const inner = blockSlice.slice(
            blockSlice.indexOf("-->") + 3,
            blockSlice.length - MARKER_END.length,
          );
          assert(
            !inner.includes("<!--"),
            "MarkersValid",
            "unneutralized HTML comment inside activity block",
          );
        }
      }
    }

    if (snap.lastDigest !== null) {
      expect(snap.lastDigest.outcome, "OutcomeMatchesDisk").toEqual(
        snap.lastDigest.expectedOutcome,
      );
      if (snap.lastDigest.expectedOutcome.startsWith("unchanged")) {
        expect(snap.lastDigest.summarizeCalls, "HashGateSkipsModel").toEqual(0);
        expect(snap.diskText, "HashGatePreservesBytes").toEqual(snap.lastDigest.bytesBefore);
      }
      if (snap.lastDigest.expectedOutcome.startsWith("silent")) {
        expect(snap.lastDigest.summarizeCalls, "SilentSkipsModel").toEqual(0);
        expect(snap.diskText, "SilentPreservesBytes").toEqual(snap.lastDigest.bytesBefore);
      }
    }
  },
});

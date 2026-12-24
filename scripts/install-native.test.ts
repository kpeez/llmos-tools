/**
 * End-to-end verification of `scripts/build-release.sh`, `scripts/install-native.sh`,
 * and `blood/.blood-version` / `just blood-version`.
 *
 * Uses strictly isolated temporary directories (`mktempd`) — never touches
 * `~/.local/bin`, `~/.local/share/llmos`, `/Users/kyle/code/llmOS`, or `xbrain`.
 *
 * Run from repo root:
 *   bun test scripts/install-native.test.ts
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const BUILD_SCRIPT = join(REPO_ROOT, "scripts/build-release.sh");
const INSTALL_SCRIPT = join(REPO_ROOT, "scripts/install-native.sh");
const HOST =
  process.platform === "darwin" && process.arch === "arm64"
    ? "macos-arm64"
    : process.platform === "linux" && process.arch === "x64"
      ? "linux-x86_64"
      : process.platform === "linux" && process.arch === "arm64"
        ? "linux-arm64"
        : `${process.platform}-${process.arch}`;

const VERSION_A = "2.16.1";
const VERSION_B = "2.16.2";

let work = "";
let releaseDir = "";

function run(
  cmd: string[],
  opts: { env?: Record<string, string | undefined>; cwd?: string } = {},
): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync({
    cmd,
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
  };
}

function makeHome(label: string): string {
  const home = join(work, `home-${label}`);
  mkdirSync(home, { recursive: true });
  return home;
}

function isolatedEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    TMPDIR: tmpdir(),
  };
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "llmos-pkg-test-"));
  releaseDir = join(work, "release-a");
});

afterAll(() => {
  if (work && existsSync(work)) {
    rmSync(work, { recursive: true, force: true });
  }
});

describe("packaging scripts", () => {
  test("scripts have valid bash syntax", () => {
    for (const script of [BUILD_SCRIPT, INSTALL_SCRIPT]) {
      const check = run(["bash", "-n", script]);
      expect(check.exitCode).toBe(0);
      expect(check.stderr).toBe("");
    }
  });

  test("blood/.blood-version matches installed blood and just blood-version passes", () => {
    const pinned = readFileSync(join(REPO_ROOT, "blood/.blood-version"), "utf8").trim();
    expect(pinned).toBe("0.0.22");
    const res = run(["just", "blood-version"], { cwd: join(REPO_ROOT, "cli") });
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");
  });

  test("build-release.sh builds --release tarball, bundles all 7 dylibs on macOS, and passes --verify", () => {
    const res = run(["bash", BUILD_SCRIPT, "--out", releaseDir, "--version", VERSION_A, "--verify"]);
    if (res.exitCode !== 0) {
      throw new Error(`build-release.sh failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
    }
    expect(res.stdout).toContain(`verified: llmos-${VERSION_A}-${HOST}.tar.gz`);
    expect(existsSync(join(releaseDir, `llmos-${VERSION_A}-${HOST}.tar.gz`))).toBe(true);
    expect(existsSync(join(releaseDir, "SHA256SUMS.txt"))).toBe(true);

    // Inspect archive contents to confirm all 7 real libraries + symlinks are bundled.
    const listing = run(["tar", "-tzf", join(releaseDir, `llmos-${VERSION_A}-${HOST}.tar.gz`)]);
    expect(listing.exitCode).toBe(0);
    const entries = listing.stdout.trim().split("\n");
    expect(entries).toContain("bin/llmos");
    if (HOST === "macos-arm64") {
      for (const required of [
        "bin/libllama.dylib",
        "bin/libllama.1.dylib",
        "bin/libggml.1.dylib",
        "bin/libggml-base.1.dylib",
        "bin/libggml-cpu.1.dylib",
        "bin/libggml-blas.1.dylib",
        "bin/libggml-metal.1.dylib",
        "bin/libggml-rpc.1.dylib",
      ]) {
        expect(entries).toContain(required);
      }
    } else {
      for (const required of ["bin/libllama.so", "bin/libggml.so.1", "bin/libggml-base.so.1"]) {
        expect(entries).toContain(required);
      }
      expect(entries.some((e) => /^bin\/libggml-cpu.*\.so/.test(e))).toBe(true);
    }
  }, 120_000);

  test("install-native.sh --from-dir installs into isolated HOME and executes via symlink", () => {
    const home = makeHome("clean");
    const res = run(
      ["bash", INSTALL_SCRIPT, "--from-dir", releaseDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");

    const binLink = join(home, ".local/bin/llmos");
    const currentLink = join(home, ".local/share/llmos/current");
    const installDir = join(home, ".local/share/llmos", VERSION_A);

    expect(lstatSync(binLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(binLink)).toBe(join(installDir, "bin/llmos"));
    expect(lstatSync(currentLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(currentLink)).toBe(installDir);

    const execHelp = run(["env", "-i", "PATH=/usr/bin:/bin", "HOME=/nonexistent", "DYLD_FALLBACK_LIBRARY_PATH=", "LD_LIBRARY_PATH=", binLink, "--help"]);
    expect(execHelp.exitCode).toBe(0);
    expect(execHelp.stderr).toBe("");
    expect(execHelp.stdout).toContain("llmos");

    const execVer = run(["env", "-i", "PATH=/usr/bin:/bin", "HOME=/nonexistent", "DYLD_FALLBACK_LIBRARY_PATH=", "LD_LIBRARY_PATH=", binLink, "--version"]);
    expect(execVer.exitCode).toBe(0);
    expect(execVer.stderr).toBe("");
    expect(execVer.stdout).toContain("llmos");
  });

  test("install-native.sh fails closed on SHA-256 mismatch and leaves prior install untouched", () => {
    const home = makeHome("sha-fail");
    // First install a valid VERSION_A.
    const first = run(
      ["bash", INSTALL_SCRIPT, "--from-dir", releaseDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(first.exitCode).toBe(0);

    // Create a tampered release directory for VERSION_B with bad checksum.
    const badDir = join(work, "release-bad");
    mkdirSync(badDir, { recursive: true });
    cpSync(
      join(releaseDir, `llmos-${VERSION_A}-${HOST}.tar.gz`),
      join(badDir, `llmos-${VERSION_B}-${HOST}.tar.gz`),
    );
    writeFileSync(
      join(badDir, "SHA256SUMS.txt"),
      `${"0".repeat(64)}  llmos-${VERSION_B}-${HOST}.tar.gz\n`,
    );

    const failed = run(
      ["bash", INSTALL_SCRIPT, "--from-dir", badDir, "--version", VERSION_B, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(failed.exitCode).not.toBe(0);
    expect(failed.stderr).toContain("SHA-256 mismatch");

    // Prior install must remain completely untouched.
    expect(existsSync(join(home, ".local/share/llmos", VERSION_B))).toBe(false);
    expect(readlinkSync(join(home, ".local/share/llmos/current"))).toBe(
      join(home, ".local/share/llmos", VERSION_A),
    );
    expect(readlinkSync(join(home, ".local/bin/llmos"))).toBe(
      join(home, ".local/share/llmos", VERSION_A, "bin/llmos"),
    );
  });

  test("install-native.sh refuses to overwrite a non-llmos regular file or foreign symlink", () => {
    // Case 1: regular file at ~/.local/bin/llmos
    const homeFile = makeHome("clobber-file");
    mkdirSync(join(homeFile, ".local/bin"), { recursive: true });
    const fakeBin = join(homeFile, ".local/bin/llmos");
    writeFileSync(fakeBin, "#!/bin/sh\necho FOREIGN\n");
    chmodSync(fakeBin, 0o755);

    const resFile = run(
      ["bash", INSTALL_SCRIPT, "--from-dir", releaseDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(homeFile) },
    );
    expect(resFile.exitCode).not.toBe(0);
    expect(resFile.stderr).toContain("refusing to replace");
    expect(readFileSync(fakeBin, "utf8")).toContain("FOREIGN");
    expect(existsSync(join(homeFile, ".local/share/llmos", VERSION_A))).toBe(false);

    // Case 2: symlink pointing outside ~/.local/share/llmos/
    const homeSym = makeHome("clobber-sym");
    const foreignTarget = join(work, "foreign-llmos");
    writeFileSync(foreignTarget, "#!/bin/sh\necho OTHER\n");
    mkdirSync(join(homeSym, ".local/bin"), { recursive: true });
    const symBin = join(homeSym, ".local/bin/llmos");
    symlinkSync(foreignTarget, symBin);

    const resSym = run(
      ["bash", INSTALL_SCRIPT, "--from-dir", releaseDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(homeSym) },
    );
    expect(resSym.exitCode).not.toBe(0);
    expect(resSym.stderr).toContain("refusing to replace");
    expect(readlinkSync(symBin)).toBe(foreignTarget);
    expect(existsSync(join(homeSym, ".local/share/llmos", VERSION_A))).toBe(false);
  });

  test("install-native.sh rejects duplicate or missing checksum lines", () => {
    const home = makeHome("bad-sums");
    const dupDir = join(work, "release-dup");
    mkdirSync(dupDir, { recursive: true });
    cpSync(
      join(releaseDir, `llmos-${VERSION_A}-${HOST}.tar.gz`),
      join(dupDir, `llmos-${VERSION_A}-${HOST}.tar.gz`),
    );
    const validLine = readFileSync(join(releaseDir, "SHA256SUMS.txt"), "utf8");
    writeFileSync(join(dupDir, "SHA256SUMS.txt"), `${validLine}${validLine}`);

    const res = run(
      ["bash", INSTALL_SCRIPT, "--from-dir", dupDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("expected exactly 1 checksum entry");
  });

  test("install-native.sh upgrades 2.16.1 -> 2.16.2 atomically under stock /bin/bash", () => {
    const home = makeHome("upgrade");
    const relB = join(work, "release-b");
    mkdirSync(relB, { recursive: true });
    const tarB = join(relB, `llmos-${VERSION_B}-${HOST}.tar.gz`);
    cpSync(join(releaseDir, `llmos-${VERSION_A}-${HOST}.tar.gz`), tarB);
    const shaA = readFileSync(join(releaseDir, "SHA256SUMS.txt"), "utf8").trim().split(/\s+/)[0];
    writeFileSync(join(relB, "SHA256SUMS.txt"), `${shaA}  llmos-${VERSION_B}-${HOST}.tar.gz\n`);

    const r1 = run(
      ["/bin/bash", INSTALL_SCRIPT, "--from-dir", releaseDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(r1.exitCode).toBe(0);
    expect(readlinkSync(join(home, ".local/share/llmos/current"))).toBe(
      join(home, ".local/share/llmos", VERSION_A),
    );

    const r2 = run(
      ["/bin/bash", INSTALL_SCRIPT, "--from-dir", relB, "--version", VERSION_B, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(r2.exitCode).toBe(0);
    expect(r2.stderr).toBe("");
    expect(readlinkSync(join(home, ".local/share/llmos/current"))).toBe(
      join(home, ".local/share/llmos", VERSION_B),
    );
    expect(readlinkSync(join(home, ".local/bin/llmos"))).toBe(
      join(home, ".local/share/llmos", VERSION_B, "bin/llmos"),
    );
    const oldEntries = readdirSync(join(home, ".local/share/llmos", VERSION_A));
    expect(oldEntries.filter((e) => e.startsWith("current.new-"))).toEqual([]);
  });

  test("install-native.sh refuses symlink clobber using '..' inside absolute target", () => {
    const home = makeHome("clobber-dotdot");
    const foreign = join(work, "foreign-dotdot");
    writeFileSync(foreign, "#!/bin/sh\necho FOREIGN\n");
    mkdirSync(join(home, ".local/bin"), { recursive: true });
    mkdirSync(join(home, ".local/share/llmos"), { recursive: true });
    const binLink = join(home, ".local/bin/llmos");
    const rawTarget = `${join(home, ".local/share/llmos")}/../../../../tmp/foreign-dotdot`;
    symlinkSync(rawTarget, binLink);

    const res = run(
      ["/bin/bash", INSTALL_SCRIPT, "--from-dir", releaseDir, "--version", VERSION_A, "--host", HOST],
      { env: isolatedEnv(home) },
    );
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("refusing to replace");
    expect(existsSync(join(home, ".local/share/llmos", VERSION_A))).toBe(false);
    expect(readlinkSync(binLink)).toBe(rawTarget);
  });

  test("install-native.sh rejects malicious tarballs before extracting", () => {
    const cases: { name: string; build: (stage: string) => void; expectMsg: string }[] = [
      {
        name: "abs-symlink",
        build: (stage) => {
          mkdirSync(join(stage, "bin"), { recursive: true });
          writeFileSync(join(stage, "bin/llmos"), "#!/bin/sh\nexit 0\n");
          chmodSync(join(stage, "bin/llmos"), 0o755);
          symlinkSync("/etc/passwd", join(stage, "bin/escape"));
        },
        expectMsg: "unsafe symlink target",
      },
      {
        name: "dotdot-symlink",
        build: (stage) => {
          mkdirSync(join(stage, "bin"), { recursive: true });
          writeFileSync(join(stage, "bin/llmos"), "#!/bin/sh\nexit 0\n");
          chmodSync(join(stage, "bin/llmos"), 0o755);
          symlinkSync("../outside", join(stage, "bin/escape"));
        },
        expectMsg: "unsafe symlink target",
      },
      {
        name: "outside-bin",
        build: (stage) => {
          mkdirSync(join(stage, "bin"), { recursive: true });
          writeFileSync(join(stage, "bin/llmos"), "#!/bin/sh\nexit 0\n");
          chmodSync(join(stage, "bin/llmos"), 0o755);
          writeFileSync(join(stage, "evil"), "nope");
        },
        expectMsg: "path outside bin/",
      },
      {
        name: "hardlink",
        build: (stage) => {
          mkdirSync(join(stage, "bin"), { recursive: true });
          writeFileSync(join(stage, "bin/llmos"), "#!/bin/sh\nexit 0\n");
          chmodSync(join(stage, "bin/llmos"), 0o755);
          const linkRes = run(["ln", join(stage, "bin/llmos"), join(stage, "bin/hard")]);
          expect(linkRes.exitCode).toBe(0);
        },
        expectMsg: "unsupported entry type",
      },
    ];
    for (const tc of cases) {
      const home = makeHome(`tar-${tc.name}`);
      const stage = join(work, `stage-${tc.name}`);
      const dir = join(work, `rel-${tc.name}`);
      mkdirSync(stage, { recursive: true });
      mkdirSync(dir, { recursive: true });
      tc.build(stage);
      const archive = join(dir, `llmos-${VERSION_A}-${HOST}.tar.gz`);
      const tarRes = run(["tar", "-C", stage, "-czf", archive, ...readdirSync(stage)]);
      expect(tarRes.exitCode).toBe(0);
      const sumRes = run(["shasum", "-a", "256", archive]);
      const sha = sumRes.stdout.trim().split(/\s+/)[0];
      writeFileSync(join(dir, "SHA256SUMS.txt"), `${sha}  llmos-${VERSION_A}-${HOST}.tar.gz\n`);

      const res = run(
        ["/bin/bash", INSTALL_SCRIPT, "--from-dir", dir, "--version", VERSION_A, "--host", HOST],
        { env: isolatedEnv(home) },
      );
      expect(res.exitCode).not.toBe(0);
      expect(res.stderr).toContain(tc.expectMsg);
      expect(existsSync(join(home, ".local/share/llmos", VERSION_A))).toBe(false);
    }
  });
});

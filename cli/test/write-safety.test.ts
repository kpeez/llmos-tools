/**
 * Writes stay inside the vault: no absolute or `..` targets, and no write
 * through a symbolic link (to a note or a folder) whose real path is outside
 * the real vault root. Arguments are checked by the handlers themselves, so a
 * caller that skips the command line (the MCP server) gets the same checks.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { UsageError, type Values } from "../src/cli.ts";
import { COMMANDS } from "../src/commands.ts";
import { WriteRefused } from "../src/vault-file.ts";
import { appendContent, createNote, deleteNote, setProperty } from "../src/write.ts";
import { cli, makeVault, read, recordedObsidian, scratch } from "./helpers.ts";

const NOTE = "---\nstatus: draft\n---\n\n# Note\n";

function outside(): string {
  const folder = scratch("outside");
  writeFileSync(join(folder, "secret.md"), NOTE);
  return folder;
}

describe("write targets", () => {
  test("absolute and climbing paths are refused before anything is written", async () => {
    const root = makeVault({ "raw/capture.md": NOTE, "notes/alpha.md": NOTE });
    const away = outside();
    const obsidian = recordedObsidian(root);
    for (const argv of [
      ["create", "../escape"],
      ["create", "notes/../../escape"],
      ["create", join(away, "new")],
      ["move", "alpha", "../escape.md"],
      ["move", "alpha", join(away, "moved.md")],
      ["file-inbox", "capture", "knowledge/../../escape"],
    ]) {
      const result = await cli(root, argv, { obsidian: obsidian.runner });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("not a path inside the vault");
    }
    expect(obsidian.calls).toEqual([]);
    expect(existsSync(join(root, "..", "escape.md"))).toBe(false);
    expect(existsSync(join(away, "new.md"))).toBe(false);
  });

  test("a symlinked note that points outside the vault is never written", async () => {
    const away = outside();
    const root = makeVault();
    symlinkSync(join(away, "secret.md"), join(root, "link.md"));
    for (const argv of [
      ["set-property", "link", "status", "active"],
      ["remove-property", "link", "status"],
      ["append", "link", "text"],
    ]) {
      const result = await cli(root, argv);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toContain("outside the vault");
    }
    expect(readFileSync(join(away, "secret.md"), "utf8")).toBe(NOTE);
  });

  test("a symlinked folder that points outside the vault is never written into", () => {
    const away = outside();
    const root = makeVault();
    symlinkSync(away, join(root, "linked"));
    expect(() => createNote(root, "linked/new.md", "x\n")).toThrow(WriteRefused);
    expect(() => createNote(root, "linked/deeper/new.md", "x\n")).toThrow(WriteRefused);
    expect(() => setProperty(root, "linked/secret.md", "status", "x")).toThrow(WriteRefused);
    expect(() => appendContent(root, "linked/secret.md", "x")).toThrow(WriteRefused);
    expect(existsSync(join(away, "new.md"))).toBe(false);
    expect(existsSync(join(away, "deeper"))).toBe(false);
    expect(readFileSync(join(away, "secret.md"), "utf8")).toBe(NOTE);
  });

  test("a symlinked folder inside the vault is written through", () => {
    const root = makeVault({ "real/note.md": NOTE });
    symlinkSync(join(root, "real"), join(root, "alias"));
    setProperty(root, "alias/note.md", "status", "done");
    createNote(root, "alias/new.md", "# New\n");
    expect(read(root, "real/note.md")).toContain("status: done");
    expect(read(root, "real/new.md")).toBe("# New\n");
  });

  test("deleteNote moves to .trash/ exclusively, never overwrites, and refuses unsafe .trash", () => {
    const root = makeVault({
      "notes/alpha.md": NOTE,
      ".trash/taken.md": "# Earlier trash\n",
    });
    // Forced name collision: exclusive linkSync fails with EEXIST, leaving both files intact.
    expect(() => deleteNote(root, "notes/alpha.md", { trashName: () => "taken.md" })).toThrow(
      WriteRefused,
    );
    expect(read(root, ".trash/taken.md")).toBe("# Earlier trash\n");
    expect(read(root, "notes/alpha.md")).toBe(NOTE);

    // Distinct name succeeds and leaves the earlier trash file untouched.
    const trashed = deleteNote(root, "notes/alpha.md", { trashName: () => "fresh.md" });
    expect(trashed).toBe(".trash/fresh.md");
    expect(existsSync(join(root, "notes/alpha.md"))).toBe(false);
    expect(read(root, ".trash/fresh.md")).toBe(NOTE);
    expect(read(root, ".trash/taken.md")).toBe("# Earlier trash\n");

    // .trash as a symlink pointing outside the vault is refused.
    const away = outside();
    const linkedTrashVault = makeVault({ "notes/alpha.md": NOTE });
    symlinkSync(away, join(linkedTrashVault, ".trash"));
    expect(() => deleteNote(linkedTrashVault, "notes/alpha.md")).toThrow(WriteRefused);
    expect(read(linkedTrashVault, "notes/alpha.md")).toBe(NOTE);
    expect(readdirSync(away)).toEqual(["secret.md"]);

    // .trash as a regular file is refused.
    const fileTrashVault = makeVault({ "notes/alpha.md": NOTE, ".trash": "not a dir\n" });
    expect(() => deleteNote(fileTrashVault, "notes/alpha.md")).toThrow(WriteRefused);
    expect(read(fileTrashVault, "notes/alpha.md")).toBe(NOTE);

    // Deleting a dot-folder note or missing note is refused.
    expect(() => deleteNote(root, ".trash/taken.md")).toThrow(WriteRefused);
    expect(() => deleteNote(root, "notes/missing.md")).toThrow(WriteRefused);
  });

  test("a vault reached through a symlinked root still accepts its own notes", async () => {
    const root = makeVault({ "notes/alpha.md": NOTE });
    const alias = join(scratch("alias"), "vault");
    symlinkSync(root, alias);
    const result = await cli(alias, ["set-property", "alpha", "status", "active"]);
    expect(result.exitCode).toBe(0);
    expect(read(root, "notes/alpha.md")).toContain("status: active");
  });
});

describe("argument checks", () => {
  test("bad property names, values, templates, and counts exit 2", async () => {
    const root = makeVault({ "notes/alpha.md": NOTE });
    for (const argv of [
      ["set-property", "alpha", "", "x"],
      ["set-property", "alpha", " status", "x"],
      ["set-property", "alpha", "sta\ntus", "x"],
      ["set-property", "alpha", "status", "two\nlines"],
      ["remove-property", "alpha", "bad\u0000key"],
      ["create", "notes/t", "--template", "../escape"],
      ["create", "notes/t", "--template", "/abs"],
      ["daily", "recent", "--n", "-1"],
      ["subgraph", "alpha", "--depth", "-2"],
      ["search", "x", "--limit", "0"],
    ]) {
      const result = await cli(root, argv);
      expect(result.exitCode).toBe(2);
    }
    expect(read(root, "notes/alpha.md")).toBe(NOTE);
  });

  test("handlers check their values when called without the command line", () => {
    const read = COMMANDS.find((command) => command.name === "read");
    const values: Values = { note: "alpha", vault: "../elsewhere" };
    expect(() => read?.run(values, {} as never)).toThrow(UsageError);
  });
});

describe("every path-taking command refuses to escape the vault", () => {
  // `{away}` is a folder outside the vault holding secret.md. In the vault,
  // link.md links to that file and linkdir/ links to the folder. `docs`
  // paths are relative to the working folder and must stay in tools/.
  const cases: [string, string[]][] = [
    ["create into a linked folder", ["create", "linkdir/new.md", "--content", "x"]],
    ["create over a linked note", ["create", "link.md", "--content", "x"]],
    [
      "create --template into a linked folder",
      ["create", "linkdir/new.md", "--template", "project"],
    ],
    ["move into a linked folder", ["move", "alpha", "linkdir/new.md"]],
    ["move from outside", ["move", "{away}/secret.md", "notes/moved.md"]],
    ["delete a linked note", ["delete", "link.md"]],
    ["delete from outside", ["delete", "{away}/secret.md"]],
    ["file-inbox into a linked folder", ["file-inbox", "capture", "linkdir/new.md"]],
    ["file-inbox from a linked note", ["file-inbox", "link.md", "knowledge/filed.md"]],
    ["file-inbox from outside", ["file-inbox", "{away}/secret.md", "knowledge/filed.md"]],
    ["append", ["append", "{away}/secret.md", "x"]],
    ["set-property", ["set-property", "../escape.md", "status", "x"]],
    ["check", ["check", "{away}/secret.md"]],
    ["read", ["read", "{away}/secret.md"]],
    ["neighbors", ["neighbors", "../escape.md"]],
    ["subgraph", ["subgraph", "{away}/secret.md"]],
    ["docs --reference", ["docs", "--reference", "../../escape.md"]],
    ["docs --skill", ["docs", "--skill", "{away}/secret.md"]],
  ];

  for (const [label, argv] of cases) {
    test(label, async () => {
      const away = outside();
      const root = makeVault({ "notes/alpha.md": NOTE, "raw/capture.md": NOTE });
      symlinkSync(join(away, "secret.md"), join(root, "link.md"));
      symlinkSync(away, join(root, "linkdir"));
      const obsidian = recordedObsidian(root);
      const args = argv.map((arg) => arg.replace("{away}", away));
      const result = await cli(root, args, { obsidian: obsidian.runner });
      expect(result.exitCode).not.toBe(0);
      expect(obsidian.calls).toEqual([]);
      expect(readdirSync(away)).toEqual(["secret.md"]);
      expect(readFileSync(join(away, "secret.md"), "utf8")).toBe(NOTE);
      expect(existsSync(join(root, "..", "escape.md"))).toBe(false);
    });
  }

  test("reads follow a symlinked note, as Obsidian shows it; nothing is written", async () => {
    const away = outside();
    const root = makeVault();
    symlinkSync(join(away, "secret.md"), join(root, "link.md"));
    const result = await cli(root, ["read", "link"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).properties).toEqual({ status: "draft" });
  });
});

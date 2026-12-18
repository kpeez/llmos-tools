/**
 * Pending vault context for Antigravity (`agy`). Antigravity's `PreToolUse`
 * and `PostToolUse` schemas have no model-context injection channel (`reason`
 * on `"allow"` is not injected into the trajectory, and `overwriteResult`
 * replaces the tool's own output). When either event produces vault guidance
 * or authoring findings, it queues the text by `conversationId` in the
 * private llmOS state folder so the immediately following `PreInvocation`
 * hook drains it once as an `injectSteps` `systemMessage`.
 */

import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "../heartbeat.ts";
import type { Payload } from "./common.ts";

const QUEUE_DIR = "agy-context";
const STALE_MS = 10 * 60_000;

function conversationIdOf(raw: Payload): string | null {
  return typeof raw.conversationId === "string" && raw.conversationId.trim()
    ? raw.conversationId.trim()
    : null;
}

function queuePath(conversationId: string): string {
  const key = createHash("sha256").update(conversationId).digest("hex").slice(0, 16);
  return join(stateDir(process.env), QUEUE_DIR, key);
}

function safeQueueFolder(file: string): string {
  const folder = dirname(file);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  const uid = process.getuid?.();
  if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid) || stat.mode & 0o022) {
    throw new Error(`${folder} is not a private folder of this user`);
  }
  return folder;
}

function readNoFollow(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function parseItems(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.length > 0)
      : [];
  } catch {
    return [];
  }
}

function sweepStale(folder: string): void {
  const cutoff = Date.now() - STALE_MS;
  try {
    for (const name of readdirSync(folder)) {
      if (name.startsWith(".")) continue;
      const entry = join(folder, name);
      try {
        if (lstatSync(entry).mtimeMs < cutoff) rmSync(entry, { force: true });
      } catch {}
    }
  } catch {}
}

export function queueAntigravityContext(raw: Payload, context: string | null): void {
  try {
    if (!context) return;
    if (typeof raw.error === "string" && raw.error) return;
    const id = conversationIdOf(raw);
    if (!id) return;
    const target = queuePath(id);
    const folder = safeQueueFolder(target);
    let items: string[] = [];
    try {
      items = parseItems(readNoFollow(target));
    } catch {}
    if (!items.includes(context)) items.push(context);
    const temporary = join(folder, `.tmp.${process.pid}.${crypto.randomUUID()}`);
    const fd = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeSync(fd, `${JSON.stringify(items)}\n`);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temporary, target);
    } catch (error) {
      unlinkSync(temporary);
      throw error;
    }
  } catch {}
}

export function drainAntigravityContext(raw: Payload): string | null {
  try {
    const baseFolder = join(stateDir(process.env), QUEUE_DIR);
    sweepStale(baseFolder);
    const id = conversationIdOf(raw);
    if (!id) return null;
    const target = queuePath(id);
    const folder = safeQueueFolder(target);
    const claim = join(folder, `.claim.${process.pid}.${crypto.randomUUID()}`);
    try {
      renameSync(target, claim);
    } catch {
      return null;
    }
    let items: string[] = [];
    try {
      items = parseItems(readNoFollow(claim));
    } finally {
      rmSync(claim, { force: true });
    }
    return items.length > 0 ? items.join("\n\n") : null;
  } catch {
    return null;
  }
}

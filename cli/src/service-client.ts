/**
 * The client side of the llmOS service (`service.ts`): ask it, start it, and
 * fall back when it is down. It loads no qmd code until a store is needed.
 *
 * A search goes to the service when one runs. `llmos mcp` and model-backed
 * `llmos search` calls start the service when they find none (`start: true`)
 * and answer that call themselves. A service that is down, slow to answer, or
 * fails always means "run it in this process", so a client never does worse
 * than it did without the service.
 */

import { existsSync } from "node:fs";
import {
  MEMORY_COLLECTION,
  openQmd,
  QmdCollectionMissing,
  qmdLocation,
  type Searcher,
} from "./qmd.ts";
import {
  callService,
  type EmbedTriggerOutcome,
  type Env,
  MAX_SOCKET_PATH,
  type Reply,
  requestVaultEmbed,
  SERVICE_COLLECTIONS,
  type ServicePaths,
  type StartServiceOptions,
  serviceDisabled,
  servicePaths,
  serviceStatus,
  startService,
} from "./service-rpc.ts";

export {
  callService,
  type EmbedTriggerOutcome,
  type Env,
  MAX_SOCKET_PATH,
  type Reply,
  requestVaultEmbed,
  SERVICE_COLLECTIONS,
  type ServicePaths,
  type StartServiceOptions,
  serviceDisabled,
  servicePaths,
  serviceStatus,
  startService,
};

/**
 * A searcher that asks the service and otherwise runs `local`. With `start`,
 * a missing service is started (this call still runs `local`). A refused
 * collection is the caller's answer, not a reason to run again.
 */
export function viaService(env: Env, local: Searcher, options: { start: boolean }): Searcher {
  return async (query, search) => {
    if (!(SERVICE_COLLECTIONS as readonly string[]).includes(search.collection))
      return local(query, search);
    const reply = await callService(env, "search", {
      query,
      collection: search.collection,
      limit: search.limit,
      mode: search.mode,
      ...(search.rerank !== undefined ? { rerank: search.rerank } : {}),
      index: qmdLocation(env).dbPath,
    });
    if (reply.kind === "ok" && Array.isArray(reply.result)) return reply.result;
    if (reply.kind === "down" && options.start) startService(env);
    if (reply.kind === "error" && reply.code === "collection_missing") {
      throw new QmdCollectionMissing(reply.message);
    }
    return local(query, search);
  };
}

/**
 * After a memory is saved or forgotten: bring the keyword index up to date
 * (no model), and ask a running service to embed the change in the
 * background. The index step uses the `memory` collection, else `llmos`
 * while the `memory` collection is missing. A service that is not running
 * is not started: a save never begins a model load. The note is already
 * written, so a failure here is a warning, returned as text.
 */
export async function afterMemoryWrite(env: Env): Promise<string | null> {
  const location = qmdLocation(env);
  // Never create an index just to update it.
  if (!existsSync(location.dbPath)) return null;
  let collection: string | null = null;
  try {
    const store = await openQmd(location, false);
    try {
      const names = (await store.listCollections()).map((entry) => entry.name);
      collection = names.includes(MEMORY_COLLECTION)
        ? MEMORY_COLLECTION
        : names.includes("llmos")
          ? "llmos"
          : null;
      if (collection !== null) await store.update({ collections: [collection] });
    } finally {
      await store.close();
    }
  } catch (error) {
    return `the search index was not updated: ${error instanceof Error ? error.message : error}`;
  }
  if (collection === MEMORY_COLLECTION) {
    await callService(env, "embed", { collection, index: location.dbPath }, 5000);
  }
  return null;
}

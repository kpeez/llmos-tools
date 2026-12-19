---
name: verify-llmos-service
description: Model-check with Tear (`@anomaly/tear`) that concurrent `llmos service serve` starts, idle stops, and crashes leave one reachable llmOS service and never delete a live service's socket or a held start lock. Use when a change touches withStartLock, serveService, or close() in cli/src/service.ts, tryLock in cli/src/lock.ts, servicePaths or startService in cli/src/service-client.ts, or when `just verify-llmos-service` fails.
---

# Verify the llmOS service start

## The rules

- `TypeOK`: every process state, socket owner, listener set, kernel holder,
  lock file state, and crash counter stays inside its valid domain.
- `MutualExclusion`: at most one starter is between taking the start lock
  and releasing it.
- `NoOrphan`: every service that listens is the one bound at `service.sock`.
  So at most one service is live, and no service holds its models where no
  client can reach it.
- `NoLiveLockBroken`: no process removes a start lock that its creator still
  holds.
- `NoLiveSocketDeleted`: no process removes the socket file of another
  service that still listens.

Harm when one breaks: two services each hold the qmd models (gigabytes of
memory) for 30 idle minutes. The orphaned service, when it stops, unlinks
the live service's socket, so the next client starts yet another service,
and the cascade repeats.

## Run it

From `cli/`:

```sh
just verify-llmos-service
```

Or from the repository root:

```sh
bun .agents/skills/verify-llmos-service/scripts/check.ts
```

`scripts/check.ts` runs `scripts/llmos-service.tear.ts` through `@anomaly/tear`
with deterministic seed `42` and `300` runs per variant. It exits `0` only
when all of these hold:

- every invariant and every reach probe (`cover`) holds on the model of the
  code (`lock: "kernel"`, `closeRemoves: false`, backed by real `tryLock()`
  in `cli/src/lock.ts`);
- an expected invariant breaks on each mutant, so the check can still fail:
  - `file-close-removes`: the code before the fix (`lock: "file"`,
    `closeRemoves: true`);
  - `file-lock`: the pid lock file alone (`lock: "file"`,
    `closeRemoves: false`);
  - `close-removes`: the extra socket removal in `close()` alone
    (`lock: "kernel"`, `closeRemoves: true`);
- `cli/src/service.ts` still has each line in `GUARDS` in `scripts/check.ts`,
  `cli/src/lock.ts` still has each line in `LOCK_GUARDS`, `cli/src/service.ts`
  has no `rmSync(paths.lock`, and has one `rmSync(paths.socket` call (the one
  before the bind).

The check runs offline in about 2 to 3 seconds once `bun install` has
installed dependencies in `cli/`.

## What the model covers

`scripts/llmos-service.tear.ts` models 3 starters (`s1`, `s2`, `s3`), up to
`MAX_CRASHES = 1`, and up to `32` steps per trial:

| Model | Code |
| --- | --- |
| `KernelAcquire` | `withStartLock`: real `tryLock(paths.lock)` from `cli/src/lock.ts` (`db.exec("BEGIN EXCLUSIVE")` on a per-trial `service.lock.db`); `null` (`SQLITE_BUSY`) keeps the starter at `"start"` to retry |
| `Probe` | `serveService`: `if (await socketLive(paths.socket))`, under the lock |
| `RemoveSocket` | `serveService`: `rmSync(paths.socket, { force: true })` before the bind |
| `Bind` | `server.listen(paths.socket)`, which fails with `EADDRINUSE` when any file is at the path |
| `Release` | the end of `withStartLock`: `held.release()` (`db.close()`) ends the transaction |
| `Close` | `close()`: `server.close()`, which unlinks the socket path by name (Bun and libuv both do this) and stops the listen |
| `Crash` | SIGKILL or a crash at any step: files stay, the listen stops, and the kernel drops the SQLite lock (`held.release()`) |
| `FileCreate`, `FileWrite`, `FileRead`, `FileBreak` | mutant only: the pid lock file before the fix (`writeFileSync(lock, pid, { flag: "wx" })`, and `rmSync(lock)` for an empty or dead holder) |
| `CloseRemove` | mutant only: the `rmSync(paths.socket)` that `close()` ran after `server.close()` before the fix |

Reach probes enforced by `cover` on the passing code run confirm every
non-mutant path executes: `kernel-acquire`, `kernel-acquire-busy`,
`probe-live`, `probe-dead`, `probe-stale`, `remove-socket`, `bind`,
`release`, `release-serve`, `release-exit`, `close`, `crash-holding`,
`crash-listening`, and `crash-serving`.

Assumptions, which the check does not cover:

- `socketLive` is accurate: a connect succeeds exactly when a process
  listens. A Unix-socket connect completes in the kernel, so a busy service
  still answers it. A full listen backlog would make it a false "down"; the
  starter would then replace a live socket and orphan that service.
- `server.listen` is one step. In the code, bind and listen are two
  syscalls; only a starter under the lock looks at the socket in between.
- Each process starts once. Three starters and one crash cover the
  interleavings of a host where clients start services again and again.
- Safety only: the model does not check that a start ever succeeds. A
  starter that waits more than 5 s for the lock gives up and exits with an
  error; the client runs its work in process.
- `close()`'s own `service.close()` (the qmd store) is not modeled; it runs
  after the socket is gone.

Sync commit: `0354092` (feat(hooks): gate non-vault calls in POSIX sh and
deliver Antigravity context (#85)). At that commit, the model describes the
code.

## When a change touches the covered code

1. Run `just verify-llmos-service` before and after the change.
2. Read the code change against the table above. When a step changes shape,
   such as a new lock, a socket removal, or a step moved out of
   `withStartLock`, update `scripts/llmos-service.tear.ts` to describe the
   new code first. Do not shape the model to make the check pass.
3. Inspect a failure by replaying the shrunk `tpbt1_` token printed by Tear:

```sh
NODE_PATH="$PWD/cli/node_modules" cli/node_modules/.bin/tear test \
  .agents/skills/verify-llmos-service/scripts/llmos-service.tear.ts \
  --fixed --replay <token>
```

   Pass `--bug-name <variant>` instead of `--fixed` to replay a mutant
   failure. Then check each step of that shrunk trace against the code, for
   example with real `llmos service serve` processes as in the test "starts
   that race end as one service" in `cli/test/service.test.ts`:
   - A step that cannot happen in the code: the model is wrong. Fix the model.
   - Every step can happen: it is a bug in the code. Report it. Never weaken
     an invariant to make it pass.
4. When a guard line moves or changes, update `GUARDS`, `LOCK_GUARDS`,
   `ABSENT`, or `ONCE` in `scripts/check.ts`, and keep the model in step.
5. After you confirm that the model describes the code, set the sync commit
   above to the commit you checked.

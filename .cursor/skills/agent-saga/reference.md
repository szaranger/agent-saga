# agent-saga reference

## Package exports

| Import | What it provides |
| --- | --- |
| `agent-saga` | `createSaga`, `MemoryTraceStore`, `TransientError`, `hashInput`, types |
| `agent-saga/sqlite` | `SqliteTraceStore` |
| `agent-saga/cli` | `main(argv)` programmatic CLI |

## createSaga

```ts
createSaga({
  store,          // TraceStore
  workflowName,   // string
  now?,           // () => ISO timestamp
  createRunId?,   // () => string
})
```

`saga.run({ input, workflow, runId?, signal? })`  
`saga.inspect(runId)` returns `{ runId, status, completedSteps, pendingSteps, failedSteps, divergences, wouldResume }`. Inspect does not append events.

## ctx.effect(stepId, definition)

| Field | Role |
| --- | --- |
| `input` | Hashed for replay matching. Keep it stable. |
| `run` | Async work. Receives `input`, `signal`, `attempt`, `stepId`, `idempotencyKey`. |
| `compensate` | Optional undo. Receives original `input` and successful `result`. |
| `idempotencyKey` | Reuse a prior successful result for the same key. |
| `retry` | `maxAttempts` (default 1), `backoffMs` (default 0), optional `retryOn`. |

Retries happen only when the error is a `TransientError`, has `transient: true`, or `retryOn` returns true. Abort errors are not retried.

## ctx.race / ctx.fork / ctx.cancel

- `ctx.race(tasks)` runs tasks concurrently and returns the first success. Losing branches are aborted through their `AbortSignal`.
- `ctx.fork(stepId, work)` returns `{ stepId, join, cancel }`.
- `ctx.cancel(reason?)` aborts the run. Each effect receives the abort `signal`.

## Replay and quarantine

Pass the same `runId` to continue a stalled run.

Reuse a completed step when `stepId` and input hash match. Otherwise:

| Reason | Meaning |
| --- | --- |
| `input_hash_mismatch` | Completed step replayed with different input |
| `quarantined_prior_failure` | A prior effect failed |
| `zombie_quarantined` | Effect dispatched with no terminal event |
| `unexpected_event` | Trace does not match the replay protocol |

`wouldResume` is true when status is `running`, or when the run is missing and the trace is empty.

Completed runs return the stored result. Quarantined, compensated, and compensation-failed runs stay unchanged.

## Statuses

`running` · `completed` · `compensated` · `compensation_failed` · `quarantined`

## Trace events

`RUN_STARTED`, `EFFECT_DISPATCHED`, `EFFECT_SUCCEEDED`, `EFFECT_FAILED`, `RECONCILIATION_RESOLVED`, `COMPENSATION_REGISTERED`, `COMPENSATION_STARTED`, `COMPENSATION_SUCCEEDED`, `COMPENSATION_FAILED`, `COMPENSATION_SKIPPED`, `REPLAY_DIVERGENCE`, `RUN_ABORTED`, `RUN_COMPLETED`.

## Stores

`MemoryTraceStore`: in-process. Lost when the process exits.

`SqliteTraceStore(path)`: append-only `saga_traces` plus `saga_runs` projection. Supports `getRun`, `listRuns`, `listQuarantinedRuns`, `listCompensationFailedRuns`, `listStalledRuns`. Call `close()` when finished.

Optional peer: `better-sqlite3` `^11 || ^12 || ^13`.

## CLI

```
agent-saga ps --db <path> [--status <status>] [--workflow-name <name>] [--json]
agent-saga trace <runId> --db <path> [--json]
agent-saga resume <runId> --db <path> --workflow <module> [--dry-run] [--json]
```

`--db` is required. `--dry-run` inspects and does not append events. Resume exits 0 only when status is `completed`.

Workflow module: export `workflow(ctx, input)` or a default function. Optional: `workflowName`, `input`.

## Hashing

`hashInput(value)` is a stable SHA-256 prefix of canonical JSON (sorted object keys). Use it only when you need to compare inputs yourself; the runner hashes effect input automatically.

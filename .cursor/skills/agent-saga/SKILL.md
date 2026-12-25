---
name: agent-saga
description: >-
  Implements deterministic side-effect orchestration with agent-saga: typed
  effects, LIFO compensation, retries, idempotency, race/fork/cancel, SQLite
  traces, and resume. Use when building or repairing multi-step agent tool
  pipelines, checkout-style workflows, compensating rollbacks, stalled-run
  recovery, or when the user mentions saga, compensate, replay, or agent-saga.
version: "1.0"
---

# Agent Saga

Use the `agent-saga` npm package when a workflow calls tools that mutate state and later steps can fail. Every mutating call goes through `ctx.effect`. Successful effects unwind in reverse order. Completed steps are replayed from the trace instead of re-running.

Requires Node.js `>= 20.19.0`.

## When to use

- Multi-step tool pipelines: reserve, charge, ship, notify
- Need undo on failure, retries, or idempotent charges
- Need to inspect, resume, or quarantine a stalled run
- Replacing ad-hoc try/catch rollback or a separate workflow server

## Install

```bash
npm install agent-saga
```

Durable traces need SQLite:

```bash
npm install agent-saga better-sqlite3
```

## Workflow

Copy and track:

```
- [ ] 1. Choose MemoryTraceStore or SqliteTraceStore
- [ ] 2. Wrap every side effect in ctx.effect with a stable stepId
- [ ] 3. Add compensate for every mutating success
- [ ] 4. Mark retryable tool failures as TransientError
- [ ] 5. Keep effect input identical across resume
- [ ] 6. Inspect before resume; do not re-invoke completed steps
```

### 1. Create the runner

In-process:

```ts
import { createSaga, MemoryTraceStore } from "agent-saga";

const saga = createSaga({
  store: new MemoryTraceStore(),
  workflowName: "checkout",
});
```

Across process restarts, use SQLite. CLI `ps` / `trace` / `resume` require a SQLite file.

```ts
import { createSaga } from "agent-saga";
import { SqliteTraceStore } from "agent-saga/sqlite";

const saga = createSaga({
  store: new SqliteTraceStore("./saga.sqlite"),
  workflowName: "checkout",
});
```

### 2. Run effects, not bare tool calls

```ts
const result = await saga.run({
  input: { sku: "sku_123" },
  workflow: async (ctx, input) => {
    const order = await ctx.effect("create-order", {
      input,
      run: async ({ input }) => createOrder(input.sku),
      compensate: async ({ result }) => cancelOrder(result.id),
    });

    await ctx.effect("charge", {
      input: { orderId: order.id },
      idempotencyKey: `charge:${order.id}`,
      retry: { maxAttempts: 3, backoffMs: 50 },
      run: async ({ input, signal }) => chargeCard(input.orderId, signal),
      compensate: async ({ result }) => refund(result.chargeId),
    });

    return order;
  },
});
```

`saga.run` returns `{ runId, status, result?, error? }`. Status is `running`, `completed`, `compensated`, `compensation_failed`, or `quarantined`.

### 3. Rules that must not be guessed

- Put the value that identifies the step in `input`. Replay matches `stepId` plus input hash. Changing input on resume quarantines with `input_hash_mismatch`.
- Pass `signal` into every cancellable tool.
- Throw `TransientError` (or set `retry.retryOn`) only for failures that should retry. Default retry is one attempt.
- Give payments and other non-idempotent tools an `idempotencyKey`. A later effect with the same key reuses the prior successful result.
- Compensation runs LIFO. A compensation failure stays `compensation_failed`. Do not rewrite it as `completed` or `compensated`.
- Resume with the same `runId`. Completed steps whose hash matches are reused; the effect body is not invoked again.
- Resume quarantines when a prior effect failed (`quarantined_prior_failure`), an effect was dispatched with no terminal event (`zombie_quarantined`), or a completed step is replayed with a different input hash.
- Completed runs return the stored result. Quarantined, compensated, and compensation-failed runs are left unchanged.

### 4. Race, fork, cancel

```ts
const winner = await ctx.race([
  (raceCtx) => raceCtx.effect("provider-a", { input, run: callA }),
  (raceCtx) => raceCtx.effect("provider-b", { input, run: callB }),
]);

const handle = ctx.fork("notify", (forkCtx) =>
  forkCtx.effect("email", { input, run: sendEmail })
);
handle.cancel("timeout");
await handle.join();

ctx.cancel("user aborted");
```

### 5. Inspect and resume

```ts
const inspection = await saga.inspect(runId);
```

CLI, SQLite only:

```bash
agent-saga ps --db ./saga.sqlite --json
agent-saga trace <runId> --db ./saga.sqlite --json
agent-saga resume <runId> --db ./saga.sqlite --workflow ./workflow.mjs --dry-run --json
agent-saga resume <runId> --db ./saga.sqlite --workflow ./workflow.mjs
```

The workflow module must export `workflow(ctx, input)` or a default function. Optional exports: `workflowName`, `input`. Always dry-run before a real resume.

## Additional resources

- API, stores, statuses, and CLI flags: [reference.md](reference.md)
- Checkout, retry, race, fork, and resume patterns: [examples.md](examples.md)

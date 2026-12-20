# agent-saga

Deterministic side-effect orchestration, cancellation, and compensating rollbacks for tool-calling agents.

`agent-saga` brings saga semantics—typed effects, `race` / `fork` / `cancel`, retry policies, idempotency keys, and LIFO compensating actions—to async LLM tool pipelines without requiring a separate workflow server. Every effect input, decision, cancellation signal, and compensation is recorded to an append-only trace so failed runs can be inspected, diffed, and resumed without re-spending tokens on completed steps.

## Install

```bash
npm install agent-saga
```

SQLite persistence is optional:

```bash
npm install agent-saga better-sqlite3
```

Requires Node.js `>= 20.19.0`.

## Website

The project site lives in [`docs/`](docs/). After GitHub Pages is enabled for this repository (source: GitHub Actions), it is published at [https://szaranger.github.io/agent-saga/](https://szaranger.github.io/agent-saga/).

Preview locally:

```bash
python3 -m http.server 4173 --directory docs
```

## Quick start

```ts
import { createSaga, MemoryTraceStore } from "agent-saga";

const saga = createSaga({
  store: new MemoryTraceStore(),
  workflowName: "checkout",
});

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

If a later step throws, successful effects are compensated in reverse order. Compensation failures stay `compensation_failed`; they are never rewritten as `completed` or `compensated`.

## Replay and resume

Pass the same `runId` to continue a stalled run. Completed steps whose `stepId` and input hash match are reused from the trace. The effect body is not invoked again.

Resume stops and quarantines the run when:

- a prior effect failed (`quarantined_prior_failure`)
- an effect was dispatched with no terminal event (`zombie_quarantined`)
- a completed step is replayed with a different input hash (`input_hash_mismatch`)

Completed runs return the stored result. Quarantined, compensated, and compensation-failed runs are left unchanged.

## Race, fork, and cancel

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

Each effect receives an `AbortSignal`. Cancellation is recorded on the trace.

## SQLite

```ts
import { createSaga } from "agent-saga";
import { SqliteTraceStore } from "agent-saga/sqlite";

const store = new SqliteTraceStore("./saga.sqlite");
const saga = createSaga({ store, workflowName: "checkout" });
```

`SqliteTraceStore` keeps an append-only `saga_traces` table and a `saga_runs` projection for listing, quarantine, compensation failure, and stalled-run queries.

## CLI

```bash
agent-saga ps --db ./saga.sqlite --json
agent-saga trace <runId> --db ./saga.sqlite --json
agent-saga resume <runId> --db ./saga.sqlite --workflow ./workflow.mjs --dry-run --json
agent-saga resume <runId> --db ./saga.sqlite --workflow ./workflow.mjs
```

The workflow module must export `workflow(ctx, input)` or a default function. Optional exports: `workflowName`, `input`.

`--dry-run` inspects the trace and does not append events. `--json` is supported on `ps`, `trace`, and `resume`.

Programmatic CLI entry:

```ts
import { main } from "agent-saga/cli";
await main(["ps", "--db", "./saga.sqlite", "--json"]);
```

## Examples

Runnable use cases live in [`examples/`](examples/README.md). They import this package, use in-memory fake tools, and cover compensation, retries, race/fork/cancel, SQLite persistence, and CLI resume.

```bash
npm run examples
```

## Subpath exports

- `agent-saga` (`src/index.ts`): Core runner, replay/reconciliation engine, and compensation stack helpers.
- `agent-saga/sqlite` (`src/sqlite-store.ts`): `SqliteTraceStore` with `saga_runs` projection table and indexes.
- `agent-saga/cli` (`src/cli.ts`): CLI (`ps`, `trace`, `resume`) and programmatic entry.

## License

Apache-2.0

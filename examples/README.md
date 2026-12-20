# agent-saga examples

Runnable use cases that import the local `agent-saga` package. Tools are in-memory fakes; nothing talks to a real payment, email, or LLM API.

## Setup

From the repository root:

```bash
npm run build
npm --prefix examples install
```

## Run

```bash
npm --prefix examples run 01
npm --prefix examples run 02
npm --prefix examples run 03
npm --prefix examples run 04
npm --prefix examples run 05
npm --prefix examples run all
```

Or from the repository root:

```bash
npm run examples
```

## Use cases

| Script | What it shows |
| --- | --- |
| `01-checkout-compensate.ts` | Reserve, order, and charge, then LIFO compensation when shipping fails |
| `02-retry-idempotency.ts` | Transient payment retries and reuse of an idempotency key |
| `03-race-providers.ts` | `ctx.race` between a fast and slow quote provider |
| `04-fork-cancel.ts` | `ctx.fork` a notification and cancel it on timeout |
| `05-sqlite-cli-resume.ts` | SQLite traces, CLI `ps` / `trace` / `resume --dry-run`, then resume |

`workflows/checkout.mjs` is the workflow module used by the CLI resume example. It exports `workflowName`, `input`, and `workflow(ctx, input)`.

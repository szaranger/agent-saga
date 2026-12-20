# Contributing to `agent-saga`

Thanks for your interest in `agent-saga`. Contributions that keep the core small, deterministic, and easy to audit are especially welcome.

## Development Setup

- Requires Node.js LTS (`>= 20.19.0`) and npm.
- Install dependencies:

```bash
npm ci
```

## Local Verification

```bash
npm run typecheck
npm run build
npm test
```

## Design Guidelines

- **Zero native lock-in at the root:** Keep `better-sqlite3` isolated behind `agent-saga/sqlite` as an optional peer dependency.
- **Store parity:** Any new `saga_runs` projection or query must match across `SqliteTraceStore` and `MemoryTraceStore`.
- **Explicit failure semantics:** Never silently collapse `compensation_failed` or `REPLAY_DIVERGENCE` into `completed` or `compensated`.
- **Safe CLI mutations:** Any new subcommand or flag that resumes, retries, or mutates trace state should support `--dry-run` and `--json`.

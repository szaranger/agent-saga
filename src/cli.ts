import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createSaga } from "./replay-runner.js";
import type { SagaRunStatus, TraceStore } from "./types.js";

export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

interface ParsedArgs {
  command?: string;
  positionals: string[];
  db?: string;
  json: boolean;
  dryRun: boolean;
  status?: SagaRunStatus;
  workflowName?: string;
  workflowModule?: string;
  help: boolean;
}

const STATUSES: SagaRunStatus[] = [
  "running",
  "completed",
  "compensated",
  "compensation_failed",
  "quarantined",
];

function writeLine(stream: { write(chunk: string): void }, value: string): void {
  stream.write(value.endsWith("\n") ? value : `${value}\n`);
}

function parseArgs(argv: string[]): ParsedArgs {
  const parsed: ParsedArgs = {
    positionals: [],
    json: false,
    dryRun: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") {
      parsed.json = true;
      continue;
    }
    if (arg === "--dry-run") {
      parsed.dryRun = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--db") {
      parsed.db = argv[++i];
      continue;
    }
    if (arg === "--status") {
      const value = argv[++i] as SagaRunStatus;
      parsed.status = value;
      continue;
    }
    if (arg === "--workflow") {
      const value = argv[++i];
      parsed.workflowModule = value;
      parsed.workflowName = value;
      continue;
    }
    if (arg === "--workflow-name") {
      parsed.workflowName = argv[++i];
      continue;
    }
    if (arg.startsWith("-")) {
      throw new Error(`unknown flag: ${arg}`);
    }
    if (!parsed.command) parsed.command = arg;
    else parsed.positionals.push(arg);
  }

  return parsed;
}

function usage(): string {
  return [
    "Usage:",
    "  agent-saga ps --db <path> [--status <status>] [--workflow-name <name>] [--json]",
    "  agent-saga trace <runId> --db <path> [--json]",
    "  agent-saga resume <runId> --db <path> --workflow <module> [--dry-run] [--json]",
  ].join("\n");
}

async function openStore(dbPath: string | undefined): Promise<TraceStore> {
  if (!dbPath) {
    throw new Error("--db <path> is required");
  }
  const { SqliteTraceStore } = await import("./sqlite-store.js");
  return new SqliteTraceStore(dbPath);
}

async function loadWorkflowModule(modulePath: string): Promise<{
  workflowName: string;
  input: unknown;
  workflow: (ctx: unknown, input: unknown) => Promise<unknown>;
}> {
  const href = pathToFileURL(resolve(modulePath)).href;
  const mod = (await import(href)) as Record<string, unknown>;
  const workflow = (mod.workflow ?? mod.default) as
    | ((ctx: unknown, input: unknown) => Promise<unknown>)
    | undefined;
  if (typeof workflow !== "function") {
    throw new Error("workflow module must export workflow() or a default function");
  }
  return {
    workflowName: typeof mod.workflowName === "string" ? mod.workflowName : "unknown",
    input: "input" in mod ? mod.input : {},
    workflow,
  };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  io: CliIo = { stdout: process.stdout, stderr: process.stderr }
): Promise<number> {
  let store: TraceStore | undefined;
  try {
    const args = parseArgs(argv);
    if (args.help || !args.command) {
      writeLine(io.stdout, usage());
      return args.help ? 0 : 1;
    }

    if (args.command === "ps") {
      store = await openStore(args.db);
      if (args.status && !STATUSES.includes(args.status)) {
        throw new Error(`invalid status: ${args.status}`);
      }
      const runs = await store.listRuns({
        statuses: args.status ? [args.status] : undefined,
        workflowName: args.workflowName,
      });
      if (args.json) {
        writeLine(io.stdout, JSON.stringify(runs));
      } else if (runs.length === 0) {
        writeLine(io.stdout, "no runs");
      } else {
        for (const run of runs) {
          writeLine(
            io.stdout,
            `${run.runId}\t${run.status}\t${run.workflowName}\t${run.lastActivityAt}`
          );
        }
      }
      return 0;
    }

    if (args.command === "trace") {
      const runId = args.positionals[0];
      if (!runId) throw new Error("trace requires <runId>");
      store = await openStore(args.db);
      const events = await store.read(runId);
      if (args.json) {
        writeLine(io.stdout, JSON.stringify(events));
      } else if (events.length === 0) {
        writeLine(io.stdout, `no trace for ${runId}`);
      } else {
        for (const event of events) {
          writeLine(
            io.stdout,
            `${event.seq}\t${event.timestamp}\t${event.type}\t${event.stepId}`
          );
        }
      }
      return 0;
    }

    if (args.command === "resume") {
      const runId = args.positionals[0];
      if (!runId) throw new Error("resume requires <runId>");
      if (!args.workflowModule) throw new Error("resume requires --workflow <module>");
      store = await openStore(args.db);
      const loaded = await loadWorkflowModule(args.workflowModule);
      const saga = createSaga({
        store,
        workflowName: loaded.workflowName,
      });
      const inspection = await saga.inspect(runId);

      if (args.dryRun) {
        if (args.json) {
          writeLine(io.stdout, JSON.stringify({ dryRun: true, ...inspection }));
        } else {
          writeLine(
            io.stdout,
            `dry-run ${runId}: status=${inspection.status} completed=${inspection.completedSteps.join(",") || "-"} pending=${inspection.pendingSteps.join(",") || "-"}`
          );
        }
        return 0;
      }

      const result = await saga.run({
        runId,
        input: loaded.input,
        workflow: loaded.workflow as never,
      });
      if (args.json) {
        writeLine(io.stdout, JSON.stringify(result));
      } else {
        writeLine(io.stdout, `${result.runId}\t${result.status}`);
      }
      return result.status === "completed" ? 0 : 1;
    }

    writeLine(io.stderr, `unknown subcommand: ${args.command}`);
    writeLine(io.stderr, usage());
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeLine(io.stderr, message);
    return 1;
  } finally {
    store?.close();
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  void main().then((code) => {
    process.exit(code);
  });
}

import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSaga, hashInput } from "agent-saga";
import { main } from "agent-saga/cli";
import { SqliteTraceStore } from "agent-saga/sqlite";

const examplesDir = dirname(fileURLToPath(import.meta.url));
const dataDir = join(examplesDir, ".data");
const dbPath = join(dataDir, "saga.sqlite");
const workflowPath = join(examplesDir, "workflows", "checkout.mjs");
const stalledRunId = "checkout-stalled";

rmSync(dataDir, { recursive: true, force: true });
mkdirSync(dataDir, { recursive: true });

const store = new SqliteTraceStore(dbPath);
const saga = createSaga({ store, workflowName: "checkout" });

const completed = await saga.run({
  runId: "checkout-ok",
  input: { sku: "sku_123", qty: 1, amount: 1299 },
  workflow: async (ctx, input) => {
    const reservation = await ctx.effect("reserve-inventory", {
      input: { sku: input.sku, qty: input.qty },
      run: async () => ({ reservationId: "rsv_ok" }),
    });
    return reservation;
  },
});

const reserveInput = { sku: "sku_123", qty: 1 };
const reserveHash = hashInput(reserveInput);
await store.append(stalledRunId, [
  {
    runId: stalledRunId,
    workflowName: "checkout",
    timestamp: "2026-01-01T00:00:00.000Z",
    type: "RUN_STARTED",
    stepId: "_run",
    payload: { workflowName: "checkout", input: { sku: "sku_123", qty: 1, amount: 1299 } },
  },
  {
    runId: stalledRunId,
    workflowName: "checkout",
    timestamp: "2026-01-01T00:00:01.000Z",
    type: "EFFECT_DISPATCHED",
    stepId: "reserve-inventory",
    inputHash: reserveHash,
    payload: { input: reserveInput, attempt: 1 },
  },
  {
    runId: stalledRunId,
    workflowName: "checkout",
    timestamp: "2026-01-01T00:00:02.000Z",
    type: "EFFECT_SUCCEEDED",
    stepId: "reserve-inventory",
    inputHash: reserveHash,
    payload: { result: { reservationId: "rsv_stalled" }, attempt: 1 },
  },
]);

store.close();

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: {
      stdout: {
        write(chunk: string) {
          stdout += chunk;
        },
      },
      stderr: {
        write(chunk: string) {
          stderr += chunk;
        },
      },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  };
}

const listed = capture();
const psCode = await main(["ps", "--db", dbPath, "--json"], listed.io);
if (psCode !== 0) throw new Error(listed.stderr() || "ps failed");
const runs = JSON.parse(listed.stdout()) as Array<{ runId: string; status: string }>;

const traced = capture();
const traceCode = await main(["trace", stalledRunId, "--db", dbPath, "--json"], traced.io);
if (traceCode !== 0) throw new Error(traced.stderr() || "trace failed");
const beforeEvents = JSON.parse(traced.stdout()) as unknown[];

const dryRun = capture();
const dryCode = await main(
  ["resume", stalledRunId, "--db", dbPath, "--workflow", workflowPath, "--dry-run", "--json"],
  dryRun.io
);
if (dryCode !== 0) throw new Error(dryRun.stderr() || "dry-run failed");
const inspection = JSON.parse(dryRun.stdout()) as {
  dryRun: boolean;
  completedSteps: string[];
  wouldResume: boolean;
};

const afterDry = new SqliteTraceStore(dbPath);
const afterDryEvents = await afterDry.read(stalledRunId);
afterDry.close();
if (afterDryEvents.length !== beforeEvents.length) {
  throw new Error("resume --dry-run appended events");
}

const resumed = capture();
const resumeCode = await main(
  ["resume", stalledRunId, "--db", dbPath, "--workflow", workflowPath, "--json"],
  resumed.io
);
if (resumeCode !== 0) throw new Error(resumed.stderr() || "resume failed");
const resumeResult = JSON.parse(resumed.stdout()) as { status: string; runId: string };

const finalStore = new SqliteTraceStore(dbPath);
const stalledSummary = await finalStore.getRun(stalledRunId);
const resumedTrace = await finalStore.read(stalledRunId);
finalStore.close();

const reserveRuns = resumedTrace.filter(
  (event) => event.stepId === "reserve-inventory" && event.type === "EFFECT_DISPATCHED"
);

console.log("05 sqlite CLI resume");
console.log(
  JSON.stringify(
    {
      completedStatus: completed.status,
      listed: runs.map((run) => `${run.runId}:${run.status}`),
      dryRun: inspection,
      resume: resumeResult,
      stalledStatus: stalledSummary?.status,
      reserveDispatches: reserveRuns.length,
    },
    null,
    2
  )
);

if (completed.status !== "completed") {
  throw new Error(`expected checkout-ok to complete, got ${completed.status}`);
}
if (!inspection.dryRun || !inspection.wouldResume) {
  throw new Error("expected dry-run to report a resumable stalled run");
}
if (resumeResult.status !== "completed" || stalledSummary?.status !== "completed") {
  throw new Error(`expected stalled run to resume to completed, got ${resumeResult.status}`);
}
if (reserveRuns.length !== 1) {
  throw new Error("resume re-dispatched reserve-inventory instead of replaying it");
}

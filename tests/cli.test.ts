import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { SqliteTraceStore } from "../src/sqlite-store.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-saga-cli-"));
  tempDirs.push(dir);
  return dir;
}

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

describe("CLI", () => {
  it("prints ps --json as an array", async () => {
    const dir = tempDir();
    const db = join(dir, "trace.sqlite");
    const captured = capture();
    const code = await main(["ps", "--db", db, "--json"], captured.io);
    expect(code).toBe(0);
    expect(JSON.parse(captured.stdout())).toEqual([]);
  });

  it("exits non-zero for an unknown subcommand", async () => {
    const dir = tempDir();
    const db = join(dir, "trace.sqlite");
    const captured = capture();
    const code = await main(["bogus", "--db", db], captured.io);
    expect(code).not.toBe(0);
    expect(captured.stderr()).toMatch(/unknown subcommand/);
  });

  it("does not append events during resume --dry-run", async () => {
    const dir = tempDir();
    const db = join(dir, "trace.sqlite");
    const workflowPath = join(dir, "workflow.mjs");
    writeFileSync(
      workflowPath,
      `
        export const workflowName = "checkout";
        export const input = { sku: "abc" };
        export async function workflow(ctx) {
          return ctx.effect("create-order", {
            input: { sku: "abc" },
            run: async () => ({ id: "ord_1" }),
          });
        }
      `
    );

    const store = new SqliteTraceStore(db);
    await store.append("run-1", [
      {
        runId: "run-1",
        timestamp: "2026-01-01T00:00:00.000Z",
        type: "RUN_STARTED",
        stepId: "_run",
        payload: { workflowName: "checkout" },
      },
    ]);
    const before = await store.read("run-1");
    store.close();

    const captured = capture();
    const code = await main(
      ["resume", "run-1", "--db", db, "--workflow", workflowPath, "--dry-run", "--json"],
      captured.io
    );
    expect(code).toBe(0);
    const payload = JSON.parse(captured.stdout());
    expect(payload.dryRun).toBe(true);
    expect(payload.runId).toBe("run-1");

    const afterStore = new SqliteTraceStore(db);
    const after = await afterStore.read("run-1");
    afterStore.close();
    expect(after).toHaveLength(before.length);
  });
});

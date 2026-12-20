import { createHash } from "node:crypto";

function canonicalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value ?? null;
  }

  if (Array.isArray(value)) {
    return value.map((entry) => canonicalize(entry));
  }

  const record = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = canonicalize(record[key]);
  }
  return sorted;
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(canonicalize(value ?? null));
}

export function hashInput(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);
}

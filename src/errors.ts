import type { ReplayDivergenceReason, SerializedError } from "./types.js";

export class TransientError extends Error {
  readonly transient = true;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TransientError";
  }
}

export class SagaAbortError extends Error {
  constructor(message = "saga aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export class ReplayDivergenceError extends Error {
  readonly reason: ReplayDivergenceReason;
  readonly stepId: string;

  constructor(reason: ReplayDivergenceReason, stepId: string, message?: string) {
    super(message ?? `replay divergence (${reason}) at step ${stepId}`);
    this.name = "ReplayDivergenceError";
    this.reason = reason;
    this.stepId = stepId;
  }
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return { message: error.message, name: error.name };
  }
  return { message: String(error) };
}

export function isTransientError(error: unknown): boolean {
  if (error instanceof TransientError) return true;
  if (error && typeof error === "object" && "transient" in error) {
    return Boolean((error as { transient?: unknown }).transient);
  }
  return false;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

export function abortError(signal: AbortSignal): SagaAbortError {
  if (typeof signal.reason === "string" && signal.reason.length > 0) {
    return new SagaAbortError(signal.reason);
  }
  if (signal.reason instanceof Error) {
    return new SagaAbortError(signal.reason.message);
  }
  return new SagaAbortError();
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw abortError(signal);
  }
}

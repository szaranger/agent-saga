import { randomUUID } from "node:crypto";
import { CompensationStack, type CompensationRecord } from "./compensation.js";
import {
  ReplayDivergenceError,
  isAbortError,
  isTransientError,
  serializeError,
  throwIfAborted,
} from "./errors.js";
import { hashInput } from "./hash.js";
import type {
  CreateSagaOptions,
  EffectDefinition,
  ForkHandle,
  ReplayDivergenceReason,
  RunOptions,
  SagaContext,
  SagaRunResult,
  SagaRunStatus,
  TraceEvent,
  TraceStore,
} from "./types.js";

export { TransientError } from "./errors.js";

interface StepHistory {
  dispatched?: TraceEvent;
  succeeded?: TraceEvent;
  failed?: TraceEvent;
  result?: unknown;
}

interface IdempotentSuccess {
  stepId: string;
  inputHash?: string;
  result: unknown;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function payloadResult(event: TraceEvent | undefined): unknown {
  if (!event || !event.payload || typeof event.payload !== "object") return undefined;
  return (event.payload as { result?: unknown }).result;
}

function payloadErrorMessage(event: TraceEvent | undefined): string | undefined {
  if (!event || !event.payload || typeof event.payload !== "object") return undefined;
  const error = (event.payload as { error?: { message?: unknown } }).error;
  return typeof error?.message === "string" ? error.message : undefined;
}

function indexTrace(events: TraceEvent[]): {
  steps: Map<string, StepHistory>;
  idempotency: Map<string, IdempotentSuccess>;
  completedResult: unknown;
  completed: boolean;
} {
  const steps = new Map<string, StepHistory>();
  const idempotency = new Map<string, IdempotentSuccess>();
  let completed = false;
  let completedResult: unknown;

  for (const event of events) {
    if (event.type === "RUN_COMPLETED") {
      completed = true;
      completedResult = payloadResult(event);
    }

    if (!event.stepId || event.stepId === "_run") continue;

    const history = steps.get(event.stepId) ?? {};
    if (event.type === "EFFECT_DISPATCHED") {
      history.dispatched = event;
      history.succeeded = undefined;
      history.failed = undefined;
    } else if (event.type === "EFFECT_SUCCEEDED" || event.type === "RECONCILIATION_RESOLVED") {
      history.succeeded = event;
      history.failed = undefined;
      history.result = payloadResult(event);
      if (event.idempotencyKey) {
        idempotency.set(event.idempotencyKey, {
          stepId: event.stepId,
          inputHash: event.inputHash,
          result: history.result,
        });
      }
    } else if (event.type === "EFFECT_FAILED") {
      history.failed = event;
    }
    steps.set(event.stepId, history);
  }

  return { steps, idempotency, completedResult, completed };
}

class SagaRuntime {
  readonly runId: string;
  readonly workflowName: string;
  readonly controller: AbortController;
  readonly store: TraceStore;
  readonly now: () => string;
  readonly compensations = new CompensationStack();
  readonly priorSteps: Map<string, StepHistory>;
  readonly priorIdempotency: Map<string, IdempotentSuccess>;
  readonly replay: boolean;
  private readonly forks = new Map<string, AbortController>();

  constructor(options: {
    runId: string;
    workflowName: string;
    store: TraceStore;
    now: () => string;
    signal?: AbortSignal;
    priorEvents: TraceEvent[];
  }) {
    this.runId = options.runId;
    this.workflowName = options.workflowName;
    this.store = options.store;
    this.now = options.now;
    this.controller = new AbortController();
    this.replay = options.priorEvents.length > 0;

    const indexed = indexTrace(options.priorEvents);
    this.priorSteps = indexed.steps;
    this.priorIdempotency = indexed.idempotency;

    if (options.signal) {
      if (options.signal.aborted) {
        this.controller.abort(options.signal.reason);
      } else {
        options.signal.addEventListener(
          "abort",
          () => this.controller.abort(options.signal?.reason),
          { once: true }
        );
      }
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  async append(events: TraceEvent[]): Promise<TraceEvent[]> {
    return this.store.append(this.runId, events);
  }

  event(
    type: TraceEvent["type"],
    stepId: string,
    payload: unknown,
    extra: Partial<TraceEvent> = {}
  ): TraceEvent {
    return {
      runId: this.runId,
      workflowName: this.workflowName,
      timestamp: this.now(),
      type,
      stepId,
      payload,
      ...extra,
    };
  }

  cancel(reason?: string): void {
    this.controller.abort(reason ?? "cancelled");
    for (const fork of this.forks.values()) {
      fork.abort(reason ?? "cancelled");
    }
  }

  createContext(signal: AbortSignal = this.signal): SagaContext {
    return {
      runId: this.runId,
      workflowName: this.workflowName,
      signal,
      effect: (stepId, definition) => this.runEffect(stepId, definition, signal),
      race: (tasks) => this.race(tasks, signal),
      fork: (stepId, work) => this.fork(stepId, work, signal),
      cancel: (reason) => this.cancel(reason),
    };
  }

  private async diverge(
    stepId: string,
    reason: ReplayDivergenceReason,
    extra: Record<string, unknown> = {}
  ): Promise<never> {
    await this.append([
      this.event("REPLAY_DIVERGENCE", stepId, { reason, ...extra }),
    ]);
    throw new ReplayDivergenceError(reason, stepId);
  }

  private async runEffect<TInput, TResult>(
    stepId: string,
    definition: EffectDefinition<TInput, TResult>,
    parentSignal: AbortSignal
  ): Promise<TResult> {
    throwIfAborted(parentSignal);

    const inputHash = hashInput(definition.input);
    const prior = this.priorSteps.get(stepId);

    if (definition.idempotencyKey) {
      const priorSuccess = this.priorIdempotency.get(definition.idempotencyKey);
      if (priorSuccess) {
        if (priorSuccess.inputHash && priorSuccess.inputHash !== inputHash) {
          await this.diverge(stepId, "input_hash_mismatch", {
            expected: priorSuccess.inputHash,
            actual: inputHash,
            idempotencyKey: definition.idempotencyKey,
          });
        }
        await this.registerCompensation(stepId, definition, priorSuccess.result as TResult);
        return priorSuccess.result as TResult;
      }
    }

    if (prior?.succeeded) {
      if (prior.succeeded.inputHash && prior.succeeded.inputHash !== inputHash) {
        await this.diverge(stepId, "input_hash_mismatch", {
          expected: prior.succeeded.inputHash,
          actual: inputHash,
        });
      }
      await this.registerCompensation(stepId, definition, prior.result as TResult);
      return prior.result as TResult;
    }

    if (prior?.dispatched && !prior.succeeded && !prior.failed) {
      await this.diverge(stepId, "zombie_quarantined", {
        priorError: "effect dispatched without a terminal event",
      });
    }

    if (prior?.failed && !prior.succeeded) {
      await this.diverge(stepId, "quarantined_prior_failure", {
        priorError: payloadErrorMessage(prior.failed) ?? "effect_failed",
      });
    }

    const retry = definition.retry ?? {};
    const maxAttempts = Math.max(1, retry.maxAttempts ?? 1);
    const backoffMs = retry.backoffMs ?? 0;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      throwIfAborted(parentSignal);

      await this.append([
        this.event(
          "EFFECT_DISPATCHED",
          stepId,
          { input: definition.input, attempt },
          {
            inputHash,
            idempotencyKey: definition.idempotencyKey,
          }
        ),
      ]);

      try {
        const result = await definition.run({
          input: definition.input,
          signal: parentSignal,
          attempt,
          idempotencyKey: definition.idempotencyKey,
          stepId,
        });

        await this.append([
          this.event(
            "EFFECT_SUCCEEDED",
            stepId,
            { result, attempt },
            {
              inputHash,
              idempotencyKey: definition.idempotencyKey,
            }
          ),
        ]);

        if (definition.idempotencyKey) {
          this.priorIdempotency.set(definition.idempotencyKey, {
            stepId,
            inputHash,
            result,
          });
        }

        await this.registerCompensation(stepId, definition, result);
        return result;
      } catch (error) {
        lastError = error;
        const transient =
          isTransientError(error) || Boolean(retry.retryOn?.(error));
        await this.append([
          this.event(
            "EFFECT_FAILED",
            stepId,
            { error: serializeError(error), attempt },
            {
              inputHash,
              idempotencyKey: definition.idempotencyKey,
              transientError: transient,
            }
          ),
        ]);

        const aborted = parentSignal.aborted || isAbortError(error);
        if (aborted || !transient || attempt >= maxAttempts) {
          throw error;
        }
        await sleep(backoffMs, parentSignal);
      }
    }

    throw lastError;
  }

  private async registerCompensation<TInput, TResult>(
    stepId: string,
    definition: EffectDefinition<TInput, TResult>,
    result: TResult
  ): Promise<void> {
    if (!definition.compensate) return;
    const alreadyRegistered = this.compensations
      .snapshot()
      .some((entry) => entry.stepId === stepId);
    if (alreadyRegistered) return;

    this.compensations.register({
      stepId,
      input: definition.input,
      result,
      compensate: definition.compensate,
    });

    await this.append([
      this.event("COMPENSATION_REGISTERED", stepId, {
        hasCompensate: true,
      }),
    ]);
  }

  private async race<T>(
    tasks: Array<(ctx: SagaContext) => Promise<T>>,
    parentSignal: AbortSignal
  ): Promise<T> {
    if (tasks.length === 0) {
      throw new Error("race requires at least one task");
    }

    throwIfAborted(parentSignal);
    const racers = tasks.map(() => new AbortController());
    const abortLosers = (winnerIndex: number) => {
      racers.forEach((controller, index) => {
        if (index !== winnerIndex) controller.abort("race_lost");
      });
    };

    const onParentAbort = () => {
      for (const controller of racers) controller.abort(parentSignal.reason);
    };
    parentSignal.addEventListener("abort", onParentAbort, { once: true });

    try {
      const running = tasks.map((task, index) =>
        Promise.resolve()
          .then(() => {
            throwIfAborted(racers[index].signal);
            return task(this.createContext(racers[index].signal));
          })
          .then((value) => ({ index, value }))
      );

      const winner = await Promise.any(running);
      abortLosers(winner.index);
      await Promise.allSettled(running);
      return winner.value;
    } catch (error) {
      for (const controller of racers) controller.abort("race_failed");
      if (error instanceof AggregateError) {
        throw error.errors[0] ?? error;
      }
      throw error;
    } finally {
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }

  private fork<T>(
    stepId: string,
    work: (ctx: SagaContext) => Promise<T>,
    parentSignal: AbortSignal
  ): ForkHandle<T> {
    const controller = new AbortController();
    this.forks.set(stepId, controller);

    const onParentAbort = () => controller.abort(parentSignal.reason);
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }

    const promise = Promise.resolve()
      .then(() => {
        throwIfAborted(controller.signal);
        return work(this.createContext(controller.signal));
      })
      .finally(() => {
        parentSignal.removeEventListener("abort", onParentAbort);
        this.forks.delete(stepId);
      });

    return {
      stepId,
      join: () => promise,
      cancel: (reason) => controller.abort(reason ?? "cancelled"),
    };
  }

  async compensateAll(): Promise<"succeeded" | "failed" | "skipped"> {
    if (this.compensations.size === 0) return "skipped";

    const unwindSignal = new AbortController().signal;
    const result = await this.compensations.unwind(unwindSignal, {
      onStart: async (record: CompensationRecord) => {
        await this.append([this.event("COMPENSATION_STARTED", record.stepId, {})]);
      },
      onSuccess: async (record: CompensationRecord) => {
        await this.append([this.event("COMPENSATION_SUCCEEDED", record.stepId, {})]);
      },
      onSkip: async (record: CompensationRecord) => {
        await this.append([this.event("COMPENSATION_SKIPPED", record.stepId, {})]);
      },
      onFailure: async (record: CompensationRecord, error: unknown) => {
        await this.append([
          this.event("COMPENSATION_FAILED", record.stepId, {
            error: serializeError(error),
          }),
        ]);
      },
    });

    return result.failed ? "failed" : "succeeded";
  }
}

export interface ReplayInspection {
  runId: string;
  status: SagaRunStatus | "missing";
  completedSteps: string[];
  pendingSteps: string[];
  failedSteps: string[];
  divergences: Array<{ stepId: string; reason?: string }>;
  wouldResume: boolean;
}

export function inspectTrace(runId: string, events: TraceEvent[], status?: SagaRunStatus | null): ReplayInspection {
  const indexed = indexTrace(events);
  const completedSteps: string[] = [];
  const pendingSteps: string[] = [];
  const failedSteps: string[] = [];
  const divergences: Array<{ stepId: string; reason?: string }> = [];

  for (const [stepId, history] of indexed.steps) {
    if (history.succeeded) completedSteps.push(stepId);
    else if (history.failed) failedSteps.push(stepId);
    else if (history.dispatched) pendingSteps.push(stepId);
  }

  for (const event of events) {
    if (event.type === "REPLAY_DIVERGENCE") {
      const reason =
        event.payload && typeof event.payload === "object"
          ? (event.payload as { reason?: string }).reason
          : undefined;
      divergences.push({ stepId: event.stepId, reason });
    }
  }

  const resolvedStatus = status ?? (events.length === 0 ? "missing" : "running");
  const wouldResume =
    resolvedStatus === "running" ||
    (resolvedStatus === "missing" && events.length === 0);

  return {
    runId,
    status: resolvedStatus,
    completedSteps,
    pendingSteps,
    failedSteps,
    divergences,
    wouldResume,
  };
}

export class ReplayRunner {
  private readonly store: TraceStore;
  private readonly workflowName: string;
  private readonly now: () => string;
  private readonly createRunId: () => string;

  constructor(options: CreateSagaOptions) {
    this.store = options.store;
    this.workflowName = options.workflowName;
    this.now = options.now ?? (() => new Date().toISOString());
    this.createRunId = options.createRunId ?? (() => randomUUID());
  }

  async inspect(runId: string): Promise<ReplayInspection> {
    const [events, summary] = await Promise.all([
      this.store.read(runId),
      this.store.getRun(runId),
    ]);
    return inspectTrace(runId, events, summary?.status ?? null);
  }

  async run<TInput, TResult>(
    options: RunOptions<TInput, TResult>
  ): Promise<SagaRunResult<TResult>> {
    const runId = options.runId ?? this.createRunId();
    const priorEvents = options.runId ? await this.store.read(runId) : [];
    const priorSummary = options.runId ? await this.store.getRun(runId) : null;
    const indexed = indexTrace(priorEvents);

    if (priorSummary?.status === "completed" && indexed.completed) {
      return {
        runId,
        status: "completed",
        result: indexed.completedResult as TResult,
      };
    }

    if (
      priorSummary?.status === "quarantined" ||
      priorSummary?.status === "compensation_failed" ||
      priorSummary?.status === "compensated"
    ) {
      return {
        runId,
        status: priorSummary.status,
        error: {
          message: priorSummary.lastError ?? priorSummary.status,
        },
      };
    }

    const runtime = new SagaRuntime({
      runId,
      workflowName: this.workflowName,
      store: this.store,
      now: this.now,
      signal: options.signal,
      priorEvents,
    });

    await runtime.append([
      runtime.event("RUN_STARTED", "_run", {
        workflowName: this.workflowName,
        resume: priorEvents.length > 0,
        input: options.input,
      }),
    ]);

    try {
      const result = await options.workflow(runtime.createContext(), options.input);
      await runtime.append([
        runtime.event("RUN_COMPLETED", "_run", { result }),
      ]);
      const summary = await this.store.getRun(runId);
      return {
        runId,
        status: summary?.status ?? "completed",
        result,
      };
    } catch (error) {
      const compensationStatus = await runtime.compensateAll();
      await runtime.append([
        runtime.event("RUN_ABORTED", "_run", {
          error: serializeError(error),
          compensationStatus,
        }),
      ]);
      const summary = await this.store.getRun(runId);
      return {
        runId,
        status: summary?.status ?? (compensationStatus === "failed" ? "compensation_failed" : "compensated"),
        error: serializeError(error),
      };
    }
  }
}

export function createSaga(options: CreateSagaOptions): ReplayRunner {
  return new ReplayRunner(options);
}

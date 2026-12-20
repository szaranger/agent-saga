export type TraceEventType =
  | "RUN_STARTED"
  | "EFFECT_DISPATCHED"
  | "EFFECT_SUCCEEDED"
  | "EFFECT_FAILED"
  | "RECONCILIATION_RESOLVED"
  | "COMPENSATION_REGISTERED"
  | "COMPENSATION_STARTED"
  | "COMPENSATION_SUCCEEDED"
  | "COMPENSATION_FAILED"
  | "COMPENSATION_SKIPPED"
  | "REPLAY_DIVERGENCE"
  | "RUN_ABORTED"
  | "RUN_COMPLETED";

export type SagaRunStatus =
  | "running"
  | "completed"
  | "compensated"
  | "compensation_failed"
  | "quarantined";

export interface TraceEvent {
  seq?: number;
  runId: string;
  workflowName?: string;
  timestamp: string;
  type: TraceEventType;
  stepId: string;
  idempotencyKey?: string;
  inputHash?: string;
  transientError?: boolean;
  payload: unknown;
}

export interface SagaRunSummary {
  runId: string;
  workflowName: string;
  status: SagaRunStatus;
  startedAt: string;
  lastActivityAt: string;
  completedAt: string | null;
  eventCount: number;
  pendingSteps: number;
  divergenceCount: number;
  compensationFailures: number;
  lastError: string | null;
}

export interface RunQueryFilter {
  statuses?: SagaRunStatus[];
  workflowName?: string;
  limit?: number;
  offset?: number;
}

export interface TraceStore {
  append(runId: string, events: TraceEvent[]): Promise<TraceEvent[]>;
  read(runId: string): Promise<TraceEvent[]>;
  getRun(runId: string): Promise<SagaRunSummary | null>;
  listRuns(filter?: RunQueryFilter): Promise<SagaRunSummary[]>;
  listQuarantinedRuns(limit?: number): Promise<SagaRunSummary[]>;
  listCompensationFailedRuns(limit?: number): Promise<SagaRunSummary[]>;
  listStalledRuns(olderThanIso: string, limit?: number): Promise<SagaRunSummary[]>;
  close(): void;
}

export interface RetryPolicy {
  maxAttempts?: number;
  backoffMs?: number;
  retryOn?: (error: unknown) => boolean;
}

export interface EffectRunContext<TInput> {
  input: TInput;
  signal: AbortSignal;
  attempt: number;
  idempotencyKey?: string;
  stepId: string;
}

export interface CompensateContext<TInput, TResult> {
  input: TInput;
  result: TResult;
  signal: AbortSignal;
  stepId: string;
}

export interface EffectDefinition<TInput, TResult> {
  input: TInput;
  idempotencyKey?: string;
  retry?: RetryPolicy;
  run: (ctx: EffectRunContext<TInput>) => Promise<TResult>;
  compensate?: (ctx: CompensateContext<TInput, TResult>) => Promise<void>;
}

export interface ForkHandle<T> {
  readonly stepId: string;
  join(): Promise<T>;
  cancel(reason?: string): void;
}

export interface SagaContext {
  readonly runId: string;
  readonly workflowName: string;
  readonly signal: AbortSignal;
  effect<TInput, TResult>(
    stepId: string,
    definition: EffectDefinition<TInput, TResult>
  ): Promise<TResult>;
  race<T>(tasks: Array<(ctx: SagaContext) => Promise<T>>): Promise<T>;
  fork<T>(stepId: string, work: (ctx: SagaContext) => Promise<T>): ForkHandle<T>;
  cancel(reason?: string): void;
}

export interface CreateSagaOptions {
  store: TraceStore;
  workflowName: string;
  now?: () => string;
  createRunId?: () => string;
}

export interface RunOptions<TInput, TResult> {
  runId?: string;
  input: TInput;
  workflow: (ctx: SagaContext, input: TInput) => Promise<TResult>;
  signal?: AbortSignal;
}

export interface SagaRunResult<TResult> {
  runId: string;
  status: SagaRunStatus;
  result?: TResult;
  error?: { message: string; name?: string };
}

export interface SerializedError {
  message: string;
  name?: string;
}

export type ReplayDivergenceReason =
  | "input_hash_mismatch"
  | "quarantined_prior_failure"
  | "zombie_quarantined"
  | "unexpected_event";

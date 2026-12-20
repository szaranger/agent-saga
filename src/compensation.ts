import type { CompensateContext } from "./types.js";

export interface CompensationRecord<TInput = unknown, TResult = unknown> {
  stepId: string;
  input: TInput;
  result: TResult;
  compensate?: (ctx: CompensateContext<TInput, TResult>) => Promise<void>;
}

export interface CompensationUnwindResult {
  failed: boolean;
  errors: Array<{ stepId: string; error: unknown }>;
}

export class CompensationStack {
  private readonly entries: CompensationRecord[] = [];

  get size(): number {
    return this.entries.length;
  }

  register<TInput, TResult>(record: CompensationRecord<TInput, TResult>): void {
    this.entries.push(record as CompensationRecord);
  }

  snapshot(): CompensationRecord[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  async unwind(
    signal: AbortSignal,
    hooks?: {
      onStart?: (record: CompensationRecord) => Promise<void> | void;
      onSuccess?: (record: CompensationRecord) => Promise<void> | void;
      onSkip?: (record: CompensationRecord) => Promise<void> | void;
      onFailure?: (record: CompensationRecord, error: unknown) => Promise<void> | void;
    }
  ): Promise<CompensationUnwindResult> {
    const errors: Array<{ stepId: string; error: unknown }> = [];

    while (this.entries.length > 0) {
      const record = this.entries.pop();
      if (!record) break;

      if (!record.compensate) {
        await hooks?.onSkip?.(record);
        continue;
      }

      await hooks?.onStart?.(record);
      try {
        await record.compensate({
          input: record.input,
          result: record.result,
          signal,
          stepId: record.stepId,
        });
        await hooks?.onSuccess?.(record);
      } catch (error) {
        errors.push({ stepId: record.stepId, error });
        await hooks?.onFailure?.(record, error);
      }
    }

    return { failed: errors.length > 0, errors };
  }
}

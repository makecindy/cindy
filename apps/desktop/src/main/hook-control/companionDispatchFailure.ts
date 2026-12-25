export type CompanionDispatchFailureReason = 'model-unavailable' | 'no-model' | 'companion-unavailable';

export class CompanionDispatchFailure extends Error {
  override readonly name = 'CompanionDispatchFailure';

  constructor(
    readonly reason: CompanionDispatchFailureReason,
    readonly companionName: string | null,
    cause?: unknown,
  ) {
    super(cause instanceof Error ? cause.message : `companion ${reason}`, cause === undefined ? undefined : { cause });
  }
}

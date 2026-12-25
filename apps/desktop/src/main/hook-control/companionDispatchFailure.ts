const COMPANION_UNAVAILABLE_SESSION_PREFIX = 'companion-unavailable:';

export function companionUnavailableSessionId(requestId: string): string {
  return `${COMPANION_UNAVAILABLE_SESSION_PREFIX}${requestId}`;
}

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

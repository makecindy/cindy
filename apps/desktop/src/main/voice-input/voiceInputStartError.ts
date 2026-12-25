import { VOICE_INPUT_RATE_LIMITED_MESSAGE } from '../../shared/voiceInputErrors.js';

export function isVoiceInputStartRateLimited(error: unknown): boolean {
  const failures: unknown[] = error instanceof AggregateError ? error.errors : [error];
  return failures.length > 0 && failures.every((failure) => (
    failure instanceof Error
    && 'code' in failure && failure.code === 'RATE_LIMITED'
    && 'statusCode' in failure && failure.statusCode === 429
  ));
}

export function getVoiceInputRateLimitMessage(error: unknown): string | undefined {
  return isVoiceInputStartRateLimited(error) ? VOICE_INPUT_RATE_LIMITED_MESSAGE : undefined;
}

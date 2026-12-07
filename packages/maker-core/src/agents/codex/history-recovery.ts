/** Indexed native history belongs to Codex. The host can rebuild from Cindy's transcript. */
export class CodexHistoryRecoveryRequiredError extends Error {
  readonly code = 'CODEX_HISTORY_RECOVERY_REQUIRED';

  constructor() {
    super(
      'Codex native history requires a Cindy context handoff instead of in-place rewriting',
    );
    this.name = 'CodexHistoryRecoveryRequiredError';
  }
}

function matchesThreadHistoryProjectionMismatch(message: string): boolean {
  for (const line of message.split('\n')) {
    const prefix = /thread history projection/i.exec(line);
    if (
      prefix &&
      /expected ordinal \d+, got \d+/i.test(
        line.slice(prefix.index + prefix[0].length),
      )
    ) {
      return true;
    }
  }
  return false;
}

/** Explicit native handoff requests and broken history qualify; raw auth, transport and cancellation do not. */
export function isCodexHistoryRecoveryRequired(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('code' in error && error.code === 'CODEX_HISTORY_RECOVERY_REQUIRED')
    return true;
  return (
    error instanceof Error &&
    (matchesThreadHistoryProjectionMismatch(error.message) ||
      /^Codex rollout not found for thread \S+$/.test(error.message) ||
      /(?:^|: )no rollout found for thread id [\w-]+(?:$|["}])/i.test(
        error.message,
      ))
  );
}

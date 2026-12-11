export type SchedulerToolErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_PARAMS'
  | 'INTERNAL'
  | 'SCHEDULER_NOT_READY'
  | 'UNSUPPORTED_CAPABILITY'
  | 'WORKTREE_UNAVAILABLE'
  | 'UTILITY_MODEL_NO_CANDIDATE'
  | 'UTILITY_MODEL_ALL_CANDIDATES_FAILED'
  | 'UTILITY_MODEL_EMPTY_RESPONSE'
  | 'UTILITY_MODEL_TIMEOUT';

export interface SchedulerToolError {
  code: SchedulerToolErrorCode;
  message: string;
}

export function classifySchedulerError(err: unknown): SchedulerToolError {
  const message = err instanceof Error ? err.message : String(err);
  const utilityCode = /^\[(UTILITY_MODEL_(?:NO_CANDIDATE|ALL_CANDIDATES_FAILED|EMPTY_RESPONSE|TIMEOUT))\]/
    .exec(message)?.[1];
  if (utilityCode) {
    const hints: Record<string, string> = {
      UTILITY_MODEL_ALL_CANDIDATES_FAILED:
        ' All utility-model candidates failed. You can bypass generation by passing the "script" parameter directly with a hand-written check script.',
      UTILITY_MODEL_NO_CANDIDATE:
        ' No utility-model candidate is configured. You can bypass generation by passing the "script" parameter directly.',
      UTILITY_MODEL_TIMEOUT:
        ' The utility-model call timed out. You can bypass generation by passing the "script" parameter directly.',
      UTILITY_MODEL_EMPTY_RESPONSE:
        ' The utility-model returned an empty response. You can bypass generation by passing the "script" parameter directly.',
    };
    const hint = hints[utilityCode] ?? '';
    return { code: utilityCode as SchedulerToolErrorCode, message: message + hint };
  }
  if (/scheduler not started/i.test(message)) {
    return { code: 'SCHEDULER_NOT_READY', message };
  }
  const structuredPrefixes = [
    ['[INVALID_PARAMS]', 'INVALID_PARAMS'],
    ['[UNSUPPORTED_CAPABILITY]', 'UNSUPPORTED_CAPABILITY'],
    ['[WORKTREE_UNAVAILABLE]', 'WORKTREE_UNAVAILABLE'],
    ['[NOT_FOUND]', 'NOT_FOUND'],
  ] as const;
  for (const [prefix, code] of structuredPrefixes) {
    if (message.startsWith(prefix)) {
      const suffix = message.slice(prefix.length);
      const reason = suffix.trimStart();
      if (reason && reason.length < suffix.length) {
        return { code, message: reason };
      }
    }
  }
  if (/not found/i.test(message)) {
    return { code: 'NOT_FOUND', message };
  }
  if (/invalid|cron|timezone|script execution/i.test(message)) {
    return { code: 'INVALID_PARAMS', message };
  }
  return { code: 'INTERNAL', message };
}

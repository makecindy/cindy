const REFINER_MODEL_OUTPUT_ERROR_FLAG = '__voiceInputRefinerModelOutputError';

export function markRefinerModelOutputError(error: unknown): unknown {
  const target = error && typeof error === 'object' ? error : new Error(String(error));
  (target as Record<string, unknown>)[REFINER_MODEL_OUTPUT_ERROR_FLAG] = true;
  return target;
}

export function isRefinerModelOutputError(error: unknown): boolean {
  return Boolean(
    error
    && typeof error === 'object'
    && (error as Record<string, unknown>)[REFINER_MODEL_OUTPUT_ERROR_FLAG] === true,
  );
}

const MAX_CAUSE_DEPTH = 3;

export function describeErrorWithCause(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [describeSingleError(error)];
  let cause: unknown = error.cause;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && cause !== undefined && cause !== null; depth += 1) {
    if (cause instanceof Error) {
      parts.push(describeSingleError(cause));
      cause = cause.cause;
    } else {
      parts.push(String(cause));
      break;
    }
  }
  return parts.filter(Boolean).join(' <- ');
}

function describeSingleError(error: Error): string {
  const code = (error as NodeJS.ErrnoException).code;
  if (code && !error.message.includes(String(code))) {
    return error.message ? `${error.message} (${code})` : String(code);
  }
  return error.message;
}

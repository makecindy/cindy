/**
 * Local request-body limit rejection from Cindy's loopback proxy.
 *
 * The proxy stops an unshrinkable text request before dispatch and returns an
 * HTTP 413 whose JSON error carries a stable code plus the actual and allowed
 * byte counts. Pi surfaces that body as the assistant turn's errorMessage, so
 * the translator can keep a truthful, structured reason instead of treating it
 * as a transient network failure. Keep the marker aligned with
 * `packages/anthropic-compat-proxy/src/server.ts`.
 */
export const REQUEST_TOO_LARGE_REASON = 'request-too-large';
export const REQUEST_TOO_LARGE_CODE = 'cindy_request_body_limit';

export interface RequestTooLargeDetails {
  message: string;
  actualBytes?: number;
  limitBytes?: number;
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : undefined;
  return parsed !== undefined && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function jsonString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Parse the proxy's structured 413 body. Pi may prefix the HTTP status, wrap
 * the body, or truncate it, so tolerate text around one JSON object and fall
 * back to the bounded fields when the whole envelope is not valid JSON.
 */
export function parseRequestTooLargeMessage(input: string): RequestTooLargeDetails | null {
  if (!input.includes(REQUEST_TOO_LARGE_CODE)) return null;
  const start = input.indexOf('{');
  const end = input.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try {
      const parsed = JSON.parse(input.slice(start, end + 1)) as {
        error?: { code?: unknown; message?: unknown; actualBytes?: unknown; limitBytes?: unknown };
      };
      const error = parsed.error;
      if (error?.code === REQUEST_TOO_LARGE_CODE) {
        const actualBytes = positiveInteger(error.actualBytes);
        const limitBytes = positiveInteger(error.limitBytes);
        return {
          message: jsonString(error.message) ?? fallbackMessage(actualBytes, limitBytes),
          ...(actualBytes !== undefined ? { actualBytes } : {}),
          ...(limitBytes !== undefined ? { limitBytes } : {}),
        };
      }
    } catch {
      /* Fall through to the bounded field scan below. */
    }
  }
  const message = /"message"\s*:\s*"((?:\\.|[^"\\])*)"/.exec(input)?.[1];
  const actualBytes = positiveInteger(Number(/"actualBytes"\s*:\s*(\d+)/.exec(input)?.[1]));
  const limitBytes = positiveInteger(Number(/"limitBytes"\s*:\s*(\d+)/.exec(input)?.[1]));
  return {
    message: message ? message.replace(/\\"/g, '"') : fallbackMessage(actualBytes, limitBytes),
    ...(actualBytes !== undefined ? { actualBytes } : {}),
    ...(limitBytes !== undefined ? { limitBytes } : {}),
  };
}

function fallbackMessage(actualBytes?: number, limitBytes?: number): string {
  const mib = (value: number): string => `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  if (actualBytes !== undefined && limitBytes !== undefined) {
    return `Request body is ${mib(actualBytes)} (${actualBytes.toLocaleString('en-US')} bytes), above the ${mib(limitBytes)} (${limitBytes.toLocaleString('en-US')} bytes) single-request limit, so it was stopped before upload. Start a new task or restart the buddy, and avoid reading whole files into context.`;
  }
  return 'The request is too large to send and was stopped before upload. Start a new task or restart the buddy, and avoid reading whole files into context.';
}

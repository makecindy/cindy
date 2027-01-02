import { providerErrorExplanation } from './streamInterruptError';

export interface UpstreamStatusError {
  status: string;
}

const UPSTREAM_STATUS_ERROR_RE = /\b(5\d{2})\s+status code\b/i;

export function isInputItemLimitError(message: string): boolean {
  const explanation = providerErrorExplanation(message) ?? message;
  return /\binvalid input:\s*maximum of [1-9]\d* items? allowed in input(?:\.(?=\s|$|["'])|(?=\s*(?:$|["'])))/i.test(explanation);
}

export function parseUpstreamStatusError(message: string): UpstreamStatusError | null {
  const match = UPSTREAM_STATUS_ERROR_RE.exec(message);
  if (!match) return null;
  return { status: match[1] };
}

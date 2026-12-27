export function isUpstreamHttpStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
}

export function responsesInputItemCount(body: unknown): number | undefined {
  if (body && typeof body === 'object' && 'input' in body && Array.isArray(body.input)) {
    return body.input.length;
  }
  return undefined;
}

// Follow the same error envelopes as maker-shared's isInputItemLimitRejection.
// Only unwrap complete messages, never search arbitrary fields or quoted fragments.
function upstreamErrorMessage(value: unknown, depth = 0): string | undefined {
  if (depth > 6 || value == null) return undefined;
  if (typeof value === 'string') {
    const text = value.trim();
    const json = /^(?:[A-Za-z][\w.]*\s*-\s*)?(\{[\s\S]*\})$/.exec(text)?.[1];
    if (!json) return text || undefined;
    return upstreamErrorMessage(JSON.parse(json), depth + 1) ?? text;
  }
  if (typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (record.error != null) {
    return typeof record.error === 'object' ? upstreamErrorMessage(record.error, depth + 1) : undefined;
  }
  return upstreamErrorMessage(record.message, depth + 1) ?? upstreamErrorMessage(record.detail, depth + 1);
}

export function classifyUpstreamHttpError(status: number, body: string): 'input-item-limit' | 'unknown' {
  if (status !== 400 || body.length > 16 * 1024) return 'unknown';
  try {
    const text = body.trim();
    const message = text.startsWith('{') ? upstreamErrorMessage(JSON.parse(text)) : text;
    if (typeof message !== 'string') return 'unknown';
    if (/^(?:InvalidParameter:\s*)?(?:The parameter \x60input\x60 specified in the request (?:are|is) not valid:\s*)?Invalid input: Maximum of [1-9]\d* items? allowed in input(?:\.(?:\s+Request id:\s*\S+)?)?$/i.test(message)
        || /^Maximum of [1-9]\d* items allowed in input\.?$/i.test(message)) {
      return 'input-item-limit';
    }
    const arrayError = /^Invalid 'input': array too long\. Expected an array with maximum length (\d+), but got an array with length (\d+) instead\.$/.exec(message);
    if (arrayError) {
      const maximum = Number(arrayError[1]);
      const actual = Number(arrayError[2]);
      if (Number.isSafeInteger(maximum) && Number.isSafeInteger(actual) && actual > maximum) return 'input-item-limit';
    }
  } catch {
    return 'unknown';
  }
  return 'unknown';
}

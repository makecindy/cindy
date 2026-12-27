export function isUpstreamHttpStatus(status: unknown): status is number {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599;
}

export function responsesInputItemCount(body: unknown): number | undefined {
  if (body && typeof body === 'object' && 'input' in body && Array.isArray(body.input)) {
    return body.input.length;
  }
  return undefined;
}

export function classifyUpstreamHttpError(status: number, body: string): 'input-item-limit' | 'unknown' {
  if (status !== 400 || body.length > 16 * 1024) return 'unknown';
  try {
    const payload: { error?: { message?: unknown }; code?: unknown; message?: unknown } | null = JSON.parse(body);
    const message = payload?.error?.message;
    const parameterMessage = payload?.error == null && payload?.code === 'InvalidParameter'
      ? payload.message : message;
    if (typeof parameterMessage === 'string' &&
        /^(?:InvalidParameter: )?The parameter `input` specified in the request (?:are|is) not valid: Invalid input: Maximum of [1-9]\d* items allowed in input\.(?: Request id: \S+)?$/i.test(parameterMessage)) {
      return 'input-item-limit';
    }
    if (typeof message !== 'string') return 'unknown';
    if (/^(?:Invalid input: )?Maximum of [1-9]\d* items allowed in input\.?$/i.test(message)) {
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

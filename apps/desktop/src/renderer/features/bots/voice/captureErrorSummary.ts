const MAX_CAUSE_DEPTH = 4;
const MAX_SUMMARY_LENGTH = 1024;

function boundedSingleLine(text: string): string {
  const truncated = text.length > MAX_SUMMARY_LENGTH ? text.slice(0, MAX_SUMMARY_LENGTH - 3) + '...' : text;
  return truncated.replace(/\r\n|[\r\n\u2028\u2029]/g, ' ');
}

function readField(source: object, key: string): string {
  const value = (source as Record<string, unknown>)[key];
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

function describeSingle(error: unknown): string {
  if (!(error instanceof Error) && !(typeof DOMException !== 'undefined' && error instanceof DOMException)) {
    return boundedSingleLine(String(error));
  }
  const source = error as object;
  const message = boundedSingleLine(readField(source, 'message'));
  const details: string[] = [];
  const name = boundedSingleLine(readField(source, 'name'));
  const isDomException = typeof DOMException !== 'undefined' && error instanceof DOMException;
  if (name && name !== 'Error' && name !== message && (isDomException || !message)) details.push(name);
  for (const key of ['code', 'errno']) {
    const raw = (source as Record<string, unknown>)[key];
    if (typeof raw === 'number' && raw === 0) continue;
    const detail = boundedSingleLine(readField(source, key));
    if (detail && detail !== message && !details.includes(detail)) details.push(detail);
  }
  if (!message && details.length === 0) return name || 'Error';
  const head = message || 'Error';
  return details.length > 0 ? `${head} (${details.join(', ')})` : head;
}

export function describeCaptureError(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth <= MAX_CAUSE_DEPTH && current !== null && typeof current === 'object'; depth += 1) {
    if (!(current instanceof Error) && !(typeof DOMException !== 'undefined' && current instanceof DOMException)) break;
    parts.push(describeSingle(current));
    current = (current as { cause?: unknown }).cause;
  }
  if (parts.length === 0) return describeSingle(error);
  return boundedSingleLine(parts.join(' <- '));
}

const SURROGATE_ESCAPE_PATTERN = /\\ud[89a-f][0-9a-f]{2}/;

function isLowerHexDigit(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x66);
}

function isSurrogateEscapeAt(raw: string, slashIndex: number): boolean {
  if (slashIndex + 5 >= raw.length) return false;
  if (raw.charCodeAt(slashIndex + 1) !== 0x75 || raw.charCodeAt(slashIndex + 2) !== 0x64) return false;
  const third = raw.charCodeAt(slashIndex + 3);
  if (third !== 0x38 && third !== 0x39 && (third < 0x61 || third > 0x66)) return false;
  return isLowerHexDigit(raw.charCodeAt(slashIndex + 4)) && isLowerHexDigit(raw.charCodeAt(slashIndex + 5));
}

export function stringifyWellFormedJson(payload: unknown): string {
  const raw = JSON.stringify(payload);
  if (raw === undefined) {
    throw new TypeError('Native JSON payload cannot be serialized to JSON');
  }
  if (!SURROGATE_ESCAPE_PATTERN.test(raw)) return raw;
  let result = '';
  let lastCopied = 0;
  let cursor = 0;
  while (cursor < raw.length) {
    const escapeIndex = raw.indexOf('\\u', cursor);
    if (escapeIndex === -1) break;
    if (!isSurrogateEscapeAt(raw, escapeIndex)) {
      cursor = escapeIndex + 2;
      continue;
    }
    let slashStart = escapeIndex;
    while (slashStart > lastCopied && raw.charCodeAt(slashStart - 1) === 0x5c) {
      slashStart -= 1;
    }
    if ((escapeIndex - slashStart) % 2 === 0) {
      result += `${raw.slice(lastCopied, escapeIndex)}\ufffd`;
      lastCopied = escapeIndex + 6;
    }
    cursor = escapeIndex + 6;
  }
  return lastCopied === 0 ? raw : `${result}${raw.slice(lastCopied)}`;
}

export function encodeNativeJsonLine(payload: unknown): string {
  return `${stringifyWellFormedJson(payload)}\n`;
}

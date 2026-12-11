const MODEL_STOP_TOKEN_LIST = ['<|endoftext|>', '<|eot_id|>', '<|im_end|>', '<|eos|>'];
const LONGEST_MODEL_STOP_TOKEN = Math.max(
  ...MODEL_STOP_TOKEN_LIST.map((token) => token.length),
);
const WEB_CITATION_OPEN = '\uE200cite\uE202';
const WEB_CITATION_CLOSE = '\uE201';

function unfinishedWebCitationOpen(text: string): number {
  let from = 0;
  for (;;) {
    const open = text.indexOf(WEB_CITATION_OPEN, from);
    if (open === -1) return -1;
    const close = text.indexOf(WEB_CITATION_CLOSE, open + WEB_CITATION_OPEN.length);
    if (close === -1) return open;
    from = close + WEB_CITATION_CLOSE.length;
  }
}

function partialWebCitationPrefixStart(text: string): number {
  const maxProbe = Math.min(text.length, WEB_CITATION_OPEN.length - 1);
  for (let length = maxProbe; length > 0; length -= 1) {
    if (text.endsWith(WEB_CITATION_OPEN.slice(0, length))) return text.length - length;
  }
  return text.length;
}

export function stableInternalWebCitationBoundary(text: string): number {
  const unfinished = unfinishedWebCitationOpen(text);
  return unfinished === -1 ? partialWebCitationPrefixStart(text) : unfinished;
}

export function stripInternalWebCitations(text: string): string {
  return stripStandaloneModelStopToken(stripInternalWebCitationMarkers(text));
}

function stripInternalWebCitationMarkers(text: string): string {
  if (!text.includes('\uE200')) return text;

  const stableEnd = stableInternalWebCitationBoundary(text);
  const stable = stableEnd === text.length ? text : text.slice(0, stableEnd);
  if (!stable.includes(WEB_CITATION_OPEN)) return stable;

  let output = '';
  let from = 0;
  for (;;) {
    const open = stable.indexOf(WEB_CITATION_OPEN, from);
    if (open === -1) return output + stable.slice(from);
    const close = stable.indexOf(WEB_CITATION_CLOSE, open + WEB_CITATION_OPEN.length);
    if (close === -1) return output + stable.slice(from, open);
    output += stable.slice(from, open);
    from = close + WEB_CITATION_CLOSE.length;
  }
}

function matchStopTokenAt(text: string, index: number): string | null {
  for (const token of MODEL_STOP_TOKEN_LIST) {
    if (text.startsWith(token, index)) return token;
  }
  return null;
}

function isIncompleteStopTokenPrefix(text: string): boolean {
  return text.length > 0
    && text.length <= LONGEST_MODEL_STOP_TOKEN
    && MODEL_STOP_TOKEN_LIST.some((token) => token.startsWith(text));
}

function consumeLeadingStopControl(text: string): { remainder: string; consumedToken: boolean } {
  let index = 0;
  let consumedToken = false;
  while (index < text.length) {
    if ((text[index] ?? '').trim() === '') {
      index += 1;
      continue;
    }
    const token = matchStopTokenAt(text, index);
    if (!token) break;
    consumedToken = true;
    index += token.length;
  }
  return { remainder: text.slice(index), consumedToken };
}

export function stripStandaloneModelStopToken(text: string): string {
  const { remainder, consumedToken } = consumeLeadingStopControl(text);
  return consumedToken && remainder.length === 0 ? '' : text;
}

export function isPossibleStandaloneStopPrefix(text: string): boolean {
  const { remainder } = consumeLeadingStopControl(text);
  return remainder.length === 0 || isIncompleteStopTokenPrefix(remainder);
}

export function stableStandaloneModelStopTokenBoundary(text: string): number {
  return isPossibleStandaloneStopPrefix(text) ? 0 : text.length;
}

export interface StandaloneStopTokenHold {
  pending: string;
  emitted: boolean;
}

export function holdStandaloneStopTokenDelta(
  buffer: StandaloneStopTokenHold,
  delta: string,
): string | null {
  const combined = buffer.pending + delta;
  if (!buffer.emitted) {
    const { remainder } = consumeLeadingStopControl(combined);
    if (remainder.length === 0 || isIncompleteStopTokenPrefix(remainder)) {
      buffer.pending = combined;
      return null;
    }
  }
  const citationEnd = stableInternalWebCitationBoundary(combined);
  buffer.pending = combined.slice(citationEnd);
  const stable = combined.slice(0, citationEnd);
  const visible = buffer.emitted
    ? stripInternalWebCitationMarkers(stable)
    : stripInternalWebCitations(stable);
  if (visible.length > 0) buffer.emitted = true;
  return visible.length > 0 ? visible : null;
}

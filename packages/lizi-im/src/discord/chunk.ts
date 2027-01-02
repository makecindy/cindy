export const MAX_MESSAGE_LEN = 2000;
export const SPLIT_THRESHOLD = 1900;

export function chunkDiscordText(text: string, limit = MAX_MESSAGE_LEN): string[] {
  if (limit <= 0) {
    throw new Error('discord chunk limit must be positive');
  }
  if (text.length <= limit) {
    return [text];
  }

  const chunks: string[] = [];
  const tokens = splitPreservingNewlines(text);
  let current = '';
  let inFence = false;
  let fenceLang = '';
  let fenceIndent = '';
  let renderedFenceIndent = '';

  const reopenFence = () => `${renderedFenceIndent}\`\`\`${fenceLang}\n`;
  const closeFence = () =>
    `${current.endsWith('\n') ? '' : '\n'}${renderedFenceIndent}\`\`\``;

  const flush = () => {
    if (current.length === 0) return;
    const rendered = inFence ? `${current}${closeFence()}` : current;
    chunks.push(rendered);
    if (inFence) {
      renderedFenceIndent = normalizeFenceIndent(fenceIndent);
      current = reopenFence();
    } else {
      current = '';
    }
  };

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    let token = tokens[tokenIndex];

    while (token.length > 0) {
      const nextState = stateAfterToken(token, inFence, fenceLang, fenceIndent);
      const text =
        inFence && !nextState.inFence
          ? normalizeClosingFence(token, renderedFenceIndent)
          : token;
      const nextRenderedIndent = nextState.inFence
        ? inFence
          ? renderedFenceIndent
          : nextState.fenceIndent
        : '';
      const closeReserve = nextState.inFence
        ? closeFenceLengthAfter(current, text, nextRenderedIndent)
        : 0;

      if (current.length + text.length + closeReserve <= limit) {
        current += text;
        inFence = nextState.inFence;
        fenceLang = nextState.fenceLang;
        fenceIndent = nextState.fenceIndent;
        renderedFenceIndent = nextRenderedIndent;
        token = '';
        continue;
      }

      if (current.length > (inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }

      const reserve = inFence ? 4 + renderedFenceIndent.length : 0;
      let take = Math.max(0, limit - current.length - reserve);
      const whitespace = /\s+\S*$/u.exec(text.slice(0, take));
      if (whitespace && whitespace.index > 0) {
        take = whitespace.index + whitespace[0].length - whitespace[0].trimStart().length;
      }
      if (
        take < text.length &&
        /[\uD800-\uDBFF]/.test(text[take - 1] ?? '') &&
        /[\uDC00-\uDFFF]/.test(text[take] ?? '')
      )
        take--;
      if (take === 0) throw new RangeError('chunk limit cannot fit a code point with its fence');
      current += text.slice(0, take);
      token = text.slice(take);
      flush();
    }
  }

  flush();

  return chunks;
}

export function chunkDiscordFinalText(text: string): string[] {
  if (!text.trim()) return [];
  return chunkDiscordText(text).filter((chunk) => chunk.trim().length > 0);
}

function splitPreservingNewlines(text: string): string[] {
  const matches = text.match(/[^\n]*\n|[^\n]+/g);
  return matches ?? [''];
}

interface FenceState {
  inFence: boolean;
  fenceLang: string;
  fenceIndent: string;
}

function stateAfterToken(
  token: string,
  inFence: boolean,
  fenceLang: string,
  fenceIndent: string,
): FenceState {
  if (inFence) {
    return isClosingFence(token, fenceIndent)
      ? { inFence: false, fenceLang: '', fenceIndent: '' }
      : { inFence, fenceLang, fenceIndent };
  }
  const fence = token.match(/^([ \t]*)```([^`\r\n]*)\r?\n?$/);
  return fence
    ? { inFence: true, fenceLang: fence[2] ?? '', fenceIndent: fence[1] ?? '' }
    : { inFence, fenceLang, fenceIndent };
}

function indentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) {
    width += ch === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

function isClosingFence(token: string, openingIndent: string): boolean {
  if (openingIndent.length === 0 && /^```[^`\n]*\n?$/.test(token)) {
    return true;
  }
  const closing = token.match(/^([ \t]*)```[ \t]*\r?\n?$/);
  if (!closing) return false;
  const openWidth = indentWidth(openingIndent);
  const closeWidth = indentWidth(closing[1] ?? '');
  return openWidth <= 3 ? closeWidth <= 3 : closeWidth <= openWidth + 3;
}

function normalizeFenceIndent(indent: string): string {
  return /^ {0,3}$/.test(indent) ? indent : '';
}

function normalizeClosingFence(token: string, renderedIndent: string): string {
  const indent = /^([ \t]*)/.exec(token)?.[1] ?? '';
  if (indent.length <= renderedIndent.length) return token;
  return `${renderedIndent}${token.slice(indent.length)}`;
}

function closeFenceLengthAfter(current: string, token: string, fenceIndent: string): number {
  return `${current}${token}`.endsWith('\n') ? 3 + fenceIndent.length : 4 + fenceIndent.length;
}

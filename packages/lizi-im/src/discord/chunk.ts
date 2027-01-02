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
  let fenceMaxCloseWidth = 3;
  let renderedFenceIndent = '';
  const listIndents: number[] = [];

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
    const originalToken = tokens[tokenIndex]!;
    let token = originalToken;

    while (token.length > 0) {
      const nextState = stateAfterToken(
        token,
        inFence,
        fenceLang,
        fenceIndent,
        fenceMaxCloseWidth,
        listIndents,
      );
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
        fenceMaxCloseWidth = nextState.fenceMaxCloseWidth;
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

    if (!inFence) {
      updateListIndents(listIndents, originalToken);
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
  fenceMaxCloseWidth: number;
}

function stateAfterToken(
  token: string,
  inFence: boolean,
  fenceLang: string,
  fenceIndent: string,
  fenceMaxCloseWidth: number,
  listIndents: readonly number[],
): FenceState {
  if (inFence) {
    return isClosingFence(token, fenceIndent, fenceMaxCloseWidth)
      ? { inFence: false, fenceLang: '', fenceIndent: '', fenceMaxCloseWidth: 3 }
      : { inFence, fenceLang, fenceIndent, fenceMaxCloseWidth };
  }
  const fence = token.match(/^([ \t]*)```([^`\r\n]*)\r?\n?$/);
  if (!fence) {
    return { inFence, fenceLang, fenceIndent, fenceMaxCloseWidth };
  }
  const openIndent = fence[1] ?? '';
  const openWidth = indentWidth(openIndent);
  const containerWidth = activeListContentWidth(listIndents, openWidth);
  const maxCloseWidth = openWidth <= containerWidth + 3 ? containerWidth + 3 : openWidth;
  return {
    inFence: true,
    fenceLang: fence[2] ?? '',
    fenceIndent: openIndent,
    fenceMaxCloseWidth: maxCloseWidth,
  };
}

function indentWidth(indent: string): number {
  let width = 0;
  for (const ch of indent) {
    width += ch === '\t' ? 4 - (width % 4) : 1;
  }
  return width;
}

function updateListIndents(listIndents: number[], token: string): void {
  if (/^[ \t]*\r?\n?$/.test(token)) return;
  const listMatch = token.match(/^([ \t]*)((?:[-+*]|\d{1,9}[.)])([ \t]+|$))(.*)/);
  if (listMatch) {
    const markerStart = indentWidth(listMatch[1] ?? '');
    while (listIndents.length > 0 && listIndents[listIndents.length - 1]! > markerStart) {
      listIndents.pop();
    }
    const baseWidth = listIndents.length > 0 ? listIndents[listIndents.length - 1]! : 0;
    if (markerStart <= baseWidth + 3) {
      const markerPrefix = listMatch[1] ?? '';
      const markerToken = listMatch[2] ?? '';
      const markerEnd = indentWidth(`${markerPrefix}${markerToken.trimEnd()}`);
      const fullWidth = indentWidth(`${markerPrefix}${markerToken}`);
      const paddingWidth = fullWidth - markerEnd;
      const rest = (listMatch[4] ?? '').replace(/\r?\n?$/, '');
      const contentWidth =
        rest.length === 0 || paddingWidth === 0 || paddingWidth > 4
          ? markerEnd + 1
          : fullWidth;
      listIndents.push(contentWidth);
      return;
    }
  }
  const leading = indentWidth(/^([ \t]*)/.exec(token)?.[1] ?? '');
  while (listIndents.length > 0 && listIndents[listIndents.length - 1]! > leading) {
    listIndents.pop();
  }
}

function activeListContentWidth(listIndents: readonly number[], openWidth: number): number {
  for (let i = listIndents.length - 1; i >= 0; i -= 1) {
    if (listIndents[i]! <= openWidth) return listIndents[i]!;
  }
  return 0;
}

function isClosingFence(token: string, openingIndent: string, maxCloseWidth: number): boolean {
  if (openingIndent.length === 0 && /^```[^`\n]*\n?$/.test(token)) {
    return true;
  }
  const closing = token.match(/^([ \t]*)```[ \t]*\r?\n?$/);
  if (!closing) return false;
  return indentWidth(closing[1] ?? '') <= maxCloseWidth;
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

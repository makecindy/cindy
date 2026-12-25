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

  const reopenFence = () => `${fenceIndent}\`\`\`${fenceLang}\n`;
  const closeFence = () =>
    `${current.endsWith('\n') ? '' : '\n'}${fenceIndent}\`\`\``;

  const flush = () => {
    if (current.length === 0) return;
    const rendered = inFence ? `${current}${closeFence()}` : current;
    chunks.push(rendered);
    current = inFence ? reopenFence() : '';
  };

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    let token = tokens[tokenIndex];

    while (token.length > 0) {
      const nextState = stateAfterToken(token, inFence, fenceLang, fenceIndent);
      const closeReserve = nextState.inFence
        ? closeFenceLengthAfter(current, token, nextState.fenceIndent)
        : 0;

      if (current.length + token.length + closeReserve <= limit) {
        current += token;
        inFence = nextState.inFence;
        fenceLang = nextState.fenceLang;
        fenceIndent = nextState.fenceIndent;
        token = '';
        continue;
      }

      if (current.length > (inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }

      const reserve = inFence ? 4 + fenceIndent.length : 0;
      let take = Math.max(0, limit - current.length - reserve);
      const whitespace = /\s+\S*$/u.exec(token.slice(0, take));
      if (whitespace && whitespace.index > 0) {
        take = whitespace.index + whitespace[0].length - whitespace[0].trimStart().length;
      }
      if (
        take < token.length &&
        /[\uD800-\uDBFF]/.test(token[take - 1] ?? '') &&
        /[\uDC00-\uDFFF]/.test(token[take] ?? '')
      )
        take--;
      if (take === 0) throw new RangeError('chunk limit cannot fit a code point with its fence');
      current += token.slice(0, take);
      token = token.slice(take);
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
    return /^[ \t]*```[^`\r\n]*\r?\n?$/.test(token)
      ? { inFence: false, fenceLang: '', fenceIndent: '' }
      : { inFence, fenceLang, fenceIndent };
  }
  const fence = token.match(/^([ \t]*)```([^`\r\n]*)\r?\n?$/);
  return fence
    ? { inFence: true, fenceLang: fence[2] ?? '', fenceIndent: fence[1] ?? '' }
    : { inFence, fenceLang, fenceIndent };
}

function closeFenceLengthAfter(current: string, token: string, fenceIndent: string): number {
  return `${current}${token}`.endsWith('\n') ? 3 + fenceIndent.length : 4 + fenceIndent.length;
}

import {
  buildMarkdownFenceMap,
  INITIAL_FENCE_STATE,
  normalizeClosingFence,
  normalizeFenceIndent,
  stateAfterFenceToken,
  type FenceState,
} from '../markdownFenceMap.js';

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
  const fenceMap = buildMarkdownFenceMap(text, tokens);
  let current = '';
  let fenceState: FenceState = INITIAL_FENCE_STATE;
  let renderedFenceIndent = '';
  let reopenedInCurrentChunk = false;

  const reopenFence = () => `${renderedFenceIndent}\`\`\`${fenceState.fenceLang}\n`;
  const closeFence = () =>
    `${current.endsWith('\n') ? '' : '\n'}${renderedFenceIndent}\`\`\``;

  const flush = () => {
    if (current.length === 0) return;
    const rendered = fenceState.inFence ? `${current}${closeFence()}` : current;
    chunks.push(rendered);
    if (fenceState.inFence) {
      renderedFenceIndent = normalizeFenceIndent(fenceState.fenceIndent);
      current = reopenFence();
      reopenedInCurrentChunk = true;
    } else {
      current = '';
      reopenedInCurrentChunk = false;
    }
  };

  for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
    const originalToken = tokens[tokenIndex]!;
    let token = originalToken;

    while (token.length > 0) {
      const startLineIndex = token.length === originalToken.length ? tokenIndex : -1;
      const nextState = stateAfterFenceToken(
        token,
        startLineIndex,
        tokenIndex,
        fenceState,
        fenceMap,
      );
      const renderedToken = nextState.closedExplicitly
        ? normalizeClosingFence(token, renderedFenceIndent)
        : nextState.closedImplicitly && reopenedInCurrentChunk
          ? `${token}${token.endsWith('\n') ? '' : '\n'}${renderedFenceIndent}\`\`\`\n`
          : token;
      const nextRenderedIndent = nextState.inFence
        ? fenceState.inFence
          ? renderedFenceIndent
          : nextState.fenceIndent
        : '';
      const closeReserve = nextState.inFence
        ? closeFenceLengthAfter(current, renderedToken, nextRenderedIndent)
        : 0;

      if (current.length + renderedToken.length + closeReserve <= limit) {
        current += renderedToken;
        fenceState = nextState;
        renderedFenceIndent = nextRenderedIndent;
        if (!nextState.inFence) {
          reopenedInCurrentChunk = false;
        }
        token = '';
        continue;
      }

      if (current.length > (fenceState.inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }

      const reserve = fenceState.inFence
        ? (nextState.closedImplicitly && reopenedInCurrentChunk ? 5 : 4) +
          renderedFenceIndent.length
        : 0;
      let take = Math.max(0, limit - current.length - reserve);
      if (nextState.closedImplicitly && reopenedInCurrentChunk && take >= token.length) {
        take = Math.max(0, token.length - 1);
      }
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

function closeFenceLengthAfter(current: string, token: string, fenceIndent: string): number {
  return `${current}${token}`.endsWith('\n') ? 3 + fenceIndent.length : 4 + fenceIndent.length;
}

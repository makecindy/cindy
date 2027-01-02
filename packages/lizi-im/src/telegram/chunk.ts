import {
  buildMarkdownFenceMap,
  INITIAL_FENCE_STATE,
  normalizeClosingFence,
  normalizeFenceIndent,
  stateAfterFenceToken,
  type FenceState,
  type MarkdownFenceMap,
} from '../markdownFenceMap.js';
import { isGfmTableBodyLine, isGfmTableStart, markdownToTelegramHtml } from './markdown.js';

export const TELEGRAM_MESSAGE_LIMIT = 4096;
const SOURCE_CHUNK_LIMIT = 3000;

export function chunkTelegramPlainText(text: string): string[] {
  const chunks: string[] = [];
  for (let start = 0; start < text.length; ) {
    const end = safeSliceEnd(text, Math.min(start + TELEGRAM_MESSAGE_LIMIT, text.length));
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function chunkTelegramSource(text: string): string[] {
  return chunkText(text, SOURCE_CHUNK_LIMIT);
}

function renderTokenForState(
  token: string,
  next: FenceState,
  renderedFenceIndent: string,
  reopenedInCurrentChunk: boolean,
): string {
  if (next.closedExplicitly) {
    return normalizeClosingFence(token, renderedFenceIndent);
  }
  if (next.closedImplicitly && reopenedInCurrentChunk) {
    return `${token}${token.endsWith('\n') ? '' : '\n'}${renderedFenceIndent}\`\`\`\n`;
  }
  return token;
}

function chunkText(text: string, limit: number): string[] {
  if (chunkFits(text, false, limit)) return [text];
  const chunks: string[] = [];
  const tokens = text.match(/[^\n]*\n|[^\n]+/g) ?? [''];
  const fenceMap = buildMarkdownFenceMap(text, tokens);
  let current = '';
  let fenceState: FenceState = INITIAL_FENCE_STATE;
  let renderedFenceIndent = '';
  let reopenedInCurrentChunk = false;
  const reopenFence = (): string => `${renderedFenceIndent}\`\`\`${fenceState.fenceLang}\n`;
  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(
      fenceState.inFence ? `${current}${closeFenceFor(current, renderedFenceIndent)}` : current,
    );
    if (fenceState.inFence) {
      renderedFenceIndent = normalizeFenceIndent(fenceState.fenceIndent);
      current = reopenFence();
      reopenedInCurrentChunk = true;
    } else {
      current = '';
      reopenedInCurrentChunk = false;
    }
  };

  const appendToken = (original: string, originalLineIndex: number): void => {
    let token = original;
    while (token.length > 0) {
      const startLineIndex = token.length === original.length ? originalLineIndex : -1;
      const next = stateAfterFenceToken(
        token,
        startLineIndex,
        originalLineIndex,
        fenceState,
        fenceMap,
      );
      const renderedToken = renderTokenForState(
        token,
        next,
        renderedFenceIndent,
        reopenedInCurrentChunk,
      );
      const nextRenderedIndent = next.inFence
        ? fenceState.inFence
          ? renderedFenceIndent
          : next.fenceIndent
        : '';
      if (chunkFits(`${current}${renderedToken}`, next.inFence, limit, nextRenderedIndent)) {
        current += renderedToken;
        fenceState = next;
        renderedFenceIndent = nextRenderedIndent;
        if (!next.inFence) {
          reopenedInCurrentChunk = false;
        }
        token = '';
        continue;
      }
      if (current.length > (fenceState.inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }
      const take = largestFittingPrefix(
        current,
        token,
        startLineIndex,
        originalLineIndex,
        fenceState,
        fenceMap,
        renderedFenceIndent,
        reopenedInCurrentChunk,
        limit,
      );
      const partial = token.slice(0, take);
      const partialStartLineIndex = take === token.length ? startLineIndex : -1;
      const partialEndLineIndex = take === token.length ? originalLineIndex : -1;
      const partialState = stateAfterFenceToken(
        partial,
        partialStartLineIndex,
        partialEndLineIndex,
        fenceState,
        fenceMap,
      );
      const partialText = renderTokenForState(
        partial,
        partialState,
        renderedFenceIndent,
        reopenedInCurrentChunk,
      );
      const partialIndent = partialState.inFence
        ? fenceState.inFence
          ? renderedFenceIndent
          : partialState.fenceIndent
        : '';
      current += partialText;
      fenceState = partialState;
      renderedFenceIndent = partialIndent;
      if (!partialState.inFence) {
        reopenedInCurrentChunk = false;
      }
      token = token.slice(take);
      flush();
    }
  };

  for (let i = 0; i < tokens.length; ) {
    if (!fenceState.inFence && isGfmTableStart(tokens, i)) {
      let end = i + 2;
      while (end < tokens.length && isGfmTableBodyLine(tokens[end]!)) {
        end += 1;
      }
      const tableTokens = tokens.slice(i, end);
      const tableText = tableTokens.join('');
      if (chunkFits(`${current}${tableText}`, false, limit)) {
        current += tableText;
        i = end;
        continue;
      }
      if (current.length > 0 && chunkFits(tableText, false, limit)) {
        flush();
        current = tableText;
        i = end;
        continue;
      }
      const tablePrefix = `${tableTokens[0]!}${tableTokens[1]!}`;
      if (chunkFits(tablePrefix, false, limit)) {
        if (current.length > 0) flush();
        current = tablePrefix;
        for (let r = 2; r < tableTokens.length; r += 1) {
          const row = tableTokens[r]!;
          if (chunkFits(`${current}${row}`, false, limit)) {
            current += row;
            continue;
          }
          if (current.length > tablePrefix.length) {
            flush();
            current = tablePrefix;
            if (chunkFits(`${current}${row}`, false, limit)) {
              current += row;
              continue;
            }
          }
          appendToken(row, i + r);
        }
        i = end;
        continue;
      }
      for (let r = 0; r < tableTokens.length; r += 1) appendToken(tableTokens[r]!, i + r);
      i = end;
      continue;
    }

    appendToken(tokens[i]!, i);
    i += 1;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function chunkFits(
  text: string,
  inFence: boolean,
  sourceLimit: number,
  fenceIndent = '',
): boolean {
  const completed = inFence ? `${text}${closeFenceFor(text, fenceIndent)}` : text;
  return (
    completed.length <= sourceLimit &&
    markdownToTelegramHtml(completed).html.length <= TELEGRAM_MESSAGE_LIMIT
  );
}

function closeFenceFor(text: string, fenceIndent: string): string {
  return `${text.endsWith('\n') ? '' : '\n'}${fenceIndent}\`\`\``;
}

function largestFittingPrefix(
  current: string,
  token: string,
  startLineIndex: number,
  originalLineIndex: number,
  fenceState: FenceState,
  fenceMap: MarkdownFenceMap,
  renderedFenceIndent: string,
  reopenedInCurrentChunk: boolean,
  sourceLimit: number,
): number {
  let low = 1;
  let high = token.length;
  let best = 0;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const end = safeSliceEnd(token, midpoint);
    const partial = token.slice(0, end);
    const next = stateAfterFenceToken(
      partial,
      end === token.length ? startLineIndex : -1,
      end === token.length ? originalLineIndex : -1,
      fenceState,
      fenceMap,
    );
    const text = renderTokenForState(partial, next, renderedFenceIndent, reopenedInCurrentChunk);
    const nextRenderedIndent = next.inFence
      ? fenceState.inFence
        ? renderedFenceIndent
        : next.fenceIndent
      : '';
    if (
      end > 0 &&
      chunkFits(`${current}${text}`, next.inFence, sourceLimit, nextRenderedIndent)
    ) {
      best = end;
      low = midpoint + 1;
    } else {
      high = midpoint - 1;
    }
  }
  if (best > 0) return best;
  const firstCodePointEnd =
    token.length > 1 &&
    isHighSurrogate(token.charCodeAt(0)) &&
    isLowSurrogate(token.charCodeAt(1))
      ? 2
      : 1;
  const first = token.slice(0, firstCodePointEnd);
  const next = stateAfterFenceToken(
    first,
    firstCodePointEnd === token.length ? startLineIndex : -1,
    firstCodePointEnd === token.length ? originalLineIndex : -1,
    fenceState,
    fenceMap,
  );
  const text = renderTokenForState(first, next, renderedFenceIndent, reopenedInCurrentChunk);
  const nextRenderedIndent = next.inFence
    ? fenceState.inFence
      ? renderedFenceIndent
      : next.fenceIndent
    : '';
  if (!chunkFits(`${current}${text}`, next.inFence, sourceLimit, nextRenderedIndent)) {
    throw new Error('Telegram source code point exceeds the rendered message limit');
  }
  return firstCodePointEnd;
}

function safeSliceEnd(token: string, end: number): number {
  if (
    end < token.length &&
    isHighSurrogate(token.charCodeAt(end - 1)) &&
    isLowSurrogate(token.charCodeAt(end))
  ) {
    return end - 1;
  }
  return end;
}

function isHighSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xd800 && codeUnit <= 0xdbff;
}

function isLowSurrogate(codeUnit: number): boolean {
  return codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
}

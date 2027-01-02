import { buildMarkdownFenceMap, type MarkdownFenceMap } from '../markdownFenceMap.js';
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

function chunkText(text: string, limit: number): string[] {
  if (chunkFits(text, false, limit)) return [text];
  const chunks: string[] = [];
  const tokens = text.match(/[^\n]*\n|[^\n]+/g) ?? [''];
  const fenceMap = buildMarkdownFenceMap(text, tokens);
  let current = '';
  let inFence = false;
  let fenceLang = '';
  let fenceIndent = '';
  let fenceCloseLineIndex: number | null = null;
  let renderedFenceIndent = '';
  const reopenFence = (): string => `${renderedFenceIndent}\`\`\`${fenceLang}\n`;
  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(inFence ? `${current}${closeFenceFor(current, renderedFenceIndent)}` : current);
    if (inFence) {
      renderedFenceIndent = normalizeFenceIndent(fenceIndent);
      current = reopenFence();
    } else {
      current = '';
    }
  };

  const appendToken = (original: string, originalLineIndex: number): void => {
    let token = original;
    while (token.length > 0) {
      const lineIndex = token.length === original.length ? originalLineIndex : -1;
      const next = stateAfterToken(
        token,
        lineIndex,
        inFence,
        fenceLang,
        fenceIndent,
        fenceCloseLineIndex,
        fenceMap,
      );
      const text =
        inFence && !next.inFence ? normalizeClosingFence(token, renderedFenceIndent) : token;
      const nextRenderedIndent = next.inFence
        ? inFence
          ? renderedFenceIndent
          : next.fenceIndent
        : '';
      if (chunkFits(`${current}${text}`, next.inFence, limit, nextRenderedIndent)) {
        current += text;
        inFence = next.inFence;
        fenceLang = next.fenceLang;
        fenceIndent = next.fenceIndent;
        fenceCloseLineIndex = next.fenceCloseLineIndex;
        renderedFenceIndent = nextRenderedIndent;
        token = '';
        continue;
      }
      if (current.length > (inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }
      const take = largestFittingPrefix(
        current,
        token,
        lineIndex,
        inFence,
        fenceLang,
        fenceIndent,
        fenceCloseLineIndex,
        fenceMap,
        renderedFenceIndent,
        limit,
      );
      const partial = token.slice(0, take);
      const partialLineIndex = take === token.length ? lineIndex : -1;
      const partialState = stateAfterToken(
        partial,
        partialLineIndex,
        inFence,
        fenceLang,
        fenceIndent,
        fenceCloseLineIndex,
        fenceMap,
      );
      const partialText =
        inFence && !partialState.inFence
          ? normalizeClosingFence(partial, renderedFenceIndent)
          : partial;
      const partialIndent = partialState.inFence
        ? inFence
          ? renderedFenceIndent
          : partialState.fenceIndent
        : '';
      current += partialText;
      inFence = partialState.inFence;
      fenceLang = partialState.fenceLang;
      fenceIndent = partialState.fenceIndent;
      fenceCloseLineIndex = partialState.fenceCloseLineIndex;
      renderedFenceIndent = partialIndent;
      token = token.slice(take);
      flush();
    }
  };

  for (let i = 0; i < tokens.length; ) {
    if (!inFence && isGfmTableStart(tokens, i)) {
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
  lineIndex: number,
  inFence: boolean,
  fenceLang: string,
  fenceIndent: string,
  fenceCloseLineIndex: number | null,
  fenceMap: MarkdownFenceMap,
  renderedFenceIndent: string,
  sourceLimit: number,
): number {
  let low = 1;
  let high = token.length;
  let best = 0;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const end = safeSliceEnd(token, midpoint);
    const partial = token.slice(0, end);
    const next = stateAfterToken(
      partial,
      end === token.length ? lineIndex : -1,
      inFence,
      fenceLang,
      fenceIndent,
      fenceCloseLineIndex,
      fenceMap,
    );
    const text =
      inFence && !next.inFence
        ? normalizeClosingFence(partial, renderedFenceIndent)
        : partial;
    const nextRenderedIndent = next.inFence
      ? inFence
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
  const next = stateAfterToken(
    first,
    firstCodePointEnd === token.length ? lineIndex : -1,
    inFence,
    fenceLang,
    fenceIndent,
    fenceCloseLineIndex,
    fenceMap,
  );
  const text =
    inFence && !next.inFence ? normalizeClosingFence(first, renderedFenceIndent) : first;
  const nextRenderedIndent = next.inFence
    ? inFence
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

interface FenceState {
  inFence: boolean;
  fenceLang: string;
  fenceIndent: string;
  fenceCloseLineIndex: number | null;
}

function stateAfterToken(
  token: string,
  lineIndex: number,
  inFence: boolean,
  fenceLang: string,
  fenceIndent: string,
  fenceCloseLineIndex: number | null,
  fenceMap: MarkdownFenceMap,
): FenceState {
  if (inFence) {
    const closes =
      lineIndex >= 0 &&
      ((fenceIndent.length === 0 && /^```[^`\n]*\n?$/.test(token)) ||
        (fenceCloseLineIndex !== null && lineIndex === fenceCloseLineIndex));
    return closes
      ? { inFence: false, fenceLang: '', fenceIndent: '', fenceCloseLineIndex: null }
      : { inFence, fenceLang, fenceIndent, fenceCloseLineIndex };
  }
  if (lineIndex >= 0) {
    const parsed = fenceMap.openByLine.get(lineIndex);
    if (parsed) {
      return {
        inFence: true,
        fenceLang: parsed.lang,
        fenceIndent: parsed.indent,
        fenceCloseLineIndex: parsed.closeLineIndex,
      };
    }
    const bare = token.match(/^```([^`\r\n]*)\r?\n?$/);
    if (bare) {
      return {
        inFence: true,
        fenceLang: bare[1] ?? '',
        fenceIndent: '',
        fenceCloseLineIndex: null,
      };
    }
  }
  return { inFence, fenceLang, fenceIndent, fenceCloseLineIndex };
}

function normalizeFenceIndent(indent: string): string {
  return /^ {0,3}$/.test(indent) ? indent : '';
}

function normalizeClosingFence(token: string, renderedIndent: string): string {
  const indent = /^([ \t]*)/.exec(token)?.[1] ?? '';
  if (indent.length <= renderedIndent.length) return token;
  return `${renderedIndent}${token.slice(indent.length)}`;
}

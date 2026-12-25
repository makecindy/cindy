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
  let current = '';
  let inFence = false;
  let fenceLang = '';
  let fenceIndent = '';
  const reopenFence = (): string => `${fenceIndent}\`\`\`${fenceLang}\n`;
  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(inFence ? `${current}${closeFenceFor(current, fenceIndent)}` : current);
    current = inFence ? reopenFence() : '';
  };

  const appendToken = (original: string): void => {
    let token = original;
    while (token.length > 0) {
      const next = stateAfterToken(token, inFence, fenceLang, fenceIndent);
      if (chunkFits(`${current}${token}`, next.inFence, limit, next.fenceIndent)) {
        current += token;
        inFence = next.inFence;
        fenceLang = next.fenceLang;
        fenceIndent = next.fenceIndent;
        token = '';
        continue;
      }
      if (current.length > (inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }
      const take = largestFittingPrefix(current, token, inFence, fenceLang, fenceIndent, limit);
      const partial = token.slice(0, take);
      const partialState = stateAfterToken(partial, inFence, fenceLang, fenceIndent);
      current += partial;
      inFence = partialState.inFence;
      fenceLang = partialState.fenceLang;
      fenceIndent = partialState.fenceIndent;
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
          appendToken(row);
        }
        i = end;
        continue;
      }
      for (const tok of tableTokens) appendToken(tok);
      i = end;
      continue;
    }

    appendToken(tokens[i]!);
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
  inFence: boolean,
  fenceLang: string,
  fenceIndent: string,
  sourceLimit: number,
): number {
  let low = 1;
  let high = token.length;
  let best = 0;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const end = safeSliceEnd(token, midpoint);
    const partial = token.slice(0, end);
    const next = stateAfterToken(partial, inFence, fenceLang, fenceIndent);
    if (end > 0 && chunkFits(`${current}${partial}`, next.inFence, sourceLimit, next.fenceIndent)) {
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
  const next = stateAfterToken(first, inFence, fenceLang, fenceIndent);
  if (!chunkFits(`${current}${first}`, next.inFence, sourceLimit, next.fenceIndent)) {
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
  return fence === null
    ? { inFence, fenceLang, fenceIndent }
    : { inFence: true, fenceLang: fence[2] ?? '', fenceIndent: fence[1] ?? '' };
}

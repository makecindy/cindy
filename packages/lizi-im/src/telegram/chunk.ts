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
  let fenceMaxCloseWidth = 3;
  let renderedFenceIndent = '';
  const listIndents: number[] = [];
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

  const appendToken = (original: string): void => {
    let token = original;
    while (token.length > 0) {
      const next = stateAfterToken(
        token,
        inFence,
        fenceLang,
        fenceIndent,
        fenceMaxCloseWidth,
        listIndents,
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
        fenceMaxCloseWidth = next.fenceMaxCloseWidth;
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
        inFence,
        fenceLang,
        fenceIndent,
        fenceMaxCloseWidth,
        listIndents,
        renderedFenceIndent,
        limit,
      );
      const partial = token.slice(0, take);
      const partialState = stateAfterToken(
        partial,
        inFence,
        fenceLang,
        fenceIndent,
        fenceMaxCloseWidth,
        listIndents,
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
      fenceMaxCloseWidth = partialState.fenceMaxCloseWidth;
      renderedFenceIndent = partialIndent;
      token = token.slice(take);
      flush();
    }
    if (!inFence) {
      updateListIndents(listIndents, original);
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
  fenceMaxCloseWidth: number,
  listIndents: readonly number[],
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
      inFence,
      fenceLang,
      fenceIndent,
      fenceMaxCloseWidth,
      listIndents,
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
    inFence,
    fenceLang,
    fenceIndent,
    fenceMaxCloseWidth,
    listIndents,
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
  if (fence === null) {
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

/**
 * telegram/chunk.ts — 出站长文本分段。
 * ---------------------------------------------------------------------------
 * Telegram 单条消息上限 4096 字符(按 UTF-16 计, 且是 parse 后的可见文本)。
 * 分段发生在 markdown 源文本上(渲染前), 预算收紧到 3000: HTML 转义与标签
 * 会放大字节数, 预留 ~35% 余量避免渲染后越界; code fence 跨段自动闭合/重开;
 * GFM 表格尽量整张留在同一段, 超出单段容量时按行边界切分并在续段自动补回表头+分隔线。
 */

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
  const reopenFence = (): string => `\`\`\`${fenceLang}\n`;
  const flush = (): void => {
    if (current.length === 0) return;
    chunks.push(inFence ? `${current}${closeFenceFor(current)}` : current);
    current = inFence ? reopenFence() : '';
  };

  const appendToken = (original: string): void => {
    let token = original;
    while (token.length > 0) {
      const next = stateAfterToken(token, inFence, fenceLang);
      if (chunkFits(`${current}${token}`, next.inFence, limit)) {
        current += token;
        inFence = next.inFence;
        fenceLang = next.fenceLang;
        token = '';
        continue;
      }
      if (current.length > (inFence ? reopenFence().length : 0)) {
        flush();
        continue;
      }
      const take = largestFittingPrefix(current, token, inFence, fenceLang, limit);
      const partial = token.slice(0, take);
      const partialState = stateAfterToken(partial, inFence, fenceLang);
      current += partial;
      inFence = partialState.inFence;
      fenceLang = partialState.fenceLang;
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
      // Table exceeds a single chunk: repeat [header, separator] on every continuation chunk.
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

function chunkFits(text: string, inFence: boolean, sourceLimit: number): boolean {
  const completed = inFence ? `${text}${closeFenceFor(text)}` : text;
  return (
    completed.length <= sourceLimit &&
    markdownToTelegramHtml(completed).html.length <= TELEGRAM_MESSAGE_LIMIT
  );
}

function closeFenceFor(text: string): string {
  return text.endsWith('\n') ? '```' : '\n```';
}

function largestFittingPrefix(
  current: string,
  token: string,
  inFence: boolean,
  fenceLang: string,
  sourceLimit: number,
): number {
  let low = 1;
  let high = token.length;
  let best = 0;
  while (low <= high) {
    const midpoint = Math.floor((low + high) / 2);
    const end = safeSliceEnd(token, midpoint);
    const partial = token.slice(0, end);
    const next = stateAfterToken(partial, inFence, fenceLang);
    if (end > 0 && chunkFits(`${current}${partial}`, next.inFence, sourceLimit)) {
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
  const next = stateAfterToken(first, inFence, fenceLang);
  if (!chunkFits(`${current}${first}`, next.inFence, sourceLimit)) {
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

function stateAfterToken(
  token: string,
  inFence: boolean,
  fenceLang: string,
): { inFence: boolean; fenceLang: string } {
  const fence = token.match(/^```([^`\n]*)\n?$/);
  if (fence === null) return { inFence, fenceLang };
  return inFence
    ? { inFence: false, fenceLang: '' }
    : { inFence: true, fenceLang: fence[1] ?? '' };
}

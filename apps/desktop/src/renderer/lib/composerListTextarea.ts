import { computeListContinuation } from './composerListContinuation';

export interface TextareaListEdit {
  value: string;
  caret: number;
}

function lineStartOffset(value: string, caret: number): number {
  return value.lastIndexOf('\n', caret - 1) + 1;
}

export function computeTextareaContinuation(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): TextareaListEdit | null {
  if (selectionStart !== selectionEnd) return null;
  const caret = selectionStart;
  const lineStart = lineStartOffset(value, caret);
  const lineBeforeCaret = value.slice(lineStart, caret);
  const lineEnd = value.indexOf('\n', caret);
  const lineAfterCaret = value.slice(caret, lineEnd === -1 ? value.length : lineEnd);

  const continuation = computeListContinuation(lineBeforeCaret, lineAfterCaret);
  if (!continuation) return null;

  if (continuation.action === 'exit') {
    return {
      value: value.slice(0, lineStart) + value.slice(caret),
      caret: lineStart,
    };
  }

  const insert = `\n${continuation.insert}`;
  return {
    value: value.slice(0, caret) + insert + value.slice(caret),
    caret: caret + insert.length,
  };
}

export function computeTextareaBackspace(
  value: string,
  selectionStart: number,
  selectionEnd: number,
): TextareaListEdit | null {
  if (selectionStart !== selectionEnd) return null;
  const caret = selectionStart;

  const nextChar = value[caret];
  if (nextChar !== undefined && nextChar !== '\n') return null;

  const lineStart = lineStartOffset(value, caret);
  const line = value.slice(lineStart, caret);
  if (computeListContinuation(line)?.action !== 'exit') return null;

  return {
    value: value.slice(0, lineStart) + value.slice(caret),
    caret: lineStart,
  };
}

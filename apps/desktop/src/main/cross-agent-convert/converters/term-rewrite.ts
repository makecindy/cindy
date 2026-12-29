import type { MigrationDirection } from '../types.js';

const LEFT_BLOCKER = /[A-Za-z0-9_.\-/\\@$]/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const RIGHT_BLOCKER = /[-/\\@$]/;
const DOT_OR_COLON_CONTINUATION = /[A-Za-z0-9_/\\-]/;
const MARKDOWN_CODE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]+`/g;

const CLAUDE_VARIANTS = ['claude code', 'claude-code', 'claude_code', 'claudecode', 'claude'];
const CODEX_VARIANTS = ['codex'];

function hasBlockedLeftBoundary(input: string, index: number): boolean {
  if (index <= 0) return false;
  const before = input[index - 1];
  if (LEFT_BLOCKER.test(before)) return true;
  return before === '{' && index >= 2 && input[index - 2] === '$';
}

function hasBlockedRightBoundary(input: string, endIndex: number): boolean {
  if (endIndex >= input.length) return false;
  const after = input[endIndex];
  if (RIGHT_BLOCKER.test(after)) return true;
  if (after === '.' || after === ':') {
    const next = input[endIndex + 1];
    return Boolean(next && DOT_OR_COLON_CONTINUATION.test(next));
  }
  return false;
}

function replaceTermsCaseInsensitive(input: string, variants: string[], replacement: string): string {
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  let out = '';
  let i = 0;
  while (i < input.length) {
    let matched = false;
    if (!hasBlockedLeftBoundary(input, i)) {
      for (const v of ordered) {
        if (i + v.length > input.length) continue;
        const slice = input.slice(i, i + v.length);
        if (slice.toLowerCase() !== v.toLowerCase()) continue;
        const after = input[i + v.length];
        if (after && WORD_CHAR.test(after)) continue;
        if (hasBlockedRightBoundary(input, i + v.length)) break;

        const firstCharIsUpper = /[A-Z]/.test(slice[0]);
        const replaced = firstCharIsUpper
          ? replacement[0].toUpperCase() + replacement.slice(1)
          : replacement;
        out += replaced;
        i += v.length;
        matched = true;
        break;
      }
    }
    if (!matched) {
      out += input[i];
      i += 1;
    }
  }
  return out;
}

export function rewriteTerms(content: string, direction: MigrationDirection): string {
  const rewriteProse = (text: string) => direction === 'to-codex'
    ? replaceTermsCaseInsensitive(text, CLAUDE_VARIANTS, 'codex')
    : replaceTermsCaseInsensitive(text, CODEX_VARIANTS, 'claude code');
  let out = '';
  let last = 0;
  for (const code of content.matchAll(MARKDOWN_CODE)) {
    out += rewriteProse(content.slice(last, code.index)) + code[0];
    last = code.index + code[0].length;
  }
  return out + rewriteProse(content.slice(last));
}

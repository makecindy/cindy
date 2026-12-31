import type { DiffLine, DiffSelection, FileDiff, Hunk } from './types.js';

const NO_NEWLINE_MARKER = '\\ No newline at end of file';

export class PatchFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PatchFormatError';
  }
}

interface FormattedHunk {
  header: string;
  lines: string[];
  lineDelta: number;
}

function escapeGitPathChar(char: string): string {
  switch (char) {
    case '\t':
      return '\\t';
    case '\n':
      return '\\n';
    case '\r':
      return '\\r';
    case '\b':
      return '\\b';
    case '\f':
      return '\\f';
    case '"':
      return '\\"';
    case '\\':
      return '\\\\';
    default:
      return char;
  }
}

function needsGitPathQuoting(gitPath: string): boolean {
  return Array.from(gitPath).some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f || char === '"' || char === '\\';
  });
}

export function quoteGitPatchPath(gitPath: string): string {
  if (!needsGitPathQuoting(gitPath)) return gitPath;
  return `"${Array.from(gitPath, escapeGitPathChar).join('')}"`;
}

function formatPath(prefix: 'a' | 'b', gitPath: string): string {
  return quoteGitPatchPath(`${prefix}/${gitPath}`);
}

function lineWasSelected(line: DiffLine, selected: ReadonlySet<number>): boolean {
  return line.selectable && selected.has(line.index);
}

function isFullySelected(diff: FileDiff, selection: DiffSelection): boolean {
  const selectedByHunk = new Map(selection.lines.map((item) => [item.hunkIndex, new Set(item.lineIndices)]));
  for (const hunk of diff.hunks) {
    const selected = selectedByHunk.get(hunk.index) ?? new Set<number>();
    for (const lineIndex of hunk.selectableLines) {
      if (!selected.has(lineIndex)) return false;
    }
  }
  return diff.hunks.some((hunk) => hunk.selectableLines.length > 0);
}

function selectedSetForHunk(selection: DiffSelection, hunk: Hunk): ReadonlySet<number> {
  return new Set(selection.lines.find((item) => item.hunkIndex === hunk.index)?.lineIndices ?? []);
}

function formatIncludedLine(line: DiffLine, selected: ReadonlySet<number>, reverse: boolean): string | null {
  if (line.type === 'context' || lineWasSelected(line, selected)) return line.raw;
  return line.type === (reverse ? 'add' : 'delete') ? ` ${line.content}` : null;
}

function lineContributesOld(formatted: string): boolean {
  return formatted[0] === ' ' || formatted[0] === '-';
}

function lineContributesNew(formatted: string): boolean {
  return formatted[0] === ' ' || formatted[0] === '+';
}

function firstLineIndex(start: number, count: number): number {
  return count === 0 ? start : start - 1;
}

function hunkStart(index: number, count: number, pureDeletion = false): number {
  return count === 0 ? (pureDeletion && index > 0 ? index + 1 : index) : index + 1;
}

function formatHunk(
  hunk: Hunk,
  selected: ReadonlySet<number>,
  reverse: boolean,
  lineOffset: number,
): FormattedHunk | null {
  if (!hunk.lines.some((line) => lineWasSelected(line, selected))) return null;

  const included = hunk.lines.flatMap((line) => {
    const text = formatIncludedLine(line, selected, reverse);
    return text === null ? [] : [{ text, noNewline: line.noTrailingNewLine }];
  });
  const inResult = reverse ? lineContributesOld : lineContributesNew;
  const lastInResult = included.findLastIndex(({ text }) => inResult(text));
  const hasEol = ({ text, noNewline }: { text: string; noNewline: boolean }) => !noNewline && inResult(text);
  const eolCr = (index: number) => {
    const near = included.slice(0, index).findLast(hasEol) ?? included.slice(index + 1).find(hasEol);
    return (near ? near.text.endsWith('\r') : hunk.lines.some((line) => line.content.endsWith('\r'))) ? '\r' : '';
  };
  const lines: string[] = [];
  let oldLines = 0;
  let newLines = 0;
  for (const [index, { text, noNewline }] of included.entries()) {
    if (lineContributesOld(text)) oldLines += 1;
    if (lineContributesNew(text)) newLines += 1;
    if (!noNewline) lines.push(text);
    else if (index >= lastInResult || !inResult(text)) lines.push(text, NO_NEWLINE_MARKER);
    else if (text[0] !== ' ') lines.push(text.endsWith('\r') ? text : `${text}${eolCr(index)}`);
    else {
      const body = text.slice(1);
      const withEol = body.endsWith('\r') ? body : `${body}${eolCr(index)}`;
      if (reverse) lines.push(`-${withEol}`, `+${body}`, NO_NEWLINE_MARKER);
      else lines.push(`-${body}`, NO_NEWLINE_MARKER, `+${withEol}`);
    }
  }

  if (!lines.some((line) => line.startsWith('+') || line.startsWith('-'))) return null;
  const section = hunk.section ? ` ${hunk.section}` : '';
  const oldIndex = reverse
    ? firstLineIndex(hunk.newStart, hunk.newLines) - lineOffset
    : firstLineIndex(hunk.oldStart, hunk.oldLines);
  const newIndex = oldIndex + lineOffset;
  const oldStart = hunkStart(oldIndex, oldLines, reverse && oldLines === 0);
  const newStart = hunkStart(newIndex, newLines, !reverse && newLines === 0);
  return {
    header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@${section}`,
    lines,
    lineDelta: newLines - oldLines,
  };
}

function buildPatchHeader(diff: FileDiff, fullSelection: boolean, reverse: boolean): string[] {
  const oldPath = diff.status === 'renamed' || diff.status === 'copied'
    ? diff.oldPath ?? diff.path
    : diff.path;
  const lines = [`diff --git ${formatPath('a', oldPath)} ${formatPath('b', diff.path)}`];
  const oldMode = diff.mode.old;
  const newMode = diff.mode.new ?? diff.mode.old ?? '100644';
  const oldOid = diff.index.oldOid;
  const newOid = diff.index.newOid;

  if ((diff.status === 'added' || diff.status === 'untracked') && (fullSelection || !reverse)) {
    lines.push(`new file mode ${newMode}`);
    if (oldOid || newOid) lines.push(`index ${oldOid ?? '0000000'}..${newOid ?? '0000000'}`);
    lines.push('--- /dev/null', `+++ ${formatPath('b', diff.path)}`);
    return lines;
  }

  if (diff.status === 'deleted' && (fullSelection || reverse)) {
    if (oldMode) lines.push(`deleted file mode ${oldMode}`);
    if (oldOid || newOid) lines.push(`index ${oldOid ?? '0000000'}..${newOid ?? '0000000'}`);
    lines.push(`--- ${formatPath('a', oldPath)}`, '+++ /dev/null');
    return lines;
  }

  if (oldOid || newOid) {
    const mode = oldMode && oldMode === newMode ? ` ${oldMode}` : '';
    lines.push(`index ${oldOid ?? '0000000'}..${newOid ?? '0000000'}${mode}`);
  }
  lines.push(`--- ${formatPath('a', oldPath)}`, `+++ ${formatPath('b', diff.path)}`);
  return lines;
}

export function formatPatchForSelection(diff: FileDiff, selection: DiffSelection, reverse = false): string {
  const hunks: FormattedHunk[] = [];
  let lineOffset = 0;
  for (const hunk of diff.hunks) {
    const formatted = formatHunk(hunk, selectedSetForHunk(selection, hunk), reverse, lineOffset);
    if (!formatted) continue;
    hunks.push(formatted);
    lineOffset += formatted.lineDelta;
  }
  if (hunks.length === 0) throw new PatchFormatError('empty patch selection');

  const lines = buildPatchHeader(diff, isFullySelected(diff, selection), reverse);
  for (const hunk of hunks) {
    lines.push(hunk.header, ...hunk.lines);
  }
  return `${lines.join('\n')}\n`;
}

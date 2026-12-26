export type DiffLineType = 'add' | 'del' | 'ctx';

export function* classifyDiffLines(
  lines: Iterable<string>,
): Generator<{ text: string; type: DiffLineType; inHunk: boolean }> {
  let oldRemaining = 0;
  let newRemaining = 0;
  for (const text of lines) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(text);
    if (hunk) {
      oldRemaining = Number(hunk[1] ?? 1);
      newRemaining = Number(hunk[2] ?? 1);
      yield { text, type: 'ctx', inHunk: false };
      continue;
    }
    if (!/^[ +\\-]/.test(text)) oldRemaining = newRemaining = 0;
    const inHunk = oldRemaining > 0 || newRemaining > 0;
    let type: DiffLineType = 'ctx';
    if (text.startsWith('+') && (inHunk || !text.startsWith('+++'))) type = 'add';
    else if (text.startsWith('-') && (inHunk || !text.startsWith('---'))) type = 'del';
    if (inHunk) {
      if (text.startsWith('-') || text.startsWith(' '))
        oldRemaining = Math.max(0, oldRemaining - 1);
      if (text.startsWith('+') || text.startsWith(' '))
        newRemaining = Math.max(0, newRemaining - 1);
    }
    yield { text, type, inHunk };
  }
}

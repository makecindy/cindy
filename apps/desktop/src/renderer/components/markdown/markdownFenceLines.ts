import type { Text as CodeMirrorText } from '@codemirror/state';

export type FenceLineRole = 'first' | 'body' | 'last';

const FENCE_OPEN_RE = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/;

function buildFenceCloseRe(opener: string): RegExp {
  const ch = opener[0] === '`' ? '`' : '~';
  return new RegExp(`^ {0,3}${ch}{${opener.length},}\\s*$`);
}

export function computeFenceLineRoles(doc: CodeMirrorText): Map<number, FenceLineRole> {
  const roles = new Map<number, FenceLineRole>();
  let lineNum = 1;
  while (lineNum <= doc.lines) {
    const open = FENCE_OPEN_RE.exec(doc.line(lineNum).text);
    if (!open) {
      lineNum++;
      continue;
    }
    const closeRe = buildFenceCloseRe(open[1] ?? open[2]);
    let closeLine = -1;
    for (let j = lineNum + 1; j <= doc.lines; j++) {
      if (closeRe.test(doc.line(j).text)) {
        closeLine = j;
        break;
      }
    }
    if (closeLine === -1) break;
    roles.set(lineNum, 'first');
    for (let j = lineNum + 1; j < closeLine; j++) roles.set(j, 'body');
    roles.set(closeLine, 'last');
    lineNum = closeLine + 1;
  }
  return roles;
}

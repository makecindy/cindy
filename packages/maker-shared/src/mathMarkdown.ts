const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

export interface NormalizeMathDelimitersOptions {
  preserveLineCount?: boolean;
}

const LINK_REFERENCE_DEFINITION_RE = /^ {0,3}\[(?:[^\]\\\n]|\\.)*\]:/gm;

const LATEX_COMMAND_RE = /\\[a-zA-Z]+/;
const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/;
const MIDLINE_DISPLAY_MATH_OP_RE = /[=^≤≥≠≈×÷±∫∑∏√∞∈∉⊂⊃⊆⊇∪∩∀∃∂∇⇒⇔]/;

function isBackslashEscaped(text: string, idx: number): boolean {
  let backslashes = 0;
  for (let i = idx - 1; i >= 0 && text.charCodeAt(i) === 92 ; i -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges;
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: Array<[number, number]> = [ranges[0]];
  for (let i = 1; i < ranges.length; i += 1) {
    const prev = merged[merged.length - 1];
    const curr = ranges[i];
    if (curr[0] <= prev[1]) {
      if (curr[1] > prev[1]) prev[1] = curr[1];
    } else {
      merged.push(curr);
    }
  }
  return merged;
}

function createRangeLookup(ranges: ReadonlyArray<[number, number]>): (pos: number) => number {
  let rangeIndex = 0;
  return (pos: number): number => {
    while (rangeIndex < ranges.length && ranges[rangeIndex][1] <= pos) rangeIndex += 1;
    const range = ranges[rangeIndex];
    return range && pos >= range[0] && pos < range[1] ? range[1] : -1;
  };
}

function findRangeEnd(ranges: ReadonlyArray<[number, number]>, pos: number): number {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const range = ranges[mid];
    if (pos < range[0]) hi = mid - 1;
    else if (pos >= range[1]) lo = mid + 1;
    else return range[1];
  }
  return -1;
}

export function findInlineCodeRanges(segment: string): Array<[number, number]> {
  if (!segment.includes('`')) return [];
  const runs: Array<{ start: number; end: number; len: number }> = [];
  const runIndicesByLen = new Map<number, number[]>();
  let pos = 0;
  while (pos < segment.length) {
    const tick = segment.indexOf('`', pos);
    if (tick === -1) break;
    let end = tick + 1;
    while (end < segment.length && segment[end] === '`') end += 1;
    const len = end - tick;
    const runIdx = runs.length;
    runs.push({ start: tick, end, len });
    let list = runIndicesByLen.get(len);
    if (!list) {
      list = [];
      runIndicesByLen.set(len, list);
    }
    list.push(runIdx);
    pos = end;
  }

  const ranges: Array<[number, number]> = [];
  const headByLen = new Map<number, number>();
  let r = 0;
  while (r < runs.length) {
    const run = runs[r];
    const list = runIndicesByLen.get(run.len)!;
    let head = headByLen.get(run.len) ?? 0;
    while (head < list.length && list[head] <= r) head += 1;
    headByLen.set(run.len, head);
    if (head >= list.length) {
      r += 1;
      continue;
    }
    const closeIdx = list[head];
    headByLen.set(run.len, head + 1);
    ranges.push([run.start, runs[closeIdx].end]);
    r = closeIdx + 1;
  }
  return ranges;
}

function findLinkProtectedRanges(
  text: string,
  codeRanges: ReadonlyArray<[number, number]>,
): { destinationRanges: Array<[number, number]>; labelRanges: Array<[number, number]> } {
  const destinationRanges: Array<[number, number]> = [];
  const destEndByBracket = new Map<number, number>();
  const inCode = createRangeLookup(codeRanges);

  if (text.includes('](')) {
    let i = 0;
    while (i < text.length) {
      const open = text.indexOf('](', i);
      if (open === -1) break;
      const codeEnd = inCode(open);
      if (codeEnd !== -1) {
        i = codeEnd;
        continue;
      }
      if (isBackslashEscaped(text, open)) {
        i = open + 2;
        continue;
      }
      let j = open + 2;
      let depth = 1;
      while (j < text.length && depth > 0) {
        const ch = text[j];
        if (ch === '\\') {
          j += 2;
          continue;
        }
        if (ch === '\n') break;
        if (ch === '(') depth += 1;
        else if (ch === ')') depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        destinationRanges.push([open, j]);
        destEndByBracket.set(open, j);
      }
      i = Math.max(open + 2, j);
    }
  }

  if (text.includes(']:')) {
    const inCodeRef = createRangeLookup(codeRanges);
    for (const match of text.matchAll(LINK_REFERENCE_DEFINITION_RE)) {
      if (inCodeRef(match.index) !== -1) continue;
      const lineEnd = text.indexOf('\n', match.index);
      destinationRanges.push([match.index, lineEnd === -1 ? text.length : lineEnd]);
    }
  }

  const labelRanges: Array<[number, number]> = [];
  if (destEndByBracket.size > 0 || text.includes('][')) {
    const stack: number[] = [];
    let lastClosedBracket: [number, number] | null = null;
    let codeIdx = 0;
    let pos = 0;
    while (pos < text.length) {
      while (codeIdx < codeRanges.length && codeRanges[codeIdx][1] <= pos) codeIdx += 1;
      if (codeIdx < codeRanges.length && pos >= codeRanges[codeIdx][0] && pos < codeRanges[codeIdx][1]) {
        pos = codeRanges[codeIdx][1];
        continue;
      }
      const ch = text[pos];
      if (ch === '\\') {
        pos += 2;
        continue;
      }
      if (ch === '\n') {
        let next = pos + 1;
        while (next < text.length && (text[next] === ' ' || text[next] === '\t')) next += 1;
        if (
          next < text.length &&
          (text[next] === '\n' || (text[next] === '\r' && text[next + 1] === '\n'))
        ) {
          stack.length = 0;
          lastClosedBracket = null;
        }
        pos += 1;
        continue;
      }
      if (ch === '[') {
        stack.push(pos);
        pos += 1;
        continue;
      }
      if (ch === ']') {
        const destEnd = destEndByBracket.get(pos);
        const openIdx = stack.pop();
        if (destEnd !== undefined) {
          if (openIdx !== undefined) labelRanges.push([openIdx, pos + 1]);
          lastClosedBracket = null;
          pos = destEnd;
          continue;
        }
        if (openIdx !== undefined) {
          if (lastClosedBracket && lastClosedBracket[1] + 1 === openIdx) {
            labelRanges.push([lastClosedBracket[0], lastClosedBracket[1] + 1]);
            lastClosedBracket = null;
          } else {
            lastClosedBracket = [openIdx, pos];
          }
        } else {
          lastClosedBracket = null;
        }
        pos += 1;
        continue;
      }
      pos += 1;
    }
  }

  return {
    destinationRanges: mergeRanges(destinationRanges),
    labelRanges: mergeRanges(labelRanges),
  };
}

function nextTabStop(column: number): number {
  return column + 4 - column % 4;
}

function indentationColumn(text: string, startColumn: number): number {
  let column = startColumn;
  for (const char of text) {
    if (char === ' ') column += 1;
    else if (char === '\t') column = nextTabStop(column);
    else break;
  }
  return column;
}

function columnAfterPrefix(text: string, startColumn: number): number {
  let column = startColumn;
  for (const char of text) {
    column = char === '\t' ? nextTabStop(column) : column + 1;
  }
  return column;
}

function stripIndentToColumn(text: string, startColumn: number, targetColumn: number): string {
  let column = startColumn;
  let index = 0;
  while (column < targetColumn && index < text.length) {
    if (text[index] === ' ') {
      column += 1;
      index += 1;
    } else if (text[index] === '\t') {
      column = nextTabStop(column);
      index += 1;
    } else {
      break;
    }
  }
  return `${' '.repeat(Math.max(0, column - targetColumn))}${text.slice(index)}`;
}

function parseBlockquotePrefix(line: string): {
  quoteDepth: number;
  quoteColumns: number;
  content: string;
} {
  let quoteDepth = 0;
  let i = 0;
  let quoteColumns = 0;
  while (i < line.length) {
    let spaces = 0;
    while (i + spaces < line.length && line[i + spaces] === ' ' && spaces < 3) spaces += 1;
    if (i + spaces < line.length && line[i + spaces] === '>') {
      quoteDepth += 1;
      quoteColumns = indentationColumn(line.slice(i, i + spaces), quoteColumns) + 1;
      i += spaces + 1;
      if (i < line.length && line[i] === ' ') {
        quoteColumns += 1;
        i += 1;
      } else if (i < line.length && line[i] === '\t') {
        quoteColumns = nextTabStop(quoteColumns);
        i += 1;
      }
    } else {
      break;
    }
  }
  return { quoteDepth, quoteColumns, content: line.slice(i) };
}

function stripBlockquotePrefix(line: string): string {
  return parseBlockquotePrefix(line).content;
}

function matchFenceOpen(
  line: string,
  quoteDepth = 0,
  quoteColumns = 0,
): { marker: string; contentIndent?: number } | null {
  const open = line.match(FENCE_OPEN_RE);
  if (open) {
    const afterMarker = line.slice(open[0].length);
    return open[1][0] === '`' && afterMarker.includes('`') ? null : { marker: open[1] };
  }
  if (quoteDepth === 0) return null;
  const listMarker = line.match(/^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/);
  if (!listMarker) return null;
  const listItemOpen = line.slice(listMarker[0].length).match(FENCE_OPEN_RE);
  if (!listItemOpen) return null;
  const afterMarker = line.slice(listMarker[0].length + listItemOpen[0].length);
  return listItemOpen[1][0] === '`' && afterMarker.includes('`')
    ? null
    : { marker: listItemOpen[1], contentIndent: columnAfterPrefix(listMarker[0], quoteColumns) };
}

function splitUnescapedTableCells(line: string): { cells: string[]; hasPipe: boolean } {
  const trimmed = stripBlockquotePrefix(line).trim();
  if (!trimmed) return { cells: [], hasPipe: false };
  let start = 0;
  let end = trimmed.length;
  let hasPipe = false;
  if (trimmed[0] === '|') {
    hasPipe = true;
    start = 1;
  }
  if (end > start && trimmed[end - 1] === '|' && !isBackslashEscaped(trimmed, end - 1)) {
    hasPipe = true;
    end -= 1;
  }
  const cells: string[] = [];
  let cellStart = start;
  for (let i = start; i < end; i += 1) {
    if (trimmed[i] === '\\') {
      i += 1;
      continue;
    }
    if (trimmed[i] === '|') {
      hasPipe = true;
      cells.push(trimmed.slice(cellStart, i).trim());
      cellStart = i + 1;
    }
  }
  cells.push(trimmed.slice(cellStart, end).trim());
  return { cells, hasPipe };
}

function gfmTableDelimiterColumns(line: string): number {
  const { cells, hasPipe } = splitUnescapedTableCells(line);
  if (!hasPipe || cells.length === 0) return 0;
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return 0;
  }
  return cells.length;
}

function findGfmTableLineRanges(segment: string): Array<[number, number]> {
  if (!segment.includes('|')) return [];
  const lines: Array<{ start: number; end: number; text: string }> = [];
  let pos = 0;
  while (pos <= segment.length) {
    const nl = segment.indexOf('\n', pos);
    const end = nl === -1 ? segment.length : nl;
    lines.push({ start: pos, end, text: segment.slice(pos, end) });
    if (nl === -1) break;
    pos = nl + 1;
  }

  const ranges: Array<[number, number]> = [];
  for (let i = 1; i < lines.length; i += 1) {
    const colCount = gfmTableDelimiterColumns(lines[i].text);
    if (colCount === 0) continue;
    const header = splitUnescapedTableCells(lines[i - 1].text);
    if (!header.hasPipe || header.cells.length !== colCount) continue;
    ranges.push([lines[i - 1].start, lines[i - 1].end]);
    ranges.push([lines[i].start, lines[i].end]);
    let j = i + 1;
    while (j < lines.length) {
      const row = splitUnescapedTableCells(lines[j].text);
      if (!row.hasPipe) break;
      ranges.push([lines[j].start, lines[j].end]);
      j += 1;
    }
    i = j;
  }
  return ranges;
}

function createStandaloneDisplayChecker(
  text: string,
): (open: number, closeEnd: number) => boolean {
  let cachedLineEnd = -1;
  let cachedFirstContent = -1;
  let cachedLastContentEnd = -1;

  return (open: number, closeEnd: number): boolean => {
    if (open > cachedLineEnd) {
      const lineStart = text.lastIndexOf('\n', open - 1) + 1;
      const lineEndIdx = text.indexOf('\n', open);
      cachedLineEnd = lineEndIdx === -1 ? text.length : lineEndIdx;

      let i = lineStart;
      while (i < cachedLineEnd) {
        let spaces = 0;
        while (i + spaces < cachedLineEnd && text[i + spaces] === ' ' && spaces < 3) {
          spaces += 1;
        }
        if (i + spaces < cachedLineEnd && text[i + spaces] === '>') {
          i += spaces + 1;
          if (i < cachedLineEnd && text[i] === ' ') i += 1;
        } else {
          break;
        }
      }
      while (i < cachedLineEnd && (text[i] === ' ' || text[i] === '\t')) i += 1;
      cachedFirstContent = i;

      let j = cachedLineEnd;
      while (
        j > cachedFirstContent &&
        (text[j - 1] === ' ' || text[j - 1] === '\t' || text[j - 1] === '\r')
      ) {
        j -= 1;
      }
      cachedLastContentEnd = j;
    }

    return open === cachedFirstContent && closeEnd === cachedLastContentEnd;
  };
}

function looksLikeMidlineDisplayMath(inner: string): boolean {
  const trimmed = inner.trim();
  if (!trimmed) return false;
  if (LATEX_COMMAND_RE.test(trimmed)) return true;
  if (CJK_CHAR_RE.test(trimmed)) return false;
  return MIDLINE_DISPLAY_MATH_OP_RE.test(trimmed);
}

function transformOutsideInlineCode(segment: string, preserveLineCount: boolean): string {
  if (!segment.includes('\\(') && !segment.includes('\\[')) return segment;
  const codeRanges = findInlineCodeRanges(segment);
  const { destinationRanges, labelRanges } = findLinkProtectedRanges(segment, codeRanges);
  const tableRanges = segment.includes('\\[') ? findGfmTableLineRanges(segment) : [];
  const fullProtectedRanges = mergeRanges([...codeRanges, ...destinationRanges]);
  const displayProtectedRanges = mergeRanges([...labelRanges, ...tableRanges]);

  const inFullProtected = createRangeLookup(fullProtectedRanges);
  const inDisplayProtected = createRangeLookup(displayProtectedRanges);
  const isStandaloneDisplay = createStandaloneDisplayChecker(segment);

  let out = '';
  let consumed = 0;
  let scan = 0;
  let codeCursor = 0;
  let currentGapEnd = -1;
  let noParenCloser = false;
  let noBracketCloser = false;

  const getGapEnd = (pos: number): number => {
    while (codeCursor < codeRanges.length && codeRanges[codeCursor][1] <= pos) codeCursor += 1;
    const nextEnd = codeCursor < codeRanges.length ? codeRanges[codeCursor][0] : segment.length;
    if (nextEnd !== currentGapEnd) {
      currentGapEnd = nextEnd;
      noParenCloser = false;
      noBracketCloser = false;
    }
    return nextEnd;
  };

  while (scan < segment.length) {
    const open = segment.indexOf('\\', scan);
    if (open === -1 || open + 1 >= segment.length) break;
    const fullEnd = inFullProtected(open);
    if (fullEnd !== -1) {
      scan = fullEnd;
      continue;
    }
    const kind = segment[open + 1];
    if (kind !== '(' && kind !== '[') {
      scan = open + 2;
      continue;
    }
    const isDisplay = kind === '[';
    if (isDisplay && inDisplayProtected(open) !== -1) {
      scan = open + 2;
      continue;
    }
    const gapEnd = getGapEnd(open);
    if (isDisplay ? noBracketCloser : noParenCloser) {
      scan = open + 2;
      continue;
    }
    const closer = isDisplay ? '\\]' : '\\)';
    let close = -1;
    let probe = open + 2;
    while (probe < gapEnd) {
      const slash = segment.indexOf('\\', probe);
      if (slash === -1 || slash + 1 >= gapEnd) break;
      const destEnd = findRangeEnd(destinationRanges, slash);
      if (destEnd !== -1) {
        probe = Math.min(gapEnd, destEnd);
        continue;
      }
      if (segment.startsWith(closer, slash)) {
        if (isDisplay && findRangeEnd(displayProtectedRanges, slash) !== -1) {
          probe = slash + 2;
          continue;
        }
        close = slash;
        break;
      }
      probe = slash + 2;
    }
    if (close === -1) {
      if (isDisplay) noBracketCloser = true;
      else noParenCloser = true;
      scan = open + 2;
      continue;
    }
    if (close === open + 2) {
      scan = open + 2;
      continue;
    }
    const inner = segment.slice(open + 2, close);
    if (preserveLineCount && (isDisplay || inner.includes('\n'))) {
      scan = close + 2;
      continue;
    }
    if (
      isDisplay &&
      !inner.includes('\n') &&
      !isStandaloneDisplay(open, close + 2) &&
      !looksLikeMidlineDisplayMath(inner)
    ) {
      scan = close + 2;
      continue;
    }
    out += segment.slice(consumed, open);
    out += isDisplay ? `\n\n$$\n${inner.trim()}\n$$\n\n` : `$${inner.trim()}$`;
    consumed = close + 2;
    scan = consumed;
  }
  return consumed === 0 ? segment : out + segment.slice(consumed);
}

export function normalizeMathDelimiters(
  markdown: string,
  options: NormalizeMathDelimitersOptions = {},
): string {
  const preserveLineCount = options.preserveLineCount === true;
  if (!markdown.includes('\\(') && !markdown.includes('\\[')) return markdown;

  const lines = markdown.split('\n');
  const out: string[] = [];
  let textBuf: string[] = [];
  let fenceMarker: { marker: string; quoteDepth: number; contentIndent?: number } | null = null;
  let changed = false;

  const flushText = () => {
    if (textBuf.length === 0) return;
    const raw = textBuf.join('\n');
    const transformed = transformOutsideInlineCode(raw, preserveLineCount);
    if (transformed !== raw) changed = true;
    out.push(transformed);
    textBuf = [];
  };

  for (const line of lines) {
    const { quoteDepth, quoteColumns, content: rawContent } = parseBlockquotePrefix(line);
    const content = quoteDepth && /^ {0,3}\t/.test(rawContent)
      ? rawContent.replace(/^[ \t]+/, indent => ' '.repeat(indentationColumn(indent, quoteColumns) - quoteColumns))
      : rawContent;
    let fenceContent = content;
    if (fenceMarker?.contentIndent !== undefined && quoteDepth === fenceMarker.quoteDepth) {
      const indent = indentationColumn(content, quoteColumns);
      if (content.trim() === '') {
        out.push(line);
        continue;
      }
      if (indent < fenceMarker.contentIndent) {
        fenceMarker = null;
      } else {
        fenceContent = stripIndentToColumn(content, quoteColumns, fenceMarker.contentIndent);
      }
    }
    if (fenceMarker != null && quoteDepth < fenceMarker.quoteDepth) {
      fenceMarker = null;
    }
    if (fenceMarker != null) {
      out.push(line);
      if (quoteDepth !== fenceMarker.quoteDepth) continue;
      const close = matchFenceOpen(fenceContent);
      if (
        close &&
        close.marker[0] === fenceMarker.marker[0] &&
        close.marker.length >= fenceMarker.marker.length &&
        fenceContent.trim() === close.marker
      ) fenceMarker = null;
      continue;
    }
    const open = matchFenceOpen(content, quoteDepth, quoteColumns);
    if (open) {
      flushText();
      fenceMarker = { ...open, quoteDepth };
      out.push(line);
    } else {
      textBuf.push(line);
    }
  }
  flushText();
  return changed ? out.join('\n') : markdown;
}

const LATEX_SYMBOL_MAP: Record<string, string> = {
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε',
  zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ',
  lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ',
  tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π',
  Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  times: '×', div: '÷', cdot: '·', pm: '±', mp: '∓',
  leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠',
  approx: '≈', equiv: '≡', sim: '∼', simeq: '≃', propto: '∝',
  ll: '≪', gg: '≫',
  in: '∈', notin: '∉', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇',
  cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', setminus: '∖',
  forall: '∀', exists: '∃', neg: '¬', land: '∧', lor: '∨',
  cong: '≅', perp: '⊥', parallel: '∥', angle: '∠',
  rightarrow: '→', to: '→', leftarrow: '←', leftrightarrow: '↔',
  Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔', implies: '⇒', iff: '⇔',
  mapsto: '↦', uparrow: '↑', downarrow: '↓',
  sum: '∑', prod: '∏', int: '∫', iint: '∬', iiint: '∭', oint: '∮',
  partial: '∂', nabla: '∇', infty: '∞',
  degree: '°', circ: '∘', bullet: '•', star: '⋆', dagger: '†',
  ldots: '…', cdots: '⋯', dots: '…', vdots: '⋮', ddots: '⋱',
  prime: '′', hbar: 'ℏ', ell: 'ℓ', Re: 'ℜ', Im: 'ℑ', aleph: 'ℵ',
  therefore: '∴', because: '∵', qed: '∎',
  vert: '|', Vert: '‖', langle: '⟨', rangle: '⟩',
  lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉',
  bigcup: '⋃', bigcap: '⋂',
};

const LATEX_FUNCTION_NAMES = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'lg', 'exp', 'lim', 'max', 'min',
  'sup', 'inf', 'det', 'dim', 'ker', 'deg', 'gcd', 'arg', 'mod', 'bmod', 'pmod',
]);

const LATEX_STYLE_WRAPPERS = new Set([
  'text', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'mathtt', 'mathcal',
  'mathbb', 'mathfrak', 'boldsymbol', 'bm', 'operatorname', 'textbf', 'textit',
  'mathscr',
]);

const LATEX_STYLE_MODIFIERS = new Set([
  'displaystyle', 'textstyle', 'scriptstyle', 'scriptscriptstyle',
  'limits', 'nolimits', 'nonumber', 'notag',
]);

const LATEX_RELATION_COMMANDS = new Set([
  'to', 'rightarrow', 'leftarrow', 'leftrightarrow', 'Rightarrow', 'Leftarrow',
  'Leftrightarrow', 'implies', 'iff', 'mapsto', 'le', 'leq', 'ge', 'geq', 'ne',
  'neq', 'approx', 'equiv', 'sim', 'simeq', 'propto', 'll', 'gg', 'cong',
  'in', 'notin', 'ni', 'subset', 'subseteq', 'supset', 'supseteq', 'models',
  'prec', 'succ', 'preceq', 'succeq', 'doteq', 'asymp', 'bowtie', 'right', 'end',
]);

const LATEX_NEGATED_SYMBOLS: Record<string, string> = {
  '=': '≠', '<': '≮', '>': '≯',
  in: '∉', ni: '∌', subset: '⊄', supset: '⊅', subseteq: '⊈', supseteq: '⊉',
  equiv: '≢', approx: '≉', le: '≰', leq: '≰', ge: '≱', geq: '≱',
  sim: '≁', mid: '∤', parallel: '∦',
};

const LATEX_ENV_DELIMITERS: Record<string, [string, string]> = {
  pmatrix: ['(', ')'],
  bmatrix: ['[', ']'],
  Bmatrix: ['{', '}'],
  vmatrix: ['|', '|'],
  Vmatrix: ['‖', '‖'],
  cases: ['{', '}'],
};

interface LatexCommandRenderer {
  arity: number;
  skip: number;
  render: (args: string[]) => string;
}

const LATEX_COMMAND_RENDERERS: Record<string, LatexCommandRenderer> = {
  binom: { arity: 2, skip: 0, render: ([a = '', b = '']) => (b ? `C(${a},${b})` : `C(${a})`) },
  dbinom: { arity: 2, skip: 0, render: ([a = '', b = '']) => (b ? `C(${a},${b})` : `C(${a})`) },
  tbinom: { arity: 2, skip: 0, render: ([a = '', b = '']) => (b ? `C(${a},${b})` : `C(${a})`) },
  overrightarrow: { arity: 1, skip: 0, render: ([a = '']) => `→${groupLatexArrowArgument(a)}` },
  overleftarrow: { arity: 1, skip: 0, render: ([a = '']) => `←${groupLatexArrowArgument(a)}` },
  boxed: { arity: 1, skip: 0, render: ([a = '']) => `[${a}]` },
  overset: { arity: 2, skip: 0, render: ([a = '', b = '']) => latexScriptAbove(b, a) },
  stackrel: { arity: 2, skip: 0, render: ([a = '', b = '']) => latexScriptAbove(b, a) },
  underset: { arity: 2, skip: 0, render: ([a = '', b = '']) => latexScriptBelow(b, a) },
  color: { arity: 1, skip: 1, render: () => '' },
  textcolor: { arity: 2, skip: 1, render: ([content = '']) => content },
  tag: { arity: 1, skip: 1, render: () => '' },
  'tag*': { arity: 1, skip: 1, render: () => '' },
  pmod: { arity: 1, skip: 0, render: ([a = '']) => (a ? `(mod ${a})` : '(mod)') },
  bmod: { arity: 0, skip: 0, render: () => 'mod' },
};

function isAlreadyWrappedAtom(text: string): boolean {
  const t = text.trim();
  if (t.length < 2) return false;
  if (t.startsWith('|') && t.endsWith('|')) {
    return t.indexOf('|', 1) === t.length - 1;
  }
  const open = t[0];
  const close = open === '(' ? ')' : open === '[' ? ']' : null;
  if (!close || t[t.length - 1] !== close) return false;
  const stack: string[] = [];
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (ch === '(' || ch === '[') {
      stack.push(ch);
    } else if (ch === ')' || ch === ']') {
      const expected = ch === ')' ? '(' : '[';
      if (stack[stack.length - 1] !== expected) return false;
      stack.pop();
      if (stack.length === 0) return i === t.length - 1;
    }
  }
  return false;
}

function groupLatexScriptBase(base: string): string {
  if (Array.from(base).length <= 1) return base;
  if (LATEX_FUNCTION_NAMES.has(base)) return base;
  if (isAlreadyWrappedAtom(base)) return base;
  return `(${base})`;
}

function groupLatexArrowArgument(argument: string): string {
  if (/^[\p{L}\p{N}\p{M}]*$/u.test(argument.trim()) || isAlreadyWrappedAtom(argument)) return argument;
  return `(${argument})`;
}

function latexScriptAbove(base: string, script: string): string {
  return `${groupLatexScriptBase(base)}${Array.from(script).length === 1 ? `^${script}` : `^(${script})`}`;
}

function latexScriptBelow(base: string, script: string): string {
  return `${groupLatexScriptBase(base)}${Array.from(script).length === 1 ? `_${script}` : `_(${script})`}`;
}

function isLatexRelationFollower(source: string, at: number): boolean {
  if (source[at] !== '\\') return false;
  const match = source.slice(at).match(/^\\([a-zA-Z]+)/);
  return match != null && LATEX_RELATION_COMMANDS.has(match[1]) && getOwnRecordValue(LATEX_SYMBOL_MAP, match[1]) != null;
}

function isSingleFractionOrSqrtLatex(source: string): boolean {
  const text = source.trim();
  if (!text.startsWith('\\')) return false;
  let end = 1;
  while (end < text.length && /[a-zA-Z]/.test(text[end])) end += 1;
  const name = text.slice(1, end);
  const fraction = name === 'frac' || name === 'dfrac' || name === 'tfrac';
  if (!fraction && name !== 'sqrt') return false;
  let pos = end;
  const skipWs = () => {
    while (pos < text.length && /\s/.test(text[pos])) pos += 1;
  };
  const readOneArg = (): boolean => {
    skipWs();
    if (pos >= text.length) return false;
    if (text[pos] === '{') {
      let depth = 0;
      for (let i = pos; i < text.length; i += 1) {
        if (text[i] === '\\') { i += 1; continue; }
        if (text[i] === '{') depth += 1;
        else if (text[i] === '}') {
          depth -= 1;
          if (depth === 0) { pos = i + 1; return true; }
        }
      }
      return false;
    }
    if (text[pos] === '\\') {
      pos += 1;
      while (pos < text.length && /[a-zA-Z]/.test(text[pos])) pos += 1;
      return true;
    }
    pos += 1;
    return true;
  };
  if (name === 'sqrt') {
    skipWs();
    if (text[pos] === '[') {
      const close = text.indexOf(']', pos + 1);
      if (close < 0) return false;
      pos = close + 1;
    }
    if (!readOneArg()) return false;
    skipWs();
    return pos === text.length;
  }
  if (!readOneArg()) return false;
  if (!readOneArg()) return false;
  skipWs();
  return pos === text.length;
}

function needsOuterGrouping(source: string, next: { char: string; index: number }): boolean {
  return /[a-zA-Z0-9\\(^_]/.test(next.char) && !isLatexRelationFollower(source, next.index);
}

function trimRendererArgText(text: string): string {
  const trimmed = text.trim();
  if (/(?:^|[^\\])(?:\\\\)*\\$/.test(trimmed) && /\s$/.test(text)) return `${trimmed} `;
  return trimmed;
}

function escapeLatexLiteral(text: string): string {
  return text.replace(/[{}$%&#_^]/g, '\\$&');
}

function readLatexNegatedSymbol(source: string, from: number, groupEnds: ReadonlyMap<number, number>, depth: number): { text: string; end: number } {
  const limit = source.length;
  let start = from;
  while (start < limit && /\s/.test(source[start])) start += 1;
  while (start < limit && source[start] === '\\') {
    const match = source.slice(start, limit).match(/^\\([a-zA-Z]+|.)/s);
    if (!match) return { text: '¬', end: start + 1 };
    if (match[1] === '!' || LATEX_SPACE_COMMANDS.has(match[1])) {
      start += match[0].length;
      while (start < limit && /\s/.test(source[start])) start += 1;
      continue;
    }
    const negated = getOwnRecordValue(LATEX_NEGATED_SYMBOLS, match[1]);
    if (negated != null) return { text: negated, end: start + match[0].length };
    const symbol = getOwnRecordValue(LATEX_SYMBOL_MAP, match[1]);
    return { text: '¬' + (symbol ?? (match[1] === '|' ? '‖' : match[1])), end: start + match[0].length };
  }
  if (start >= limit) return { text: '¬', end: start };
  if (source[start] === '{') {
    const close = groupEnds.get(start);
    if (close == null || close >= limit) return { text: '¬', end: start + 1 };
    if (depth >= 32) return { text: '¬', end: start };
    let operandStart = start + 1;
    let operandEnd = close;
    for (;;) {
      while (operandStart < operandEnd && /\s/.test(source[operandStart])) operandStart += 1;
      const spacing = source[operandStart] === '\\' ? source.slice(operandStart, operandEnd).match(/^\\([a-zA-Z]+|.)/s) : null;
      if (spacing && (spacing[1] === '!' || LATEX_SPACE_COMMANDS.has(spacing[1]))) {
        operandStart += spacing[0].length;
        continue;
      }
      while (operandEnd > operandStart && /\s/.test(source[operandEnd - 1])) operandEnd -= 1;
      if (source[operandStart] !== '{' || groupEnds.get(operandStart) !== operandEnd - 1) break;
      operandStart += 1;
      operandEnd -= 1;
    }
    const command = source.slice(operandStart, operandEnd).match(/^\\([a-zA-Z]+)(?:\s|\\(?:quad|qquad)\b|\\[!,;: ])*$/)?.[1];
    const rendered = flattenedArgText(tokenizeInlineMathRange(trimRendererArgText(source.slice(start + 1, close)), false, depth + 1));
    const body = rendered.trim();
    const negated = getOwnRecordValue(LATEX_NEGATED_SYMBOLS, command ?? (Array.from(body).length === 1 ? body : ''))
      ?? Object.entries(LATEX_NEGATED_SYMBOLS).find(([command]) => getOwnRecordValue(LATEX_SYMBOL_MAP, command) === body)?.[1];
    const fallback = Array.from(body).length <= 1 ? '¬' + body : '¬(' + body + ')';
    const text = body ? rendered.slice(0, rendered.indexOf(body)) + (negated ?? fallback) + rendered.slice(rendered.indexOf(body) + body.length) : '¬' + rendered;
    return { text, end: close + 1 };
  }
  const ch = String.fromCodePoint(source.codePointAt(start)!);
  return { text: getOwnRecordValue(LATEX_NEGATED_SYMBOLS, ch) ?? ('¬' + ch), end: start + ch.length };
}

const SUPERSCRIPT_MAP: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶',
  '7': '⁷', '8': '⁸', '9': '⁹', '+': '⁺', '-': '⁻', '=': '⁼', '(': '⁽',
  ')': '⁾', n: 'ⁿ', i: 'ⁱ', k: 'ᵏ', m: 'ᵐ', t: 'ᵗ', x: 'ˣ', y: 'ʸ',
};

const SUBSCRIPT_MAP: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆',
  '7': '₇', '8': '₈', '9': '₉', '+': '₊', '-': '₋', '=': '₌', '(': '₍',
  ')': '₎', a: 'ₐ', e: 'ₑ', i: 'ᵢ', j: 'ⱼ', k: 'ₖ', m: 'ₘ', n: 'ₙ',
  h: 'ₕ', l: 'ₗ', o: 'ₒ', p: 'ₚ', s: 'ₛ', t: 'ₜ', u: 'ᵤ', v: 'ᵥ', x: 'ₓ',
};

function getOwnRecordValue<T>(map: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

function readLatexCommandToken(source: string, start: number, end: number): { name: string; end: number } {
  const name = source.slice(start + 1, end);
  if (getOwnRecordValue(LATEX_COMMAND_RENDERERS, name + '*') == null) return { name, end };
  let cursor = end;
  while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
  return source[cursor] === '*' ? { name: name + '*', end: cursor + 1 } : { name, end };
}

function latexEnvironmentDelimiters(environment: string): [string, string] | undefined {
  return getOwnRecordValue(LATEX_ENV_DELIMITERS, environment.replace(/^([pbBvV]?matrix)\*$/, '$1'));
}

function skipLatexRowBreakOptions(source: string, from: number, groupEnds: ReadonlyMap<number, number>): number {
  let cursor = source[from] === '*' ? from + 1 : from;
  while (source[cursor] === ' ' || source[cursor] === '\t') cursor += 1;
  const end = source[cursor] === '[' ? groupEnds.get(cursor) : undefined;
  return end == null ? cursor : end + 1;
}

function skipLatexEnvironmentOptions(source: string, from: number, environment: string, groupEnds: ReadonlyMap<number, number>): number {
  const matrix = /^[pbBvV]?matrix\*$/.test(environment);
  if (!matrix && !/^(?:array|alignat|alignedat)\*?$/.test(environment)) return from;
  let cursor = from;
  while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
  const end = source[cursor] === (matrix ? '[' : '{') ? groupEnds.get(cursor) : undefined;
  return end == null ? from : end + 1;
}

function mapAllChars(text: string, map: Record<string, string>): string | null {
  let out = '';
  for (const ch of text) {
    const mapped = getOwnRecordValue(map, ch);
    if (mapped == null) return null;
    out += mapped;
  }
  return out;
}

function readScriptArg(source: string, from: number, parenEnds: ReadonlyMap<number, number>): [string, number] {
  if (source[from] === '{') {
    let depth = 0;
    for (let i = from; i < source.length; i++) {
      if (source[i] === '{') depth += 1;
      else if (source[i] === '}') {
        depth -= 1;
        if (depth === 0) return [source.slice(from + 1, i), i - from + 1];
      }
    }
    return [source.slice(from + 1), source.length - from];
  }
  if (source[from] === '(') {
    const close = parenEnds.get(from);
    if (close == null) return ['', 0];
    return [source.slice(from + 1, close), close - from + 1];
  }
  if (source[from] === '\\') {
    const cmd = source.slice(from).match(/^\\[a-zA-Z]+/);
    if (cmd) return [cmd[0], cmd[0].length];
  }
  return [source[from] ?? '', source[from] ? 1 : 0];
}

const LATEX_ACCENTS: Record<string, string> = {
  dot: '\u0307', ddot: '\u0308', hat: '\u0302', widehat: '\u0302',
  bar: '\u0305', overline: '\u0305', vec: '\u20d7', tilde: '\u0303', widetilde: '\u0303',
};

function replaceLatexStructures(source: string, depth: number): string {
  if (depth >= 32) return source;
  const groupEnds = new Map<number, number>();
  const braces: number[] = [];
  const brackets: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\\') { i += 1; continue; }
    if (source[i] === '{') braces.push(i);
    else if (source[i] === '[') brackets.push(i);
    else if (source[i] === '}' || source[i] === ']') {
      const open = (source[i] === '}' ? braces : brackets).pop();
      if (open != null) groupEnds.set(open, i);
    }
  }
  type Argument = { text: string; end: number };
  const commandRanges = new Map<string, Argument>();
  const skipSpace = (from: number) => {
    while (from < source.length && /\s/.test(source[from])) from += 1;
    return from;
  };
  const readArg = (from: number, nesting: number): Argument | null => {
    const start = skipSpace(from);
    if (start === source.length || source[start] === '}') return null;
    if (source[start] === '{') {
      const end = groupEnds.get(start);
      return end == null ? null : {
        text: source.slice(start + 1, end), end: end + 1,
      };
    }
    if (source[start] === '\\') return readCommand(start, nesting + 1, true);
    const token = String.fromCodePoint(source.codePointAt(start)!);
    return { text: token, end: start + token.length };
  };
  const operand = (text: string) => Array.from(flattenLatex(text)).length === 1 ? `{${text}}` : `(${text})`;
  const peekAfterTransparent = (from: number): { char: string; index: number } => {
    let pos = skipSpace(from);
    while (source[pos] === '\\') {
      let cmdEnd = pos + 1;
      while (cmdEnd < source.length && /[a-zA-Z]/.test(source[cmdEnd])) cmdEnd += 1;
      if (cmdEnd === pos + 1) break;
      const cmdName = source.slice(pos + 1, cmdEnd);
      if (cmdName === 'left' || cmdName === 'bigl' || cmdName === 'Bigl' || cmdName === 'biggl' || cmdName === 'Biggl') return { char: '\\', index: pos };
      if (cmdName === 'right' || cmdName === 'bigr' || cmdName === 'Bigr' || cmdName === 'biggr' || cmdName === 'Biggr') return { char: ')', index: pos };
      if (cmdName === 'big' || cmdName === 'Big' || cmdName === 'bigg' || cmdName === 'Bigg') {
        const delimiterStart = skipSpace(cmdEnd);
        let delimiter = source[delimiterStart] ?? '';
        if (delimiter === '\\') {
          let delimiterEnd = delimiterStart + 1;
          while (delimiterEnd < source.length && /[a-zA-Z]/.test(source[delimiterEnd])) delimiterEnd += 1;
          delimiter = source.slice(delimiterStart, delimiterEnd);
        }
        if (delimiter === ')' || delimiter === ']' || delimiter === '}' || delimiter === '\\}' || delimiter === '\\rangle' || delimiter === '\\rfloor' || delimiter === '\\rceil' || delimiter === '\\rvert' || delimiter === '\\rVert') return { char: ')', index: pos };
        return { char: '\\', index: pos };
      }
      if (cmdName === 'begin') return { char: '\\', index: pos };
      if (cmdName === 'end') {
        const envStart = skipSpace(cmdEnd);
        const envEnd = source[envStart] === '{' ? groupEnds.get(envStart) : undefined;
        const envName = envEnd != null ? source.slice(envStart + 1, envEnd).trim() : '';
        if (latexEnvironmentDelimiters(envName)) return { char: ')', index: pos };
        pos = skipSpace(envEnd != null ? envEnd + 1 : cmdEnd);
        continue;
      }
      if (LATEX_IGNORE_MODIFIERS.has(cmdName) || LATEX_STYLE_MODIFIERS.has(cmdName)) {
        pos = skipSpace(cmdEnd);
        continue;
      }
      break;
    }
    return { char: source[pos] ?? '', index: pos };
  };
  const readCommand = (start: number, nesting: number, scanOnly = false): Argument => {
    const rangeKey = `${start}:${nesting}`;
    const cached = scanOnly ? commandRanges.get(rangeKey) : undefined;
    if (cached) return cached;
    const remember = (range: Argument) => {
      if (scanOnly) commandRanges.set(rangeKey, range);
      return range;
    };
    let end = start + 1;
    while (end < source.length && /[a-zA-Z]/.test(source[end])) end += 1;
    if (end === start + 1) end = Math.min(source.length, end + 1);
    const command = readLatexCommandToken(source, start, end);
    end = command.end;
    const raw = { text: source.slice(start, end), end };
    const name = command.name;
    if (LATEX_STYLE_MODIFIERS.has(name)) {
      return remember(scanOnly ? raw : { text: '{}', end: skipSpace(end) });
    }
    if (name === '\\') {
      const cursor = skipLatexRowBreakOptions(source, end, groupEnds);
      return remember({ text: scanOnly ? source.slice(start, cursor) : '; ', end: cursor });
    }
    const fraction = name === 'frac' || name === 'dfrac' || name === 'tfrac';
    const styleWrapper = LATEX_STYLE_WRAPPERS.has(name);
    const accent = getOwnRecordValue(LATEX_ACCENTS, name);
    const renderer = getOwnRecordValue(LATEX_COMMAND_RENDERERS, name);
    if (nesting >= 32) return remember(raw);
    if (renderer) {
      const args: string[] = [];
      const argTexts: string[] = [];
      let cursor = end;
      for (let index = 0; index < renderer.arity; index += 1) {
        const arg = readArg(cursor, nesting);
        if (!arg) break;
        const normalized = trimRendererArgText(arg.text);
        argTexts.push(normalized);
        if (!scanOnly) args.push(flattenLatex(replaceLatexStructures(normalized, nesting + 1), true, false));
        cursor = arg.end;
      }
      if (scanOnly) return remember({ text: source.slice(start, cursor), end: cursor });
      const rendered = args.length > 0 || renderer.arity === 0 ? renderer.render(args.slice(renderer.skip)) : '';
      const passthrough = renderer.arity === 2 && renderer.skip === 1 && rendered === args[1] && args[1] != null;
      const group = passthrough && isSingleFractionOrSqrtLatex(argTexts[1] ?? '')
        && needsOuterGrouping(source, peekAfterTransparent(cursor));
      return remember({ text: `{${group ? `(${rendered})` : rendered}}`, end: cursor });
    }
    if (name === 'begin' || name === 'end') {
      const envArg = readArg(end, nesting);
      const env = envArg ? envArg.text.trim() : '';
      let cursor = envArg ? envArg.end : end;
      if (name === 'begin') cursor = skipLatexEnvironmentOptions(source, cursor, env, groupEnds);
      if (scanOnly) return remember({ text: source.slice(start, cursor), end: cursor });
      const delimiters = latexEnvironmentDelimiters(env);
      return remember({
        text: delimiters ? escapeLatexLiteral(name === 'begin' ? delimiters[0] : delimiters[1]) : '{}',
        end: cursor,
      });
    }
    if (name === 'not') {
      const symbol = readLatexNegatedSymbol(source, end, groupEnds, nesting);
      if (scanOnly) return remember({ text: source.slice(start, symbol.end), end: symbol.end });
      return remember({ text: escapeLatexLiteral(symbol.text), end: symbol.end });
    }
    if (!fraction && !styleWrapper && name !== 'sqrt' && accent == null) return remember(raw);
    let rootIndexSource: string | undefined;
    const indexStart = skipSpace(end);
    if (name === 'sqrt' && source[indexStart] === '[') {
      const indexEnd = groupEnds.get(indexStart);
      if (indexEnd == null) return remember(raw);
      rootIndexSource = source.slice(indexStart + 1, indexEnd);
      end = indexEnd + 1;
    }
    const first = readArg(end, nesting);
    if (!first) return remember(raw);
    const second = fraction ? readArg(first.end, nesting) : null;
    if (fraction && !second) return remember(raw);
    const resultEnd = second?.end ?? first.end;
    if (scanOnly) return remember({ text: source.slice(start, resultEnd), end: resultEnd });
    const body = replaceLatexStructures(first.text, nesting + 1);
    let text: string;
    if (styleWrapper) {
      text = `{${body}}`;
    } else if (second) {
      text = `${operand(body)}/${operand(replaceLatexStructures(second.text, nesting + 1))}`;
    } else if (name === 'sqrt') {
      const rootIndex = rootIndexSource === undefined ? undefined
        : flattenLatex(replaceLatexStructures(rootIndexSource, nesting + 1));
      const root = rootIndex === undefined ? '√' : rootIndex === '3' ? '∛' : rootIndex === '4' ? '∜' : `√[${rootIndex}]`;
      text = `${root}${operand(body)}`;
    } else {
      const symbol = flattenLatex(body);
      text = Array.from(symbol).length === 1 ? symbol + accent! : `${name}(${body})`;
    }
    const nextInfo = peekAfterTransparent(resultEnd);
    if (
      (fraction && needsOuterGrouping(source, nextInfo)) ||
      (name === 'sqrt' && /[\^_]/.test(nextInfo.char)) ||
      (styleWrapper && needsOuterGrouping(source, nextInfo) && isSingleFractionOrSqrtLatex(first.text))
    ) text = `(${text})`;
    return { text, end: resultEnd };
  };
  let out = '';
  for (let i = 0; i < source.length;) {
    if (source[i] === '&') { out += ' '; i += 1; continue; }
    if (source[i] !== '\\') { out += source[i]; i += 1; continue; }
    const command = readCommand(i, depth);
    out += command.text;
    i = command.end;
  }
  return out;
}

export function latexToUnicodeApproximation(latex: string): string {
  return flattenLatex(replaceLatexStructures(latex, 0));
}

export type InlineMathSegment =
  | { kind: 'var'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'sup'; text: string; italic?: boolean }
  | { kind: 'sub'; text: string; italic?: boolean };

const INLINE_SUPERSCRIPT_MAP: Record<string, string> = {
  ...SUPERSCRIPT_MAP,
  a: 'ᵃ', b: 'ᵇ', c: 'ᶜ', d: 'ᵈ', e: 'ᵉ', f: 'ᶠ', g: 'ᵍ', h: 'ʰ',
  j: 'ʲ', l: 'ˡ', o: 'ᵒ', p: 'ᵖ', r: 'ʳ', s: 'ˢ', u: 'ᵘ', v: 'ᵛ',
  w: 'ʷ', z: 'ᶻ',
};

const LOWERCASE_GREEK_RE = /^[\u03b1-\u03c9\u03d1\u03d5\u03f1\u03f5]+$/;
const LATEX_IGNORE_MODIFIERS = new Set(['left', 'right', 'big', 'Big', 'bigg', 'Bigg', 'bigl', 'bigr', 'Bigl', 'Bigr', 'biggl', 'biggr', 'Biggl', 'Biggr']);
const LATEX_IGNORE_MODIFIER_RE = new RegExp(
  `\\\\(?:${[...LATEX_IGNORE_MODIFIERS, ...LATEX_STYLE_MODIFIERS].join('|')})(?![a-zA-Z])\\s*`,
  'g',
);
const LATEX_UPRIGHT_WRAPPERS = new Set(['text', 'mathrm', 'mathbf', 'mathsf', 'mathtt', 'operatorname', 'textbf']);
const LATEX_SPACE_COMMANDS = new Set([',', ';', ':', ' ', 'quad', 'qquad']);

function segmentsPlainText(segments: readonly InlineMathSegment[]): string {
  return segments.map((s) => s.text).join('');
}

function flattenedArgText(segments: readonly InlineMathSegment[]): string {
  return segments
    .map((seg) => {
      if (seg.kind !== 'sub') return seg.text;
      const mapped = mapAllChars(seg.text, SUBSCRIPT_MAP);
      if (mapped != null) return mapped;
      if (/^[A-Za-z0-9]+$/.test(seg.text)) {
        return seg.text.length === 1 ? `_${seg.text}` : `_(${seg.text})`;
      }
      return seg.text;
    })
    .join('');
}

function formatScriptBoundaryText(segments: readonly InlineMathSegment[]): string {
  let out = '';
  for (const seg of segments) {
    if (seg.kind === 'sub') {
      const mapped = mapAllChars(seg.text, SUBSCRIPT_MAP);
      if (mapped != null) out += mapped;
      else out += seg.text.length === 1 ? `_${seg.text}` : `_(${seg.text})`;
    } else if (seg.kind === 'sup') {
      out += seg.text.startsWith('^')
        ? seg.text
        : seg.text.length === 1
          ? `^${seg.text}`
          : `^(${seg.text})`;
    } else {
      out += seg.text;
    }
  }
  return out;
}

function tokenizeInlineMathRange(source: string, upright: boolean, depth: number): InlineMathSegment[] {
  if (depth >= 32 || !source) {
    return source ? [{ kind: 'text', text: source }] : [];
  }

  const groupEnds = new Map<number, number>();
  const braces: number[] = [];
  const brackets: number[] = [];
  for (let i = 0; i < source.length; i += 1) {
    if (source[i] === '\\') { i += 1; continue; }
    if (source[i] === '{') braces.push(i);
    else if (source[i] === '[') brackets.push(i);
    else if (source[i] === '}' || source[i] === ']') {
      const open = (source[i] === '}' ? braces : brackets).pop();
      if (open != null) groupEnds.set(open, i);
    }
  }

  type ArgSlice = { text: string; end: number };
  const commandRanges = new Map<string, ArgSlice>();
  const skipSpace = (from: number) => {
    while (from < source.length && /\s/.test(source[from])) from += 1;
    return from;
  };

  const scanCommandRange = (start: number, nesting: number): ArgSlice => {
    const key = `${start}:${nesting}`;
    const cached = commandRanges.get(key);
    if (cached) return cached;
    const remember = (range: ArgSlice) => { commandRanges.set(key, range); return range; };
    let end = start + 1;
    while (end < source.length && /[a-zA-Z]/.test(source[end])) end += 1;
    if (end === start + 1) end = Math.min(source.length, end + 1);
    const command = readLatexCommandToken(source, start, end);
    end = command.end;
    const raw = { text: source.slice(start, end), end };
    const name = command.name;
    if (name === '\\') {
      const cursor = skipLatexRowBreakOptions(source, end, groupEnds);
      return remember({ text: source.slice(start, cursor), end: cursor });
    }
    const fraction = name === 'frac' || name === 'dfrac' || name === 'tfrac';
    const styleWrapper = LATEX_STYLE_WRAPPERS.has(name);
    const renderer = getOwnRecordValue(LATEX_COMMAND_RENDERERS, name);
    const envCommand = name === 'begin' || name === 'end';
    if (
      nesting >= 32 ||
      (!fraction && !styleWrapper && !renderer && !envCommand && name !== 'sqrt' && getOwnRecordValue(LATEX_ACCENTS, name) == null)
    ) {
      return remember(raw);
    }
    const idxStart = skipSpace(end);
    if (name === 'sqrt' && source[idxStart] === '[') {
      const idxEnd = groupEnds.get(idxStart);
      if (idxEnd == null) return remember(raw);
      end = idxEnd + 1;
    }
    const readNext = (from: number): ArgSlice | null => {
      const s = skipSpace(from);
      if (s === source.length || source[s] === '}') return null;
      if (source[s] === '{') {
        const gEnd = groupEnds.get(s);
        return gEnd == null ? null : { text: source.slice(s + 1, gEnd), end: gEnd + 1 };
      }
      if (source[s] === '\\') return scanCommandRange(s, nesting + 1);
      const tok = String.fromCodePoint(source.codePointAt(s)!);
      return { text: tok, end: s + tok.length };
    };
    const required = fraction ? 2 : renderer || envCommand ? 0 : 1;
    const optional = fraction ? 0 : renderer ? renderer.arity : envCommand ? 1 : 0;
    let cursor = end;
    let read = 0;
    for (let index = 0; index < required + optional; index += 1) {
      const arg = readNext(cursor);
      if (!arg) break;
      cursor = arg.end;
      read += 1;
    }
    if (read < required) return remember(raw);
    if (name === 'begin') {
      const envStart = skipSpace(end);
      const envEnd = groupEnds.get(envStart);
      const environment = source[envStart] === '{' && envEnd != null ? source.slice(envStart + 1, envEnd).trim() : '';
      cursor = skipLatexEnvironmentOptions(source, cursor, environment, groupEnds);
    }
    return remember({ text: source.slice(start, cursor), end: cursor });
  };

  const readArg = (from: number, nesting: number): ArgSlice | null => {
    const start = skipSpace(from);
    if (start === source.length || source[start] === '}') return null;
    if (source[start] === '{') {
      const end = groupEnds.get(start);
      return end == null ? null : { text: source.slice(start + 1, end), end: end + 1 };
    }
    if (source[start] === '\\') return scanCommandRange(start, nesting + 1);
    const tok = String.fromCodePoint(source.codePointAt(start)!);
    return { text: tok, end: start + tok.length };
  };

  const readScriptInlineArg = (from: number): ArgSlice | null => {
    const argStart = skipSpace(from);
    if (argStart >= source.length) return null;
    if (source[argStart] === '{') {
      const end = groupEnds.get(argStart);
      return end == null ? { text: source.slice(argStart + 1), end: source.length } : { text: source.slice(argStart + 1, end), end: end + 1 };
    }
    if (source[argStart] === '\\') {
      return scanCommandRange(argStart, depth + 1);
    }
    const ch = source[argStart] ?? '';
    return ch ? { text: ch, end: argStart + 1 } : null;
  };

  const peekAfterTransparent = (from: number): { char: string; index: number } => {
    let pos = skipSpace(from);
    while (source[pos] === '\\') {
      let cmdEnd = pos + 1;
      while (cmdEnd < source.length && /[a-zA-Z]/.test(source[cmdEnd])) cmdEnd += 1;
      if (cmdEnd === pos + 1) break;
      const cmdName = source.slice(pos + 1, cmdEnd);
      if (cmdName === 'left' || cmdName === 'bigl' || cmdName === 'Bigl' || cmdName === 'biggl' || cmdName === 'Biggl') return { char: '\\', index: pos };
      if (cmdName === 'right' || cmdName === 'bigr' || cmdName === 'Bigr' || cmdName === 'biggr' || cmdName === 'Biggr') return { char: ')', index: pos };
      if (cmdName === 'big' || cmdName === 'Big' || cmdName === 'bigg' || cmdName === 'Bigg') {
        const delimiterStart = skipSpace(cmdEnd);
        let delimiter = source[delimiterStart] ?? '';
        if (delimiter === '\\') {
          let delimiterEnd = delimiterStart + 1;
          while (delimiterEnd < source.length && /[a-zA-Z]/.test(source[delimiterEnd])) delimiterEnd += 1;
          delimiter = source.slice(delimiterStart, delimiterEnd);
        }
        if (delimiter === ')' || delimiter === ']' || delimiter === '}' || delimiter === '\\}' || delimiter === '\\rangle' || delimiter === '\\rfloor' || delimiter === '\\rceil' || delimiter === '\\rvert' || delimiter === '\\rVert') return { char: ')', index: pos };
        return { char: '\\', index: pos };
      }
      if (cmdName === 'begin') return { char: '\\', index: pos };
      if (cmdName === 'end') {
        const envStart = skipSpace(cmdEnd);
        const envEnd = source[envStart] === '{' ? groupEnds.get(envStart) : undefined;
        const envName = envEnd != null ? source.slice(envStart + 1, envEnd).trim() : '';
        if (latexEnvironmentDelimiters(envName)) return { char: ')', index: pos };
        pos = skipSpace(envEnd != null ? envEnd + 1 : cmdEnd);
        continue;
      }
      if (LATEX_IGNORE_MODIFIERS.has(cmdName) || LATEX_STYLE_MODIFIERS.has(cmdName)) {
        pos = skipSpace(cmdEnd);
        continue;
      }
      break;
    }
    return { char: source[pos] ?? '', index: pos };
  };

  const out: InlineMathSegment[] = [];
  let trailingTextSpace = false;
  const pushCoalesced = (seg: InlineMathSegment): void => {
    if (!seg.text) return;
    trailingTextSpace = seg.kind === 'text' && seg.text.endsWith(' ');
    const prev = out[out.length - 1];
    if (prev && prev.kind === seg.kind && (prev.kind !== 'sub' && prev.kind !== 'sup' || prev.italic === (seg as { italic?: boolean }).italic)) {
      prev.text += seg.text;
      return;
    }
    out.push({ ...seg });
  };
  const wrapBody = (segs: InlineMathSegment[], allowDelimitedAtom: boolean): InlineMathSegment[] => {
    const plain = segmentsPlainText(segs);
    if (Array.from(plain).length <= 1) return segs;
    if (allowDelimitedAtom && isAlreadyWrappedAtom(plain)) return segs;
    return [{ kind: 'text', text: '(' }, ...segs, { kind: 'text', text: ')' }];
  };

  let i = 0;
  while (i < source.length) {
    const ch = source[i];

    if (ch === '\\') {
      const nextCh = source[i + 1];
      if (nextCh && /[{}$%&#_^]/.test(nextCh)) {
        pushCoalesced({ kind: 'text', text: nextCh });
        i += 2;
        continue;
      }
      if (nextCh === '|') {
        pushCoalesced({ kind: 'text', text: '‖' });
        i += 2;
        continue;
      }
      if (nextCh === '!') {
        i += 2;
        continue;
      }
      if (nextCh && LATEX_SPACE_COMMANDS.has(nextCh)) {
        pushCoalesced({ kind: 'text', text: ' ' });
        i += 2;
        continue;
      }
      if (nextCh === '\\') {
        i = skipLatexRowBreakOptions(source, i + 2, groupEnds);
        pushCoalesced({ kind: 'text', text: '; ' });
        continue;
      }
      let end = i + 1;
      while (end < source.length && /[a-zA-Z]/.test(source[end])) end += 1;
      if (end === i + 1) {
        i = Math.min(source.length, i + 2);
        continue;
      }
      const command = readLatexCommandToken(source, i, end);
      end = command.end;
      const name = command.name;

      if (LATEX_IGNORE_MODIFIERS.has(name) || LATEX_STYLE_MODIFIERS.has(name)) {
        i = skipSpace(end);
        continue;
      }
      if (LATEX_SPACE_COMMANDS.has(name)) {
        pushCoalesced({ kind: 'text', text: ' ' });
        i = end;
        continue;
      }

      const renderer = getOwnRecordValue(LATEX_COMMAND_RENDERERS, name);
      if (renderer) {
        const args: string[] = [];
        const rawArgs: string[] = [];
        let cursor = end;
        for (let index = 0; index < renderer.arity; index += 1) {
          const arg = readArg(cursor, depth);
          if (!arg) break;
          const normalized = trimRendererArgText(arg.text);
          rawArgs.push(normalized);
          args.push(flattenedArgText(tokenizeInlineMathRange(normalized, upright, depth + 1)));
          cursor = arg.end;
        }
        if (args.length > 0 || renderer.arity === 0) {
          let rendered = renderer.render(args.slice(renderer.skip));
          const passthrough = renderer.arity === 2 && renderer.skip === 1 && rendered === args[1] && args[1] != null;
          if (passthrough && isSingleFractionOrSqrtLatex(rawArgs[1] ?? '')
            && needsOuterGrouping(source, peekAfterTransparent(cursor))) rendered = `(${rendered})`;
          if (rendered) pushCoalesced({ kind: 'text', text: rendered });
        }
        i = cursor;
        continue;
      }

      if (name === 'begin' || name === 'end') {
        const arg = readArg(end, depth);
        const env = arg ? arg.text.trim() : '';
        let cursor = arg ? arg.end : end;
        if (name === 'begin') cursor = skipLatexEnvironmentOptions(source, cursor, env, groupEnds);
        const delimiters = latexEnvironmentDelimiters(env);
        if (delimiters) {
          pushCoalesced({ kind: 'text', text: name === 'begin' ? delimiters[0] : delimiters[1] });
        }
        i = cursor;
        continue;
      }

      if (name === 'not') {
        const symbol = readLatexNegatedSymbol(source, end, groupEnds, depth);
        if (symbol.text) pushCoalesced({ kind: 'text', text: symbol.text });
        i = symbol.end;
        continue;
      }

      const fraction = name === 'frac' || name === 'dfrac' || name === 'tfrac';
      const styleWrapper = LATEX_STYLE_WRAPPERS.has(name);
      const accent = getOwnRecordValue(LATEX_ACCENTS, name);
      if (fraction || styleWrapper || name === 'sqrt' || accent != null) {
        let cursor = end;
        let rootIndexSource: string | undefined;
        const idxStart = skipSpace(cursor);
        if (name === 'sqrt' && source[idxStart] === '[') {
          const idxEnd = groupEnds.get(idxStart);
          if (idxEnd != null) {
            rootIndexSource = source.slice(idxStart + 1, idxEnd);
            cursor = idxEnd + 1;
          }
        }
        const first = readArg(cursor, depth);
        const second = fraction && first ? readArg(first.end, depth) : null;
        if (first && (!fraction || second)) {
          const resultEnd = second?.end ?? first.end;
          if (styleWrapper) {
            const innerUpright = LATEX_UPRIGHT_WRAPPERS.has(name) ? true : upright;
            const innerSegs = tokenizeInlineMathRange(first.text, innerUpright, depth + 1);
            const group = isSingleFractionOrSqrtLatex(first.text)
              && needsOuterGrouping(source, peekAfterTransparent(resultEnd));
            if (group) pushCoalesced({ kind: 'text', text: '(' });
            for (const seg of innerSegs) pushCoalesced(seg);
            if (group) pushCoalesced({ kind: 'text', text: ')' });
          } else if (second) {
            const num = wrapBody(tokenizeInlineMathRange(first.text, upright, depth + 1), true);
            const den = wrapBody(tokenizeInlineMathRange(second.text, upright, depth + 1), true);
            const combined: InlineMathSegment[] = [...num, { kind: 'text', text: '/' }, ...den];
            const nextInfo = peekAfterTransparent(resultEnd);
            const wrapped = /[a-zA-Z0-9\\(^_]/.test(nextInfo.char) && !isLatexRelationFollower(source, nextInfo.index)
              ? [{ kind: 'text' as const, text: '(' }, ...combined, { kind: 'text' as const, text: ')' }]
              : combined;
            for (const seg of wrapped) pushCoalesced(seg);
          } else if (name === 'sqrt') {
            const rootIdx = rootIndexSource === undefined
              ? undefined
              : segmentsPlainText(tokenizeInlineMathRange(rootIndexSource, true, depth + 1));
            const root = rootIdx === undefined ? '√' : rootIdx === '3' ? '∛' : rootIdx === '4' ? '∜' : `√[${rootIdx}]`;
            const body = wrapBody(tokenizeInlineMathRange(first.text, upright, depth + 1), true);
            const combined: InlineMathSegment[] = [{ kind: 'text', text: root }, ...body];
            const nextChar = peekAfterTransparent(resultEnd).char;
            const wrapped = /[\^_]/.test(nextChar)
              ? [{ kind: 'text' as const, text: '(' }, ...combined, { kind: 'text' as const, text: ')' }]
              : combined;
            for (const seg of wrapped) pushCoalesced(seg);
          } else {
            const inner = tokenizeInlineMathRange(first.text, upright, depth + 1);
            const plain = segmentsPlainText(inner);
            if (Array.from(plain).length === 1) {
              const baseKind = inner[0]?.kind === 'var' ? 'var' : 'text';
              pushCoalesced({ kind: baseKind, text: plain + accent! });
            } else {
              pushCoalesced({ kind: 'text', text: `${name}(` });
              for (const seg of inner) pushCoalesced(seg);
              pushCoalesced({ kind: 'text', text: ')' });
            }
          }
          i = resultEnd;
          continue;
        }
      }

      if (LATEX_FUNCTION_NAMES.has(name)) {
        pushCoalesced({ kind: 'text', text: name });
        const after = source[end] ?? '';
        let needsSpace = /[a-zA-Z0-9]/.test(after);
        if (after === '\\') {
          const nextCommand = source.slice(end).match(/^\\([a-zA-Z]+)/)?.[1];
          needsSpace = nextCommand == null || !LATEX_STYLE_MODIFIERS.has(nextCommand);
        }
        if (needsSpace) {
          pushCoalesced({ kind: 'text', text: ' ' });
        }
        i = end;
        continue;
      }

      const symbol = getOwnRecordValue(LATEX_SYMBOL_MAP, name);
      if (symbol != null) {
        const isLowerGreek = LOWERCASE_GREEK_RE.test(symbol);
        pushCoalesced({ kind: !upright && isLowerGreek ? 'var' : 'text', text: symbol });
        i = end;
        continue;
      }

      pushCoalesced({ kind: 'text', text: name });
      i = end;
      continue;
    }

    if (ch === '^' || ch === '_') {
      const arg = readScriptInlineArg(i + 1);
      if (arg && arg.end > i + 1) {
        const innerSegs = tokenizeInlineMathRange(arg.text, upright, depth + 1);
        if (ch === '_') {
          for (const seg of innerSegs) {
            pushCoalesced({
              kind: 'sub',
              text: seg.text,
              italic: seg.kind === 'var' || (seg.kind === 'sub' && seg.italic),
            });
          }
        } else {
          const hasNestedScript = innerSegs.some((seg) => seg.kind === 'sub' || seg.kind === 'sup');
          if (hasNestedScript) {
            const nested = formatScriptBoundaryText(innerSegs);
            pushCoalesced({
              kind: 'sup',
              text: Array.from(nested).length === 1 ? `^${nested}` : `^(${nested})`,
              italic: false,
            });
          } else {
            const plain = segmentsPlainText(innerSegs);
            const mapped = plain ? mapAllChars(plain, INLINE_SUPERSCRIPT_MAP) : null;
            if (mapped != null) {
              pushCoalesced({ kind: 'sup', text: mapped, italic: false });
            } else {
              pushCoalesced({
                kind: 'sup',
                text: plain.length === 1 ? `^${plain}` : `^(${plain})`,
                italic: false,
              });
            }
          }
        }
        i = arg.end;
        continue;
      }
      pushCoalesced({ kind: 'text', text: ch });
      i += 1;
      continue;
    }

    if (ch === '{' || ch === '}') {
      i += 1;
      continue;
    }

    if (ch === '&') {
      i += 1;
      while (i < source.length && (source[i] === ' ' || source[i] === '\t')) i += 1;
      if (!trailingTextSpace) pushCoalesced({ kind: 'text', text: ' ' });
      continue;
    }

    if (/[a-zA-Z]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[a-zA-Z]/.test(source[end])) end += 1;
      pushCoalesced({ kind: upright ? 'text' : 'var', text: source.slice(i, end) });
      i = end;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      let end = i + 1;
      while (end < source.length && (source[end] === ' ' || source[end] === '\t')) end += 1;
      pushCoalesced({ kind: 'text', text: ' ' });
      i = end;
      continue;
    }

    pushCoalesced({ kind: 'text', text: ch });
    i += 1;
  }

  return out;
}

export function tokenizeInlineMath(latex: string): InlineMathSegment[] {
  const segments = tokenizeInlineMathRange(latex, false, 0);
  if (segments.length > 0 && segments[0].kind === 'text') {
    segments[0].text = segments[0].text.replace(/^\s+/, '');
    if (!segments[0].text) segments.shift();
  }
  if (segments.length > 0 && segments[segments.length - 1].kind === 'text') {
    segments[segments.length - 1].text = segments[segments.length - 1].text.trimEnd();
    if (!segments[segments.length - 1].text) segments.pop();
  }
  return segments;
}

function flattenLatex(latex: string, keepEscaped = false, trimEdges = true): string {
  let s = latex;

  s = s.replace(LATEX_IGNORE_MODIFIER_RE, '{}');

  s = s.replace(/\\!/g, '').replace(/\\(?:[,;: ]|quad\b|qquad\b)/g, ' ');

  s = s.replace(/\\([a-zA-Z]+)/g, (_m, name: string) => {
    const symbol = getOwnRecordValue(LATEX_SYMBOL_MAP, name);
    if (symbol != null) return symbol;
    if (LATEX_FUNCTION_NAMES.has(name)) return name;
    return name;
  });

  const applyScripts = (input: string, marker: '^' | '_', map: Record<string, string>): string => {
    const parenEnds = new Map<number, number>();
    const parenStack: number[] = [];
    for (let i = 0; i < input.length; i += 1) {
      if (input[i] === '(') parenStack.push(i);
      else if (input[i] === ')') {
        const open = parenStack.pop();
        if (open != null) parenEnds.set(open, i);
      }
    }
    let out = '';
    let i = 0;
    while (i < input.length) {
      const ch = input[i];
      if (ch === '\\' && /[{}$%&#_^]/.test(input[i + 1] ?? '')) {
        out += input.slice(i, i + 2);
        i += 2;
        continue;
      }
      if (ch !== marker) {
        out += ch;
        i += 1;
        continue;
      }
      const [arg, consumed] = readScriptArg(input, i + 1, parenEnds);
      if (consumed === 0) {
        out += ch;
        i += 1;
        continue;
      }
      const mapped = mapAllChars(stripLatexGrouping(arg, keepEscaped), map);
      if (mapped != null) out += mapped;
      else out += arg.length === 1 ? `${marker}${arg}` : `${marker}(${arg})`;
      i += 1 + consumed;
    }
    return out;
  };
  s = applyScripts(s, '^', SUPERSCRIPT_MAP);
  s = applyScripts(s, '_', SUBSCRIPT_MAP);

  s = stripLatexGrouping(s, keepEscaped);

  const collapsed = s.replace(/[ \t]+/g, ' ');
  return trimEdges ? collapsed.trim() : collapsed;
}

function stripLatexGrouping(text: string, keepEscaped = false): string {
  return text.replace(/\\([{}$%&#_^])|[{}]/g, (_m, literal: string | undefined) => {
    if (literal === undefined) return '';
    return keepEscaped ? `\\${literal}` : literal;
  });
}

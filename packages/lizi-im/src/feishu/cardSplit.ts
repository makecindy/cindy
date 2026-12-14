export const FEISHU_MARKDOWN_MAX_TABLES = 4;

const BLOCK_CUT_MIN_RATIO = 0.5;

const FENCE_RE = /^(\s*)(`{3,}|~{3,})([\s\S]*)$/;
const TABLE_SEPARATOR_CELL_RE = /^:?-+:?$/;
const AT_TAG_SPAN_RE = /^<at\s+(?:id|user_id)=[^>\r\n]{1,160}>[^<\r\n]{0,128}<\/at>/i;
const MAX_AT_TAG_LENGTH = 320;

interface OpenFence {
  marker: string;
  opener: string;
}

interface TableHead {
  header: string;
  separator: string;
}

interface LineInfo {
  start: number;
  text: string;
  fenceBefore: OpenFence | null;
  tableHead: TableHead | null;
  isTableSeparator: boolean;
}

function matchOpeningFence(line: string): RegExpExecArray | null {
  const match = FENCE_RE.exec(line);
  if (!match) return null;
  return match[2][0] === '`' && match[3].includes('`') ? null : match;
}

function isClosingFence(line: string, open: OpenFence): boolean {
  const match = FENCE_RE.exec(line);
  if (!match) return false;
  const marker = open.marker.trimStart();
  return match[2][0] === marker[0] && match[2].length >= marker.length && match[3].trim() === '';
}

function isTableSeparator(line: string): boolean {
  if (!line.includes('|')) return false;
  const cells = line.trim().split('|');
  if (cells[0].trim() === '') cells.shift();
  if (cells.length > 0 && cells[cells.length - 1].trim() === '') cells.pop();
  return cells.length > 0 && cells.every((cell) => TABLE_SEPARATOR_CELL_RE.test(cell.trim()));
}

function scanLines(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let fence: OpenFence | null = null;
  let table: TableHead | null = null;
  let offset = 0;
  const rawLines = text.split('\n');
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    const info: LineInfo = {
      start: offset,
      text: line,
      fenceBefore: fence,
      tableHead: null,
      isTableSeparator: false,
    };
    if (fence) {
      if (isClosingFence(line, fence)) fence = null;
    } else {
      const open = matchOpeningFence(line);
      if (open) {
        fence = { marker: `${open[1]}${open[2]}`, opener: line };
        table = null;
      } else if (table) {
        if (line.includes('|') && line.trim() !== '') info.tableHead = table;
        else table = null;
      } else if (i > 0 && isTableSeparator(line)) {
        const previous = lines[i - 1];
        if (previous.fenceBefore === null && previous.text.includes('|') && previous.text.trim() !== '') {
          table = { header: previous.text, separator: line };
          info.isTableSeparator = true;
        }
      }
    }
    lines.push(info);
    offset += line.length + 1;
  }
  return lines;
}

export function countMarkdownTables(text: string): number {
  let count = 0;
  for (const line of scanLines(text)) if (line.isTableSeparator) count += 1;
  return count;
}

interface Cut {
  chunk: string;
  rest: string;
}

function cutAtLine(text: string, lines: readonly LineInfo[], k: number): Cut {
  const line = lines[k];
  const before = text.slice(0, line.start);
  let rest = text.slice(line.start);
  if (line.fenceBefore) {
    const head = before.endsWith('\n') ? before.slice(0, -1) : before;
    return {
      chunk: `${head}\n${line.fenceBefore.marker}`,
      rest: `${line.fenceBefore.opener}\n${rest}`,
    };
  }
  const chunk = before.replace(/\s+$/, '');
  if (line.tableHead) {
    rest = `${line.tableHead.header}\n${line.tableHead.separator}\n${rest}`;
  } else {
    rest = rest.replace(/^(?:[ \t]*\n)+/, '');
  }
  return { chunk, rest };
}

function countPipes(text: string, from: number, to: number): number {
  let count = 0;
  for (let i = from; i < to; i++) if (text.charCodeAt(i) === 0x7c) count += 1;
  return count;
}

function snapOutOfAtTag(text: string, at: number): number {
  const windowStart = Math.max(0, at - MAX_AT_TAG_LENGTH);
  let cursor = at - 1;
  while (cursor >= windowStart) {
    const open = text.lastIndexOf('<', cursor);
    if (open < windowStart) break;
    const slice = text.slice(open, Math.min(text.length, open + MAX_AT_TAG_LENGTH));
    const match = AT_TAG_SPAN_RE.exec(slice);
    if (match && open + match[0].length > at) return open;
    cursor = open - 1;
  }
  return at;
}

function cutAtChar(text: string, lines: readonly LineInfo[], p: number): Cut {
  let at = p;
  const code = text.charCodeAt(at);
  if (code >= 0xdc00 && code <= 0xdfff) at -= 1;
  let owner = lines[0];
  for (const line of lines) {
    if (line.start > at) break;
    owner = line;
  }
  const fence = owner.fenceBefore;
  if (fence) {
    const chunk = text.slice(0, at);
    return {
      chunk: `${chunk}${chunk.endsWith('\n') ? '' : '\n'}${fence.marker}`,
      rest: `${fence.opener}\n${text.slice(at)}`,
    };
  }
  at = snapOutOfAtTag(text, at);
  const table = owner.tableHead;
  if (table) {
    if (at === owner.start) {
      return {
        chunk: text.slice(0, at).replace(/\s+$/, ''),
        rest: `${table.header}\n${table.separator}\n${text.slice(at)}`,
      };
    }
    const pipe = text.lastIndexOf('|', at - 1);
    const cellEnd = pipe > owner.start && countPipes(text, owner.start, pipe + 1) >= 2 ? pipe + 1 : at;
    return {
      chunk: text.slice(0, cellEnd),
      rest: `${table.header}\n${table.separator}\n|${text.slice(cellEnd)}`,
    };
  }
  return { chunk: text.slice(0, at), rest: text.slice(at) };
}

function largestFitting(
  count: number,
  cutOf: (index: number) => Cut,
  text: string,
  fits: (chunk: string) => boolean,
): Cut | null {
  let low = 0;
  let high = count - 1;
  let best: Cut | null = null;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const cut = cutOf(middle);
    if (cut.chunk.trim() === '') {
      low = middle + 1;
      continue;
    }
    if (fits(cut.chunk)) {
      if (cut.rest.length < text.length) best = cut;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function canCutBefore(lines: readonly LineInfo[], k: number): boolean {
  const line = lines[k];
  const previous = lines[k - 1];
  if (line.isTableSeparator || previous.isTableSeparator) return false;
  if (line.fenceBefore) {
    if (previous.fenceBefore === null) return false;
    if (isClosingFence(line.text, line.fenceBefore)) return false;
  }
  return true;
}

export function cutMarkdownPrefix(text: string, fits: (chunk: string) => boolean): Cut | null {
  const lines = scanLines(text);
  const lineCuts: number[] = [];
  const blockCuts: number[] = [];
  for (let k = 1; k < lines.length; k++) {
    if (!canCutBefore(lines, k)) continue;
    lineCuts.push(k);
    if (lines[k].fenceBefore === null && lines[k - 1].text.trim() === '') blockCuts.push(k);
  }
  const byLine = largestFitting(lineCuts.length, (i) => cutAtLine(text, lines, lineCuts[i]), text, fits);
  const byBlock = largestFitting(blockCuts.length, (i) => cutAtLine(text, lines, blockCuts[i]), text, fits);
  if (byBlock && (!byLine || byBlock.chunk.length >= byLine.chunk.length * BLOCK_CUT_MIN_RATIO)) {
    return byBlock;
  }
  if (byLine) return byLine;
  return largestFitting(text.length - 1, (i) => cutAtChar(text, lines, i + 1), text, fits);
}

export function splitMarkdownForCards(
  text: string,
  fits: (chunk: string, index: number) => boolean,
): string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.trim() !== '') {
    const index = parts.length;
    if (fits(rest, index)) {
      parts.push(rest);
      break;
    }
    const cut = cutMarkdownPrefix(rest, (chunk) => fits(chunk, index));
    if (!cut) {
      parts.push(rest);
      break;
    }
    parts.push(cut.chunk);
    rest = cut.rest;
  }
  return parts.length > 0 ? parts : [text];
}

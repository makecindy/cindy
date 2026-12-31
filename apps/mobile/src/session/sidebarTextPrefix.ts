import type { MobileMarkdownInline } from './messageMarkdown';

export type TextRunBlock = { inlines: readonly MobileMarkdownInline[] };

const WIDE_CHARACTER = /[\u1100-\u11ff\u2e80-\ua4cf\uac00-\ud7af\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60]/;
const NARROW_CHARACTER_EM = 0.55;
const LATIN_WIDTHS: readonly (readonly [RegExp, number])[] = [
  [/[ ijl.,:;'|!I`]/, 0.25], [/[frt()[\]{}"*/\\-]/, 0.34], [/[mwMW@%]/, 0.82], [/[A-Z]/, 0.65],
];
const ASCII_EMS = Array.from({ length: 128 }, (_, code) =>
  LATIN_WIDTHS.find(([letters]) => letters.test(String.fromCharCode(code)))?.[1] ?? NARROW_CHARACTER_EM);
const PARAGRAPH_GAP_ROWS = 0.5;
const PARAGRAPH_BREAK = '\u2029';
const LONGEST_WORD = 40;

const inlineText = (inline: MobileMarkdownInline) => inline.type === 'image' ? inline.alt : inline.text;
const runText = (blocks: readonly TextRunBlock[]) => blocks.map(block => block.inlines.map(inlineText).join('')).join(PARAGRAPH_BREAK);

const isWide = (character: string) => character > '\u007f' && WIDE_CHARACTER.test(character);
const widthOf = (character: string) => ASCII_EMS[character.charCodeAt(0)] ?? (isWide(character) ? 1 : NARROW_CHARACTER_EM);

function wrapRows(text: string, ems: number) {
  const rows: { row: number; start: number; end: number }[] = [];
  let row = 0;
  let start = 0;
  let filled = 0;
  let breakAt = 0;
  let filledAtBreak = 0;
  const close = (end: number, advance: number) => {
    rows.push({ row, start, end });
    row += advance;
    start = end;
    breakAt = end;
  };
  for (let index = 0; index < text.length; index++) {
    const character = text[index]!;
    if (character === '\n' || character === PARAGRAPH_BREAK) {
      close(index + 1, character === '\n' ? 1 : 1 + PARAGRAPH_GAP_ROWS);
      filled = 0;
      continue;
    }
    const width = widthOf(character);
    if (character !== ' ' && index > start) {
      const previous = text[index - 1]!;
      if (previous === ' ' || previous === '-' || isWide(previous) || isWide(character)) {
        breakAt = index;
        filledAtBreak = filled;
      }
      if (filled + width > ems) {
        const wrapsWord = breakAt > start;
        filled = wrapsWord ? filled - filledAtBreak : 0;
        close(wrapsWord ? breakAt : index, 1);
      }
    }
    filled += width;
  }
  close(text.length, 1);
  return rows;
}

type TextRow = ReturnType<typeof wrapRows>[number];

const rowCount = (rows: readonly TextRow[]) => rows.at(-1)!.row + 1;
const rowAt = (rows: readonly TextRow[], row: number) => rows.find(candidate => row < candidate.row + 1) ?? rows.at(-1)!;

function middleOf(text: string, row: TextRow, ems: number) {
  let end = row.start;
  for (let filled = 0; end < row.end && filled < ems / 2; end++) filled += widthOf(text[end]!);
  return end;
}

export function estimatedRow(blocks: readonly TextRunBlock[], fraction: number, ems: number) {
  const rows = wrapRows(runText(blocks), ems);
  return rowAt(rows, fraction * rowCount(rows)).row + 0.5;
}

type TextBox = { height: number; ems: number };

export function estimatedInside(blocks: readonly TextRunBlock[], inside: number, from: TextBox, to: TextBox) {
  const text = runText(blocks);
  const rows = wrapRows(text, from.ems);
  const nextRows = wrapRows(text, to.ems);
  const row = inside / from.height * rowCount(rows);
  const read = rowAt(rows, row);
  const middle = middleOf(text, read, from.ems);
  const next = nextRows.find(candidate => middle <= candidate.end) ?? nextRows.at(-1)!;
  return (next.row + row - read.row) / rowCount(nextRows) * to.height;
}

export function textThroughRow<Block extends TextRunBlock>(blocks: readonly Block[], row: number, ems: number): Block[] {
  const text = runText(blocks);
  const target = wrapRows(text, ems).reduce((nearest, candidate) =>
    Math.abs(candidate.row + 0.5 - row) < Math.abs(nearest.row + 0.5 - row) ? candidate : nearest);
  let end = middleOf(text, target, ems);
  const breaksAfter = (index: number) => index >= text.length || /\s/.test(text[index]!) || isWide(text[index]!);
  for (let extra = 0; extra < LONGEST_WORD && !breaksAfter(end - 1) && !breaksAfter(end); extra++) end += 1;
  const prefix: Block[] = [];
  let remaining = end;
  for (const block of blocks) {
    if (remaining <= 0) break;
    const inlines: MobileMarkdownInline[] = [];
    for (const inline of block.inlines) {
      if (remaining <= 0) break;
      const { length } = inlineText(inline);
      inlines.push(inline.type === 'text' && length > remaining ? { ...inline, text: inline.text.slice(0, remaining) } : inline);
      remaining -= length;
    }
    prefix.push({ ...block, inlines });
    remaining -= PARAGRAPH_BREAK.length;
  }
  return prefix;
}

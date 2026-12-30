import { describe, expect, it } from 'vitest';

import {
  parseMarkdownTable,
  renderedOffsetToSourceOffset,
  serializeMarkdownTable,
  sourceOffsetToRenderedOffset,
} from '@/components/markdown/markdownTableLivePreview';

describe('markdown table parsing and serialization', () => {
  it('preserves alignment with short delimiters and requires a dash in every cell', () => {
    const header = '| A | B | C |\n';
    const model = parseMarkdownTable(header + '|:-|:-:|--:|');
    expect(model?.aligns).toEqual(['left', 'center', 'right']);
    expect(parseMarkdownTable(header + '|-|:|-|')).toBeNull();
    expect(parseMarkdownTable(header + '|-| |-|')).toBeNull();
  });

  it('stably round-trips a regular GitHub-style table after width normalization', () => {
    const source = [
      '| Name | Status |',
      '| --- | :---: |',
      '| Alpha | ready |',
      '| Beta | blocked |',
    ].join('\n');

    const model = parseMarkdownTable(source);

    expect(model).not.toBeNull();
    const serialized = serializeMarkdownTable(model!);
    expect(serializeMarkdownTable(parseMarkdownTable(serialized)!)).toBe(serialized);
    expect(serialized).toBe(
      [
        '| Name  | Status  |',
        '| ----- | :-----: |',
        '| Alpha | ready   |',
        '| Beta  | blocked |',
      ].join('\n'),
    );
  });

  it.each([0, 1, 2, 3])('preserves unedited source through two saves with %i literal backslashes', (count) => {
    const encoded = 'a' + '\\'.repeat(2 * count + 1) + '|b';
    const source = [
      '| First name | B     |',
      '| ---------- | ----- |',
      '| ' + encoded.padEnd(10) + ' | ready |',
    ].join('\n');
    const first = serializeMarkdownTable(parseMarkdownTable(source)!);
    expect(first).toBe(source);
    const reopened = parseMarkdownTable(first)!;
    expect(reopened.rows[0].map(cell => cell.text)).toEqual([encoded, 'ready']);
    expect(serializeMarkdownTable(reopened)).toBe(source);
  });

  it('serializes edited padded cells from ragged rows', () => {
    const model = parseMarkdownTable(
      [
        '| Name | Status | Owner |',
        '| --- | --- | --- |',
        '| Alpha | ready |',
      ].join('\n'),
    );

    expect(model).not.toBeNull();
    expect(model!.rows[0][2].sourceFrom).toBeUndefined();

    model!.rows[0][2] = { ...model!.rows[0][2], text: 'Lizi' };

    expect(serializeMarkdownTable(model!, model!.sourceWidths)).toBe(
      [
        '| Name    | Status   | Owner   |',
        '| ------- | -------- | ------- |',
        '| Alpha   | ready    | Lizi    |',
      ].join('\n'),
    );
  });

  it('preserves escaped backticks in an unedited table round-trip', () => {
    const source = '| h1 | h2 |\n| --- | --- |\n| \\`literal\\` | tail |';
    const model = parseMarkdownTable(source);

    expect(model?.rows[0][0].text).toBe('\\`literal\\`');
    expect(serializeMarkdownTable(model!)).toContain('\\`literal\\`');
  });

  it('escapes table pipes by preceding backslash parity and preserves adjacent cells', () => {
    const model = parseMarkdownTable('| Name | Status |\n| --- | --- |\n| A | ready |')!;
    const widths = model.sourceWidths;

    for (let slashCount = 0; slashCount <= 6; slashCount++) {
      const slashes = '\\'.repeat(slashCount);
      const escapedCellSlashes = '\\'.repeat(slashCount + (slashCount % 2 === 0 ? 1 : 0));
      model.header[0] = { ...model.header[0], text: `H${slashes}|end` };
      model.rows[0][0] = { ...model.rows[0][0], text: `x${slashes}|end` };

      const serialized = serializeMarkdownTable(model, widths);
      const reparsed = parseMarkdownTable(serialized)!;

      expect(reparsed.header.map((cell) => cell.text)).toEqual([
        `H${escapedCellSlashes}|end`, 'Status',
      ]);
      expect(reparsed.rows[0].map((cell) => cell.text)).toEqual([
        `x${escapedCellSlashes}|end`, 'ready',
      ]);
      expect(serializeMarkdownTable(reparsed, widths)).toBe(serialized);

      const savedAgain = parseMarkdownTable(
        serializeMarkdownTable(reparsed, reparsed.sourceWidths),
      )!;
      expect(savedAgain.header.map((cell) => cell.text)).toEqual([
        `H${escapedCellSlashes}|end`, 'Status',
      ]);
      expect(savedAgain.rows[0].map((cell) => cell.text)).toEqual([
        `x${escapedCellSlashes}|end`, 'ready',
      ]);

      const savedThird = parseMarkdownTable(
        serializeMarkdownTable(savedAgain, savedAgain.sourceWidths),
      )!;
      expect(savedThird.header.map((cell) => cell.text)).toEqual([
        `H${escapedCellSlashes}|end`, 'Status',
      ]);
      expect(savedThird.rows[0].map((cell) => cell.text)).toEqual([
        `x${escapedCellSlashes}|end`, 'ready',
      ]);
    }
  });
});

describe('markdown table inline offset mapping', () => {
  it.each(['\\**literal**', '\\**foo **', '\\**foo\t**'])('maps the real strong span after %s', (prefix) => {
    const source = prefix + ' and **real**';
    const visible = prefix + ' and real';
    expect(sourceOffsetToRenderedOffset(source, source.indexOf('and'), [])).toBe(visible.indexOf('and'));
    expect(sourceOffsetToRenderedOffset(source, source.indexOf('real'), [])).toBe(visible.indexOf('real'));
    expect(renderedOffsetToSourceOffset(source, visible.indexOf('real') + 1, [])).toBe(source.indexOf('real') + 1);
  });

  it('keeps escaped backticks literal and maps them one-to-one', () => {
    const source = '\\`literal\\`';

    expect(sourceOffsetToRenderedOffset(source, source.length, [])).toBe(source.length);
    expect(renderedOffsetToSourceOffset(source, source.length, [])).toBe(source.length);
    expect(sourceOffsetToRenderedOffset(source, 2, [])).toBe(2);
    expect(renderedOffsetToSourceOffset(source, 2, [])).toBe(2);
  });

  it('does not let one escaped backtick consume a later real code span', () => {
    const source = '\\`literal and `real code`';

    expect(sourceOffsetToRenderedOffset(source, source.length, [])).toBe(source.length - 2);
    expect(renderedOffsetToSourceOffset(source, source.length - 2, [])).toBe(source.length - 1);
  });

  it('uses backslash parity outside code and leaves code contents opaque', () => {
    const escaped = '\\\\`code`';
    const code = '`**bold** \\ value`';

    expect(sourceOffsetToRenderedOffset(escaped, escaped.length, [])).toBe(escaped.length - 2);
    expect(renderedOffsetToSourceOffset(escaped, escaped.length - 2, [])).toBe(escaped.length - 1);
    expect(sourceOffsetToRenderedOffset(code, code.length, [])).toBe(code.length - 2);
    expect(renderedOffsetToSourceOffset(code, code.length - 2, [])).toBe(code.length - 1);
  });

  it('maps concealed strong markup between source and rendered offsets', () => {
    const source = '**bold**';

    expect(sourceOffsetToRenderedOffset(source, 0, [])).toBe(0);
    expect(sourceOffsetToRenderedOffset(source, 4, [])).toBe(2);
    expect(sourceOffsetToRenderedOffset(source, 8, [])).toBe(4);

    expect(renderedOffsetToSourceOffset(source, 0, [])).toBe(2);
    expect(renderedOffsetToSourceOffset(source, 2, [])).toBe(4);
    expect(renderedOffsetToSourceOffset(source, 4, [])).toBe(6);
  });

  it('keeps revealed inline markup offsets one-to-one', () => {
    const source = '**bold**';
    const revealRanges = [{ from: 0, to: source.length }];

    expect(sourceOffsetToRenderedOffset(source, 2, revealRanges)).toBe(2);
    expect(sourceOffsetToRenderedOffset(source, 8, revealRanges)).toBe(8);
    expect(renderedOffsetToSourceOffset(source, 2, revealRanges)).toBe(2);
    expect(renderedOffsetToSourceOffset(source, 8, revealRanges)).toBe(8);
  });

  it('maps markdown cell line breaks as one rendered character', () => {
    const source = 'a<br>z';

    expect(sourceOffsetToRenderedOffset(source, 0, [])).toBe(0);
    expect(sourceOffsetToRenderedOffset(source, 5, [])).toBe(2);
    expect(sourceOffsetToRenderedOffset(source, 6, [])).toBe(3);

    expect(renderedOffsetToSourceOffset(source, 0, [])).toBe(0);
    expect(renderedOffsetToSourceOffset(source, 1, [])).toBe(1);
    expect(renderedOffsetToSourceOffset(source, 2, [])).toBe(5);
    expect(renderedOffsetToSourceOffset(source, 3, [])).toBe(6);
  });
});

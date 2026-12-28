import { describe, expect, it } from 'vitest';
import { AnsiTerminalBuffer } from '../terminalBuffer';

const textOf = (buffer: AnsiTerminalBuffer) => buffer.snapshot().lines
  .map((line) => line.spans.map((span) => span.text).join('')).join('\n');

describe('AnsiTerminalBuffer snapshots', () => {
  it('keeps returned spans detached even when the rows did not change', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b[32mok\x1b[0m\ncommand');
    const snapshot = buffer.snapshot();
    Reflect.set(snapshot.lines[0]!.spans[0]!, 'text', 'edited outside');
    Reflect.set(snapshot.lines[0]!.spans[0]!, 'tone', 'red');
    Reflect.set(snapshot.lines[1]!.spans, 'length', 0);
    snapshot.lines.pop();

    expect(buffer.snapshot().lines[0]!.spans).toMatchObject([{ text: 'ok', tone: 'green' }]);
    expect(textOf(buffer)).toBe('ok\ncommand');
    expect(buffer.plainText()).toBe('ok\ncommand');
  });

  it('rejects outside writes to a returned row so a row shared with later snapshots stays accurate', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b[32mok\x1b[0m\ncommand');
    const snapshot = buffer.snapshot();

    expect(Reflect.set(snapshot.lines[0]!.spans[0]!, 'text', 'edited outside')).toBe(false);
    expect(Reflect.set(snapshot.lines[0]!.spans[0]!, 'tone', 'red')).toBe(false);
    expect(Reflect.set(snapshot.lines[1]!.spans, 'length', 0)).toBe(false);
    expect(buffer.snapshot().lines[0]).toBe(snapshot.lines[0]);
    expect(buffer.snapshot().lines[0]!.spans).toMatchObject([{ text: 'ok', tone: 'green' }]);
    expect(textOf(buffer)).toBe('ok\ncommand');
  });

  it('hands out the same row object across snapshots while the row is unchanged', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('plain\n\x1b[1;31;4mstyled\x1b[0m dim\nlast');
    const first = buffer.snapshot();
    buffer.append('\nnext');
    const second = buffer.snapshot();

    expect(second.lines.map((line) => line.spans.map((span) => span.text).join(''))).toEqual([
      'plain',
      'styled dim',
      'last',
      'next',
    ]);
    expect(second.lines[0]).toBe(first.lines[0]);
    expect(second.lines[1]).toBe(first.lines[1]);
    expect(second.lines[2]).toBe(first.lines[2]);
    expect(second.lines[3]).not.toBe(first.lines[0]);
    expect(second.lines[0]!.spans[0]).toBe(first.lines[0]!.spans[0]);
  });

  it('hands out a new row object only for the rows whose content changed', () => {
    const buffer = new AnsiTerminalBuffer({ cols: 8 });
    buffer.append('one\ntwo\nthree');
    const first = buffer.snapshot();
    buffer.append('\x1b[2A\r\x1b[31mX\x1b[0m');
    const edited = buffer.snapshot();

    expect(textOf(buffer)).toBe('Xne\ntwo\nthree');
    expect(edited.lines[0]).not.toBe(first.lines[0]);
    expect(edited.lines[0]!.spans).toMatchObject([{ text: 'X', tone: 'red' }, { text: 'ne' }]);
    expect(edited.lines[1]).toBe(first.lines[1]);
    expect(edited.lines[2]).toBe(first.lines[2]);

    buffer.setCols(4);
    const reflowed = buffer.snapshot();

    expect(textOf(buffer)).toBe('Xne\ntwo\nthre\ne');
    expect(reflowed.lines).toHaveLength(4);
    expect(reflowed.lines[0]).toBe(edited.lines[0]);
    expect(reflowed.lines[1]).toBe(edited.lines[1]);
    expect(reflowed.lines[2]).not.toBe(edited.lines[2]);
    expect(reflowed.lines[3]).not.toBe(edited.lines[2]);

    const trimmed = new AnsiTerminalBuffer({ maxLines: 20, maxChars: 4096, maxLineCells: 256 });
    trimmed.append('a'.repeat(240));
    const beforeTrim = trimmed.snapshot();
    trimmed.append('b'.repeat(80));
    const afterTrim = trimmed.snapshot();

    expect(textOf(trimmed)).toBe('a'.repeat(176) + 'b'.repeat(80));
    expect(afterTrim.lines[0]).not.toBe(beforeTrim.lines[0]);
    trimmed.clear();
    expect(trimmed.snapshot().lines[0]).not.toBe(afterTrim.lines[0]);
    expect(trimmed.snapshot().lines[0]!.spans).toEqual([]);
  });

  it('projects older-row edits, wide glyph repair, reflow and clear after earlier snapshots', () => {
    const buffer = new AnsiTerminalBuffer({ cols: 8 });
    buffer.append('A中文B\nbottom');
    expect(textOf(buffer)).toBe('A中文B\nbottom');

    buffer.append('\x1b[A\x1b[3G\x1b[31mX\x1b[0m');
    expect(textOf(buffer)).toBe('A X文B\nbottom');
    expect(buffer.snapshot().lines[0]!.spans).toMatchObject([
      { text: 'A ', tone: 'default' }, { text: 'X', tone: 'red' }, { text: '文B', tone: 'default' },
    ]);

    buffer.append('\r\x1b[1P\x1b[1@W');
    expect(textOf(buffer)).toBe('W X文B\nbottom');
    buffer.append('\r\x1b[2X');
    expect(textOf(buffer)).toBe('  X文B\nbottom');
    buffer.setCols(4);
    expect(textOf(buffer)).toBe('  X\n文B\nbott\nom');
    buffer.append('\r\x1b[1K\x1b[0J');
    expect(textOf(buffer)).toBe('');
    buffer.resetAll();
    expect(buffer.snapshot()).toMatchObject({ lines: [{ spans: [] }], truncated: false, droppedLines: 0 });
  });

  it('keeps cached rows accurate when character and line limits trim the scrollback', () => {
    const buffer = new AnsiTerminalBuffer({ maxLines: 20, maxChars: 4096, maxLineCells: 256 });
    buffer.append('a'.repeat(240));
    expect(textOf(buffer)).toBe('a'.repeat(240));
    buffer.append('b'.repeat(80));
    expect(textOf(buffer)).toBe('a'.repeat(176) + 'b'.repeat(80));
    expect(buffer.snapshot().truncated).toBe(true);

    for (let step = 0; step < 30; step += 1) {
      const previous = buffer.snapshot();
      buffer.append('\n' + step);
      expect(textOf(buffer)).toBe(buffer.plainText());
      expect(previous.lines.length).toBeLessThanOrEqual(20);
    }
    expect(buffer.snapshot().droppedLines).toBe(11);
  });
});

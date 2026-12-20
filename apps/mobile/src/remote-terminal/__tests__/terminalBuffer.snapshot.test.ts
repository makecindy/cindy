import { describe, expect, it } from 'vitest';
import { AnsiTerminalBuffer } from '../terminalBuffer';

const textOf = (buffer: AnsiTerminalBuffer) => buffer.snapshot().lines
  .map((line) => line.spans.map((span) => span.text).join('')).join('\n');

describe('AnsiTerminalBuffer snapshots', () => {
  it('keeps returned spans detached even when the rows did not change', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b[32mok\x1b[0m\ncommand');
    const snapshot = buffer.snapshot();
    snapshot.lines[0]!.spans[0]!.text = 'edited outside';
    snapshot.lines[0]!.spans[0]!.tone = 'red';
    snapshot.lines[1]!.spans.length = 0;
    snapshot.lines.pop();

    expect(buffer.snapshot().lines[0]!.spans).toMatchObject([{ text: 'ok', tone: 'green' }]);
    expect(textOf(buffer)).toBe('ok\ncommand');
    expect(buffer.plainText()).toBe('ok\ncommand');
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

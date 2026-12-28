import { describe, expect, it } from 'vitest';

import { AnsiTerminalBuffer } from '../terminalBuffer';

function render(output: string, cols = 80): string {
  const buffer = new AnsiTerminalBuffer({ cols });
  buffer.append(output);
  return buffer.plainText();
}

describe('AnsiTerminalBuffer zero-width characters', () => {
  it('erases a decomposed accented letter with one shell backspace', () => {
    expect(render('cafe\u0301\b \b!')).toBe('caf!');
  });

  it('keeps a decomposed macOS file name on one row when it fits the screen', () => {
    const name = 're\u0301sume\u0301.txt';
    expect(render(name, 10)).toBe(name);
    expect(render(`${name}!`, 10)).toBe(`${name}\n!`);
  });

  it('counts a decomposed Hangul syllable as one wide character', () => {
    const name = '한글'.normalize('NFD');
    expect(render(name, 4)).toBe(name);
    expect(render(`${name}\x1b[3GX`, 80)).toBe(`${'한'.normalize('NFD')}X `);
  });

  it('attaches an emoji variation selector without taking a column', () => {
    expect(render('⚠\ufe0f ok\x1b[3GOK')).toBe('⚠\ufe0f OK');
  });

  it('replaces the whole combined character when its column is overwritten', () => {
    expect(render('e\u0301x\rab')).toBe('ab');
  });

  it('keeps combined characters together when the screen width changes', () => {
    const buffer = new AnsiTerminalBuffer({ cols: 8 });
    buffer.append('abe\u0301cd');
    buffer.setCols(3);
    expect(buffer.plainText()).toBe('abe\u0301\ncd');
  });

  it('refreshes a row already shown when its accent arrives in the next chunk', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('cafe');
    const before = buffer.snapshot().lines[0];
    buffer.append('\u0301');
    const after = buffer.snapshot().lines[0];
    expect(before?.spans[0]?.text).toBe('cafe');
    expect(after?.spans[0]?.text).toBe('cafe\u0301');
  });

  it('ignores a combining mark with nothing before it and bounds long runs of marks', () => {
    expect(render('\u0301a')).toBe('a');
    const buffer = new AnsiTerminalBuffer({ maxChars: 4096 });
    buffer.append('important-line-1\r\nimportant-line-2\r\nprompt$ a');
    buffer.append('\u0301'.repeat(9000));
    const text = buffer.plainText();
    expect(text.startsWith('important-line-1\nimportant-line-2\nprompt$ a')).toBe(true);
    expect(text.endsWith('\u0301')).toBe(true);
    expect(text.length).toBeLessThanOrEqual('important-line-1\nimportant-line-2\nprompt$ a'.length + 32);
    expect(buffer.snapshot()).toMatchObject({ truncated: false, droppedLines: 0 });
    buffer.append('\r\nnext');
    expect(buffer.plainText().endsWith('next')).toBe(true);
  });

  it('keeps one cell bounded when a huge run of marks arrives in a single append', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('keep\r\na');
    buffer.append('\u0301'.repeat(2_000_000));
    const text = buffer.plainText();
    expect(text.startsWith('keep\na')).toBe(true);
    expect(text).toContain('\u0301');
    expect(text.length).toBeLessThanOrEqual(64);
    expect(buffer.snapshot()).toMatchObject({ truncated: false, droppedLines: 0 });
    expect(buffer.snapshot().lines[1]?.spans[0]?.text).toBe(text.split('\n')[1]);
  });
});

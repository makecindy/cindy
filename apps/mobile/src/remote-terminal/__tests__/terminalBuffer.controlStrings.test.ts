import { describe, expect, it } from 'vitest';

import { AnsiTerminalBuffer } from '../terminalBuffer';

function render(...chunks: string[]): string {
  const buffer = new AnsiTerminalBuffer({ cols: 80 });
  for (const chunk of chunks) buffer.append(chunk);
  return buffer.plainText();
}

describe('AnsiTerminalBuffer control strings', () => {
  it('continues a split color sequence after reconnecting to the same terminal', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b[31');
    buffer.resetInputMode();
    buffer.append('mred');
    expect(buffer.snapshot().lines[0]?.spans).toMatchObject([{ text: 'red', tone: 'red' }]);
  });

  it.each([
    ['prefix', '\x1b', ']0;title\x07'],
    ['title', '\x1b]0;ti', 'tle\x07'],
  ])('keeps an OSC title hidden across a reconnect during its %s', (_, before, after) => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('a' + before);
    buffer.resetInputMode();
    buffer.append(after + 'b');
    expect(buffer.plainText()).toBe('ab');
  });

  it('forgets the previous paste mode but completes a pending mode change after reconnect', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b[?2004h\x1b[?2004');
    expect(buffer.bracketedPaste).toBe(true);
    buffer.resetInputMode();
    expect(buffer.bracketedPaste).toBe(false);
    buffer.append('h');
    expect(buffer.bracketedPaste).toBe(true);
    expect(buffer.plainText()).toBe('');
  });

  it('preserves pending colors and hidden titles when clearing the display', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('before\x1b[31');
    buffer.clear();
    buffer.append('mred');
    expect(buffer.snapshot().lines[0]?.spans).toMatchObject([{ text: 'red', tone: 'red' }]);
    buffer.append('\x1b]0;ti');
    buffer.clear();
    buffer.append('tle\x07after');
    expect(buffer.plainText()).toBe('after');
  });

  it('discards a pending color sequence on resetAll', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b[31');
    buffer.resetAll();
    buffer.append('mred');
    expect(buffer.snapshot().lines[0]?.spans).toMatchObject([{ text: 'mred', tone: 'default' }]);
  });

  it('distinguishes a screen clear from a terminal reset when tracking paste mode', () => {
    const buffer = new AnsiTerminalBuffer();
    for (const reset of ['\x1bc', '\x1b[!p', '\x1b[?2004;1l']) {
      buffer.append('\x1b[2004h\x1b[?12004h');
      expect(buffer.bracketedPaste).toBe(false);
      buffer.append('\x1b[?2004h\x1b[2J');
      expect(buffer.bracketedPaste).toBe(true);
      buffer.append(reset);
      expect(buffer.bracketedPaste).toBe(false);
    }
  });

  it('hides the terminal queries sent by vim and fish at startup', () => {
    expect(render('\x1bPzz\x1b\\~ file')).toBe('~ file');
    expect(render('\x1b[>0q\x1bP+q696e646e\x1b\\\x1b[c$ ')).toBe('$ ');
  });

  it.each([
    ['SOS', '\x1bXnote\x1b\\'],
    ['PM', '\x1b^note\x1b\\'],
    ['APC', '\x1b_Ga=q,i=1;AAAA\x1b\\'],
  ])('hides %s payloads', (_name, sequence) => {
    expect(render(`a${sequence}b`)).toBe('ab');
  });

  it('hides a control string at every possible chunk boundary', () => {
    for (const sequence of ['\x1bP+q696e\x1b\\', '\x1b]0;title\x07', '\x1b]0;title\x1b\\']) {
      const output = `a${sequence}b`;
      for (let cut = 1; cut < output.length; cut += 1) {
        expect(render(output.slice(0, cut), output.slice(cut))).toBe('ab');
      }
    }
  });

  it('hides a long hyperlink target split across output chunks and keeps its label', () => {
    const url = `https://example.com/${'path/'.repeat(120)}`;
    const output = `see \x1b]8;;${url}\x1b\\docs\x1b]8;;\x1b\\ now`;
    expect(render(output.slice(0, 400), output.slice(400))).toBe('see docs now');
  });

  it('keeps BEL inside a DCS payload and resumes text after a cancelled string', () => {
    expect(render('a\x1bPq\x07hidden\x1b\\b')).toBe('ab');
    expect(render('a\x1bPhidden\x18b')).toBe('ab');
    expect(render('a\x1b]0;hidden\x1ab')).toBe('ab');
  });

  it('applies an escape sequence that interrupts an unfinished string', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1b]0;unfinished\x1b[31mred');
    expect(buffer.snapshot().lines[0]?.spans).toMatchObject([{ text: 'red', tone: 'red' }]);
  });

  it('shows new output after a reset during an unfinished string', () => {
    const buffer = new AnsiTerminalBuffer();
    buffer.append('\x1bPunfinished');
    buffer.resetAll();
    buffer.append('ready');
    expect(buffer.plainText()).toBe('ready');
  });
});

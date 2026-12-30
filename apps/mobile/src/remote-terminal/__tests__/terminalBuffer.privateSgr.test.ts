import { describe, expect, it } from 'vitest';

import { AnsiTerminalBuffer } from '../terminalBuffer';

function firstLineSpans(output: string) {
  const buffer = new AnsiTerminalBuffer({ cols: 80 });
  buffer.append(output);
  return buffer.snapshot().lines[0]?.spans;
}

describe('AnsiTerminalBuffer private sequences ending in m', () => {
  it('keeps the fish prompt unstyled when the shell enables extended key reporting', () => {
    expect(firstLineSpans('\x1b[?2004h\x1b[>4;1m\x1b=$ ls')).toEqual([
      expect.objectContaining({ text: '$ ls', bold: false, dim: false }),
    ]);
  });

  it('keeps vim text undimmed when it enables extended key reporting', () => {
    expect(firstLineSpans('\x1b[>4;2mhello')).toEqual([
      expect.objectContaining({ text: 'hello', bold: false, dim: false }),
    ]);
  });

  it('keeps the current text style when key reporting is turned off or queried', () => {
    expect(firstLineSpans('\x1b[1;32m\x1b[>4;0m\x1b[>4;m\x1b[?4mok')).toEqual([
      expect.objectContaining({ text: 'ok', tone: 'green', bold: true, underline: false }),
    ]);
  });

  it('still applies ordinary styles, resets, and colon-separated parameters', () => {
    expect(firstLineSpans('\x1b[1;31ma\x1b[mb\x1b[4:3mc')).toEqual([
      expect.objectContaining({ text: 'a', tone: 'red', bold: true }),
      expect.objectContaining({ text: 'b', tone: 'default', bold: false }),
      expect.objectContaining({ text: 'c', underline: true }),
    ]);
  });
});

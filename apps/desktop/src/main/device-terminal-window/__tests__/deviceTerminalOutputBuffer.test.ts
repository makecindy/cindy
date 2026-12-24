import { describe, expect, it } from 'vitest';

import { DeviceTerminalOutputBuffer, filterTerminalReplay } from '../deviceTerminalOutputBuffer';

describe('terminal replay filtering', () => {
  it('strips terminal query and response-triggering sequences', () => {
    const input = [
      'a',
      '\u001b[c',
      '\u001b[6n',
      '\u001b[?2026$p',
      '\u001b[>q',
      '\u001b[>0q',
      '\u001b]11;?\u0007',
      '\u001b]4;0;?\u001b\\',
      '\u001b]10;?\u001b\\',
      '\u001b]52;c;YWJj\u0007',
      '\u001bP1$r\u001b\\',
      '\u001b_apc\u001b\\',
      '\u001b^pm\u001b\\',
      '\u001bXsos\u001b\\',
      '\u001bZ',
      'b',
    ].join('');
    expect(filterTerminalReplay(input)).toBe('ab');
  });

  it('keeps normal output, styling, cursor, title, hyperlink and paste sequences', () => {
    const input = [
      'hello ',
      '\u001b[31mred\u001b[0m',
      '\u001b[2J\u001b[H',
      '\u001b[?25l',
      '\u001b[?25h',
      '\u001b]0;title\u0007',
      '\u001b]2;title\u001b\\',
      '\u001b]8;;https://example.com\u0007link\u001b]8;;\u0007',
      '\u001b[200~paste\u001b[201~',
      '\u001b]777;CINDY_TMUX_MISSING\u0007',
    ].join('');
    expect(filterTerminalReplay(input)).toBe(input);
  });

  it('drops an unterminated trailing sequence', () => {
    expect(filterTerminalReplay('tail\u001b[6')).toBe('tail');
    expect(filterTerminalReplay('tail\u001b]11;?')).toBe('tail');
    expect(filterTerminalReplay('tail\u001bPdcs')).toBe('tail');
    expect(filterTerminalReplay('tail\u001b')).toBe('tail');
  });

  it('filters sequences split across buffered chunks', () => {
    const buffer = new DeviceTerminalOutputBuffer(1024);
    buffer.append('before');
    buffer.append('\u001b]11');
    buffer.append(';?\u0007middle');
    buffer.append('\u001b[6');
    buffer.append('nafter');
    expect(buffer.snapshot()).toBe('beforemiddleafter');
  });

  it('preserves the tmux missing marker and strips OSC 52 from replay', () => {
    const buffer = new DeviceTerminalOutputBuffer(1024);
    buffer.append('\u001b]777;CINDY_TMUX_MISSING\u0007');
    buffer.append('visible');
    buffer.append('\u001b]52;c;ZGF0YQ==\u0007');
    expect(buffer.snapshot()).toBe('\u001b]777;CINDY_TMUX_MISSING\u0007visible');
  });
});

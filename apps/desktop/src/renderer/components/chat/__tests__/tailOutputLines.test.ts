import { describe, expect, it } from 'vitest';

import { tailOutputLines } from '../AgentTaskLiveDetails';

const ESC = '\u001b';
const BEL = '\u0007';
const link = (url: string, label: string, end: string) =>
  `${ESC}]8;;${url}${end}${label}${ESC}]8;;${end}`;

describe('tailOutputLines', () => {
  it.each([
    ['ST', `${ESC}\\`],
    ['BEL', BEL],
  ])('keeps everything around terminal hyperlinks closed with %s', (_name, end) => {
    const text = [
      `see ${link('https://a.test/1', 'first report', end)} for details`,
      '2 tests failed',
      `then ${link('https://a.test/2', 'second report', end)} done`,
    ].join('\n');

    expect(tailOutputLines(text)).toEqual([
      'see first report for details',
      '2 tests failed',
      'then second report done',
    ]);
  });

  it('keeps output after an unterminated title sequence', () => {
    const text = `${ESC}]0;cut\nstep one\n${link('https://a.test', 'log', BEL)}`;
    const lines = tailOutputLines(text);

    expect(lines).toContain('step one');
    expect(lines.at(-1)).toBe('log');
  });
});

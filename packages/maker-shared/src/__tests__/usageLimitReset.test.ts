import { execFileSync } from 'node:child_process';

import { describe, expect, it } from 'vitest';

import { parseChineseTimeOfDayResetAt } from '../usageLimitReset.js';

const NOW = Date.parse('2026-01-24T10:00:00.000Z');
const MODULE_URL = new URL('../usageLimitReset.ts', import.meta.url).href;
const FILLER = '服务繁忙。';

const parse = (text: string) => {
  const resetAt = parseChineseTimeOfDayResetAt(text, NOW);
  return resetAt === null ? null : new Date(resetAt).toISOString();
};

function parseInBoundedProcess(texts: string[]): Array<number | null> {
  const script = `
    import { readFileSync } from 'node:fs';
    import { parseChineseTimeOfDayResetAt } from ${JSON.stringify(MODULE_URL)};
    const texts = JSON.parse(readFileSync(0, 'utf8'));
    process.stdout.write(JSON.stringify(texts.map((text) => parseChineseTimeOfDayResetAt(text, ${NOW}))));
  `;
  return JSON.parse(execFileSync(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings', '--input-type=module', '--eval', script],
    { input: JSON.stringify(texts), encoding: 'utf8', timeout: 10_000, killSignal: 'SIGKILL' },
  ));
}

describe('parseChineseTimeOfDayResetAt', () => {
  it.each([
    ['America/Argentina/Ushuaia 18:58 后可重试', '2026-01-24T21:58:00.000Z'],
    ['UTC/GMT 18:58 后可重试', '2026-01-24T18:58:00.000Z'],
    ['北京时间/Asia/Shanghai 18:58 后可重试', '2026-01-24T10:58:00.000Z'],
    ['Asia/Shanghai9点 5 分后可重试', '2026-01-25T01:05:00.000Z'],
    ['Asia/Shanghai2026年1月26日 9:05 后可重试', '2026-01-26T01:05:00.000Z'],
    ['2026-01-26Asia/Shanghai 9:05 后可重试', '2026-01-26T01:05:00.000Z'],
    ['2026-01-26TAsia/Shanghai 9:05 后可重试', '2026-01-26T01:05:00.000Z'],
    ['/v1/chat/completions，18:58 后（UTC） 可以 重试', null],
    ['1月26日 v1/chat/completions/x 18:58 后可重试（UTC）', null],
    ['Asia/ShanghaiGMT+08:00 18:58 后可重试', null],
  ])('reads %s', (text, expected) => {
    expect(parse(text)).toBe(expected);
  });

  it('finishes on long texts and still reads the time that follows them', () => {
    const units = ['segment/', 'UTC+8', 'UTC ', '(a)', '1', ' ', '/', '请求', 'word', '1-1T', '10:30后(', '10点5 ', 'Asia/ShanghaiUTC+8北京时间'];
    const texts = units.flatMap((unit) => {
      const long = unit.repeat(Math.ceil(6000 / unit.length));
      return [`请求过于频繁 ${long}`, `10:30后${long}`, `10点5${long}`, `请求过于频繁 ${long} x。UTC 18:58 后可重试`];
    });
    const results = parseInBoundedProcess(texts);
    expect(results).toHaveLength(texts.length);
    expect(results.filter((_, index) => index % 4 === 3))
      .toEqual(units.map(() => Date.parse('2026-01-24T18:58:00.000Z')));
  }, 20_000);

  it('reads the time from either end of a very long message', () => {
    const filler = FILLER.repeat(4000);
    expect(parse(`明天 UTC 18:58 后可重试。${filler}`)).toBe('2026-01-25T18:58:00.000Z');
    expect(parse(`${filler}明天 UTC 18:58 后可重试`)).toBe('2026-01-25T18:58:00.000Z');
  });

  it('never reads a time whose date or time zone was cut off', () => {
    const phrase = '2026年1月26日 UTC 18:58 后可重试（UTC）';
    const filler = FILLER.repeat(4000);
    const readings = new Set(Array.from({ length: 300 }, (_, offset) => [
      parse(`${filler}${phrase}。${filler.slice(0, 3900 + offset)}`),
      parse(`${filler.slice(0, 3700 + offset)}${phrase}。${filler}`),
    ]).flat());
    expect([...readings].sort()).toEqual(['2026-01-26T18:58:00.000Z', null].sort());
  });
});

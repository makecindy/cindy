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

  it('finishes on huge texts with the time or an unknown result', () => {
    const units = ['segment/', 'UTC+8', 'UTC ', '(a)', '10:30后(', '1-1T', ' ', '，', 'a+'];
    const texts = units.map((unit) => `${unit.repeat(Math.ceil(200_000 / unit.length))} x。UTC 18:58 后可重试`);
    const expected = Date.parse('2026-01-24T18:58:00.000Z');
    for (const result of parseInBoundedProcess(texts)) expect([expected, null]).toContain(result);
  }, 20_000);

  it.each<[string, (gap: string) => string, string | null]>([
    ['a date', (gap) => `2026年1月26日${gap}UTC 18:58 后可重试`, '2026-01-26T18:58:00.000Z'],
    ['a relative day', (gap) => `明天${gap}的${gap}UTC${gap}18:58 后可重试`, '2026-01-25T18:58:00.000Z'],
    ['an offset with spaces', (gap) => `明天${gap}UTC${gap}+${gap}8${gap}18:58 后可重试`, '2026-01-25T10:58:00.000Z'],
    ['a past day', (gap) => `昨天${gap}UTC 18:58 后可重试`, null],
    ['an unsupported week', (gap) => `下周${gap}UTC 18:58 后可重试`, null],
    ['an unsupported day part', (gap) => `凌晨${gap}，${gap}UTC 5:58 后可重试`, null],
    ['a conflicting leading zone', (gap) => `Asia/Tokyo${gap}UTC 18:58 后可重试`, null],
    ['a conflicting trailing zone', (gap) => `UTC 18:58 后可重试${gap}（Asia/Tokyo）`, null],
    ['a distant negation', (gap) => `UTC 18:58 后${gap}不再${gap}重试`, null],
    ['a distant direction', (gap) => `UTC 18:58${gap}前${gap}不再${gap}请求`, '2026-01-24T18:58:00.000Z'],
    ['repeated separators', (gap) => `明天，${gap}，UTC 18:58 后可重试`, '2026-01-24T18:58:00.000Z'],
    ['a chain of zones', (gap) => `Asia/Tokyo ${`UTC、${gap.slice(0, 40)}`.repeat(60)}18:58 后可重试`, null],
    ['long parentheses', (gap) => `（编号${gap}说明${gap}）UTC 18:58 后可重试`, null],
    ['parentheses around another time', (gap) => `UTC 12:00 后（见${gap}UTC 18:58 后可重试）重试`, null],
  ])('reads %s across long gaps the same way as in a short text', (_, build, expected) => {
    expect(parse(build(' '))).toBe(expected);
    for (const size of [300, 3900, 4100, 9000]) {
      const text = build(' '.repeat(size));
      for (const filler of ['服务繁忙。', 'please slow down, ', '，', '{"id":429},']) {
        const long = filler.repeat(Math.ceil(8200 / filler.length));
        expect([`${long}见${text}`, `${text}\n见${long}`, `${long}见${text}\n见${long}`].map(parse))
          .toEqual([expected, expected, expected]);
      }
    }
  });

  it('keeps the first usable time wherever it is in a very long text', () => {
    const filler = FILLER.repeat(2000);
    expect(parse(`${filler}UTC 12:00 后可重试。${filler}UTC 18:58 后可重试。${filler}`))
      .toBe('2026-01-24T12:00:00.000Z');
  });

  it('reports an unknown time when a very long text cannot be simplified enough', () => {
    expect(parse(`${'UTC '.repeat(3000)}18:58 后可重试`)).toBeNull();
  });
});

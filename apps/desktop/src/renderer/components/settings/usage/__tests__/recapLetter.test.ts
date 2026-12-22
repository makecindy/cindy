import { describe, expect, it } from 'vitest';
import {
  LETTER_MS,
  buildYearLetter,
  letterPersona,
  type LetterWords,
} from '../recapLetter';
import { buildYearRecaps, recapScenes, sceneDuration, type YearRecap } from '../yearRecap';
import { prepareYearRecap, storyFrames, storyWords } from '../recapStory';

const words: LetterWords = {
  letterTitle: 'A few words',
  letterSign: '— Cindy',
  letterPresence: '{days} here',
  letterPeak: 'peak {date}',
  letterThanks: 'thanks',
  letterClosing: 'closing',
  letterFirst: 'K1',
  letterFirstDesc: 'D1',
  letterFree: 'K2',
  letterFreeDesc: 'D2 {days}',
  letterSteady: 'K3',
  letterSteadyDesc: 'D3',
  letterCompanion: 'K4',
  letterCompanionDesc: 'D4 {days}',
  letterExplorer: 'K5',
  letterExplorerDesc: 'D5 {models}',
  letterEveryday: 'K6',
  letterEverydayDesc: 'D6',
};

const iso = (i: number) => new Date(Date.UTC(2026, 2, 1 + i)).toISOString().slice(0, 10);

function summary(days: number, streak: number, models: number): Parameters<typeof buildYearLetter>[0] {
  return {
    days: Array.from({ length: days }, (_, i) => ({ day: iso(i), tokens: 1, ordinal: i })),
    streak: { start: iso(0), end: iso(streak - 1), length: streak },
    peak: { day: iso(7), tokens: 9 },
    story: { models: Array.from({ length: models }, (_, i) => ({ name: 'M' + i, tokens: 1 })) } as YearRecap['story'],
  };
}

describe('Cindy year letter', () => {
  it.each([
    [1, 1, 1, 'first'],
    [7, 7, 1, 'free'],
    [8, 7, 1, 'everyday'],
    [20, 14, 2, 'steady'],
    [20, 13, 4, 'everyday'],
    [60, 3, 8, 'companion'],
    [10, 2, 5, 'explorer'],
    [10, 2, 4, 'everyday'],
  ] as const)('gives %i days, a %i-day streak, and %i models the %s keyword', (days, streak, models, persona) => {
    expect(letterPersona(summary(days, streak, models))).toBe(persona);
  });

  it('fills the letter from plain day counts and the peak date only', () => {
    const letter = buildYearLetter(summary(1, 1, 1), words, 'en');
    expect(letter).toEqual({
      title: 'A few words',
      keyword: 'K1',
      description: 'D1',
      lines: ['1 day here', 'peak Mar 8', 'thanks'],
      closing: 'closing',
      sign: '— Cindy',
    });
    expect(buildYearLetter(summary(5, 5, 2), words, 'en')).toMatchObject({
      keyword: 'K2',
      description: 'D2 5 days',
      lines: ['5 days here', 'peak Mar 8', 'thanks'],
    });
    expect(buildYearLetter(summary(10, 2, 5), words, 'en')).toMatchObject({
      keyword: 'K5',
      description: 'D5 5',
    });
    expect(buildYearLetter(summary(60, 3, 8), words, 'en')).toMatchObject({
      keyword: 'K4',
      description: 'D4 60 days',
    });
  });

  it('formats days and dates in the reader language and leaves no identifiers in the copy', () => {
    const zh = buildYearLetter(summary(3, 3, 1), { ...words, letterPresence: '{days}' }, 'zh-CN');
    expect(zh.lines[0]).toBe('3 天');
    expect(zh.lines[1]).toBe('peak 3月8日');
    const source = summary(10, 2, 5);
    source.story!.models[0].name = 'user@example.test';
    const letter = buildYearLetter(source, { ...words, letterExplorerDesc: '{models} kinds' }, 'en');
    expect(letter.description).toBe('5 kinds');
    expect(JSON.stringify(letter)).not.toContain('user@example.test');
  });

  it('places the letter before the poster and keeps it inside the recap budget', () => {
    const dayCount = 120;
    const modelDaily = Array.from({ length: dayCount }, (_, i) => ({
      day: iso(i),
      model: i % 2 ? 'Alpha' : 'Beta',
      modelLabel: i % 2 ? 'Alpha' : 'Beta',
      tokens: 100 + i,
      agentKind: i % 4 < 2 ? ('codex' as const) : ('claude-code' as const),
      cacheReadTokens: 0,
    }));
    const history = {
      todayKey: iso(dayCount - 1),
      days: modelDaily.map(({ day, tokens }) => ({
        day,
        tokens,
        money: { amount: 0, currency: 'USD' as const, kind: 'actual-cost' as const, approximate: false },
      })),
      modelDaily,
    };
    const [data] = buildYearRecaps(history);
    const year = prepareYearRecap(data, history);
    const base = recapScenes(year, 'en', {
      title: 'year',
      first: 'start',
      active: 'active',
      cache: 'cache',
      streak: 'streak',
      peak: 'peak',
    });
    const frames = storyFrames({ ...year, story: year.story }, base, storyWords(String), 'en');
    const kinds = frames.map((frame) => frame.chapter?.kind);
    expect(kinds).toEqual([
      'intro',
      'models',
      'timeline',
      'engines',
      'pair',
      'letter',
      'end',
    ]);
    const letter = frames.find((frame) => frame.chapter?.kind === 'letter')!;
    expect(letter.letter).toBeDefined();
    expect(letter.title).toBe(letter.letter!.title);
    expect(letter.value).toBe(letter.letter!.keyword);
    expect(sceneDuration(letter)).toBe(LETTER_MS);
    expect(frames.reduce((sum, frame) => sum + sceneDuration(frame), 0)).toBeLessThanOrEqual(52000);
  });

  it('still writes a letter when model detail is missing and keeps the poster last', () => {
    const [data] = buildYearRecaps({
      todayKey: '2026-12-20',
      days: Array.from({ length: 12 }, (_, i) => ({
        day: iso(i),
        tokens: 10,
        money: { amount: 0, currency: 'USD' as const, kind: 'actual-cost' as const, approximate: false },
      })),
    });
    const base = recapScenes(data, 'en', {
      title: 'year',
      first: 'start',
      active: 'active',
      cache: 'cache',
      streak: 'streak',
      peak: 'peak',
    });
    const frames = storyFrames({ ...data, desk: undefined }, base, storyWords(String), 'en');
    expect(frames.map((frame) => frame.chapter?.kind)).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      'letter',
      undefined,
    ]);
    expect(frames.at(-1)?.chapter).toBeUndefined();
    expect(frames.at(-1)).toEqual(base[4]);
  });
});

import { describe, expect, it } from 'vitest';
import {
  analyzeYear,
  currentConnections,
  cursorPosition,
  seekPeriod,
  storyFrames,
  storyWords,
} from '../recapStory';
import { buildYearRecaps, recapScenes } from '../yearRecap';
import type { ProvidersSnapshot } from '@/lib/providersSnapshotStore';

const row = (
  day: string,
  model: string,
  tokens: number,
  agentKind: 'codex' | 'claude-code' | 'auxiliary' | 'acp' = 'codex',
) => ({ day, model, modelLabel: model, tokens, agentKind, cacheReadTokens: 0 });
const sample = (modelDaily: ReturnType<typeof row>[], todayKey = '2026-01-07') => {
  const history = {
    todayKey,
    days: modelDaily.map(({ day, tokens }) => ({
      day,
      tokens,
      money: { amount: 0, currency: 'USD' as const, kind: 'actual-cost' as const, approximate: false },
    })),
    modelDaily,
    activeComputersByYear: { '2026': 3 },
  };
  const [year] = buildYearRecaps(history);
  return { year, history, story: analyzeYear(year, history)! };
};

describe('Cindy usage story', () => {
  it('joins the same public model across routes, keeping the real leading model / harness pair', () => {
    const { story } = sample([
      row('2025-12-31', 'Old', 900),
      row('2026-01-01', 'Alpha', 40),
      { ...row('2026-01-01', 'Alpha', 30, 'claude-code'), model: 'second route' },
      row('2026-01-02', 'Beta', 52, 'claude-code'),
      row('2026-01-02', 'Extra', 3, 'auxiliary'),
    ]);
    expect(story.models).toEqual([
      { name: 'Alpha', tokens: 70 },
      { name: 'Beta', tokens: 52 },
      { name: 'Extra', tokens: 3 },
    ]);
    expect(story.engines).toEqual([
      { name: 'Claude Code', tokens: 82 },
      { name: 'Codex', tokens: 40 },
    ]);
    expect(story.combo).toEqual({ model: 'Beta', engine: 'Claude Code', tokens: 52 });
    expect(story.computers).toBe(3);
    expect(story.periods[1].shares[1]).toBeCloseTo(52 / 55);
  });
  it('keeps gaps and tied days, counting only consecutive unambiguous changes', () => {
    const { story } = sample([
      row('2026-01-01', 'A', 1),
      row('2026-01-02', 'B', 4),
      row('2026-01-03', 'A', 2),
      row('2026-01-03', 'B', 2),
      row('2026-01-04', 'B', 2),
      row('2026-01-06', 'A', 3),
      row('2026-01-07', 'A', 6),
    ]);
    expect(story.periods.map((p) => p.leaders.length)).toEqual([1, 1, 2, 1, 0, 1, 1]);
    expect(story.changes).toBe(1);
    expect(story.longest).toMatchObject({ length: 2, index: 6 });
  });
  it('calculates shares from weekly token sums with clipped first and last weeks', () => {
    const { story } = sample(
      [
        row('2026-01-01', 'A', 10),
        row('2026-01-03', 'B', 30),
        row('2026-01-05', 'A', 9),
        row('2026-02-06', 'A', 1),
      ],
      '2026-02-06',
    );
    expect(story.daily).toBe(false);
    expect(story.periods[0]).toMatchObject({
      from: '2026-01-01',
      to: '2026-01-04',
      tokens: 40,
      shares: [0.75, 0.25],
    });
    expect(story.periods.at(-1)?.to).toBe('2026-02-06');
    expect(story.changes).toBe(1);
  });
  it('resolves any selected date to the same point in the exported chart', () => {
    for (const count of [2, 7, 19, 28, 53]) {
      for (let i = 0; i < count; i++) {
        const { part, elapsed } = seekPeriod(count, 3, i);
        expect(
          Math.floor(
            cursorPosition(
              count,
              { kind: 'timeline', words: storyWords(String), language: 'en', part, parts: 3 },
              elapsed,
            ),
          ),
        ).toBe(i);
      }
    }
  });
  it('omits the edition if daily totals do not reconcile and hides unknown identifiers', () => {
    const { story, history, year } = sample([row('2026-01-01', 'user@example.test', 1)]);
    expect(JSON.stringify(story)).not.toContain('user@example');
    expect(analyzeYear(year, { ...history, modelDaily: [] })).toBeUndefined();
  });
  it('deduplicates connected providers and known subscription keys, ignoring unavailable snapshots', () => {
    const snapshot = {
      providers: [
        { id: 'a', connected: true, subscriptionAccountKeys: ['x', 'y'] },
        { id: 'b', connected: true, subscriptionAccountKeys: ['y'] },
        { id: 'c', connected: true, subscriptionPoolAlias: true },
        { id: 'd', connected: false },
        { id: 'e', connected: true, removed: true },
      ],
    } as ProvidersSnapshot;
    expect(currentConnections(snapshot)).toEqual({ providers: 2, accounts: 2 });
    expect(currentConnections({ ...snapshot, byokReadUnavailable: true })).toBeUndefined();
    expect(currentConnections(null)).toBeUndefined();
  });
  it('does not change the five original pages and leaves the share poster last', () => {
    const { story, year } = sample([row('2026-01-01', 'Alpha', 54)], '2026-01-01');
    const base = recapScenes(year, 'en', {
      title: 'year',
      first: 'start',
      active: 'active',
      cache: 'cache',
      streak: 'streak',
      peak: 'peak',
    });
    const pages = storyFrames({ ...year, story }, base, storyWords(String), 'en');
    expect(base).toHaveLength(5);
    expect(pages.map((page) => page.chapter?.kind)).toEqual([
      'intro',
      'models',
      'engines',
      'pair',
      'setup',
      'end',
    ]);
    expect(pages.at(-1)?.stats).toEqual(base[4].stats);
  });
});

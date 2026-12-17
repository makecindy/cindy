import { expect, it } from 'vitest';
import { PluginRosterRanking } from '../rosterRankingCore';

const day = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 11, 11);

it('caps a burst, shares its window across subjects, and applies half-life per call', () => {
  const ranking = new PluginRosterRanking([], now);
  for (let i = 0; i < 100; i++) ranking.accept('plugin', i % 2 ? 'before' : 'after', now, now);
  expect(ranking.read(now).get('plugin')).toEqual({ score: 2, lastUsedAt: now });
  expect(ranking.read(now + 14 * day).get('plugin')).toEqual({ score: 1, lastUsedAt: now });
  ranking.clear('after');
  expect(ranking.read(now).get('plugin')?.score).toBeCloseTo(2, 12);
  expect(ranking.read(now + 90 * day + 1).get('plugin')).toEqual({ score: 0, lastUsedAt: now });
});

it('rebuilds affected weights when earlier calls arrive late or age out', () => {
  const first = now - 90 * day;
  const later = first + 60_000;
  const ranking = new PluginRosterRanking([], now);
  ranking.accept('plugin', 's', later, now);
  ranking.accept('plugin', 's', first, now);
  expect(ranking.read(now).get('plugin')?.score).toBeCloseTo(
    2 ** (-90 / 14) + 0.5 * 2 ** ((later - now) / (14 * day)), 12,
  );
  expect(ranking.read(now + 1).get('plugin')?.score).toBeCloseTo(2 ** ((later - now - 1) / (14 * day)), 12);
});

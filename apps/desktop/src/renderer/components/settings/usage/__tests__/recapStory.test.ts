import { describe, expect, it, vi } from 'vitest';
import { buildStoryChart } from '@/assets/recapStoryArt';
import {
  MODEL_ROWS,
  displayName,
  displayRows,
  analyzeYear,
  prepareYearRecap,
  cursorPosition,
  timelinePosition,
  storyFrames,
  storyWords,
} from '../recapStory';
import { RECAP_FPS, buildYearRecaps, recapScenes, sceneDuration } from '../yearRecap';
import { readRecapConnections, type RecapSource } from '@cindy/maker-shared/recap-connections';

const row = (
  day: string,
  model: string,
  tokens: number,
  agentKind: 'codex' | 'claude-code' | 'auxiliary' | 'pi' | 'acp' = 'codex',
) => ({ day, model, modelLabel: model, tokens, agentKind, cacheReadTokens: 0 });
const sample = (modelDaily: ReturnType<typeof row>[], todayKey = '2026-01-07') => {
  const history = {
    todayKey,
    days: modelDaily.map(({ day, tokens }) => ({
      day,
      tokens,
      money: {
        amount: 0,
        currency: 'USD' as const,
        kind: 'actual-cost' as const,
        approximate: false,
      },
    })),
    modelDaily,
    activeComputersByYear: { '2026': 3 },
  };
  const [data] = buildYearRecaps(history);
  const year = prepareYearRecap(data, history);
  return { year: { ...data, desk: year.desk }, history, story: year.story! };
};

describe('Cindy usage story', () => {
  it('joins the same public model across routes, keeping the real leading model / harness pair', () => {
    const { story, year } = sample([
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
    expect(year.desk?.computers).toBe(3);
    expect(story.periods[1].modelTokens).toEqual([0, 52, 3]);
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
  it('keeps exact per-model sums for clipped calendar weeks and rolling seven-day windows', () => {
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
      modelTokens: [30, 10],
    });
    expect(story.periods.at(-1)?.to).toBe('2026-02-06');
    expect(story.timeline).toHaveLength(37);
    expect(story.timelineMax).toBe(30);
    expect(story.timeline[0]).toMatchObject({ from: '2026-01-01', to: '2026-01-01', tokens: 10 });
    expect(story.timeline[6]).toMatchObject({ from: '2026-01-01', to: '2026-01-07', tokens: 49 });
    expect(story.timeline[7]).toMatchObject({
      from: '2026-01-02',
      to: '2026-01-08',
      tokens: 39,
      modelTokens: [30, 9],
    });
    expect(story.timeline[9].leaders).toEqual([1]);
    expect(story.timeline[11].top).toEqual([]);
    expect(story.timeline.at(-1)).toMatchObject({
      from: '2026-01-31',
      to: '2026-02-06',
      tokens: 1,
    });
    expect(story.changes).toBe(2);
  });
  it('uses the top three for each period with exact totals, competition ranks and no filler', () => {
    const { story } = sample([
      row('2026-01-01', 'A', 32),
      row('2026-01-01', 'B', 21),
      row('2026-01-01', 'C', 21),
      row('2026-01-01', 'D', 11),
      row('2026-01-02', 'D', 73),
      row('2026-01-02', 'C', 73),
      row('2026-01-02', 'A', 2),
      row('2026-01-04', 'B', 4),
    ]);
    expect(
      story.periods
        .slice(0, 4)
        .map((p) => p.top.map((v) => [story.models[v.model].name, v.rank, v.tokens, v.tied])),
    ).toEqual([
      [
        ['A', 1, 32, false],
        ['B', 2, 21, true],
        ['C', 2, 21, true],
      ],
      [
        ['C', 1, 73, true],
        ['D', 1, 73, true],
        ['A', 3, 2, false],
      ],
      [],
      [['B', 1, 4, false]],
    ]);
    expect(story.periods[0].modelTokens[story.periods[0].top[1].model]).toBe(21);
    const d = story.models.findIndex((m) => m.name === 'D');
    expect(story.periods[0].modelTokens[d]).toBe(11);
  });
  it('plots token growth even when share falls and breaks the line across gaps', () => {
    const { story } = sample([
      row('2026-01-01', 'A', 4_000_000),
      row('2026-01-01', 'B', 1_000_000),
      row('2026-01-02', 'A', 8_000_000),
      row('2026-01-02', 'B', 12_000_000),
      row('2026-01-03', 'A', 8_000_000),
      row('2026-01-05', 'A', 3_000_000),
    ]);
    class Trace {
      moves: number[] = [];
      lines: number[] = [];
      moveTo(_x: number, y: number) {
        this.moves.push(y);
      }
      lineTo(_x: number, y: number) {
        this.lines.push(y);
      }
    }
    vi.stubGlobal('Path2D', Trace);
    try {
      const { y, series } = buildStoryChart(story, 400);
      expect(story.timelineMax).toBe(12_000_000);
      const path = series.find(({ id }) => story.models[id].name === 'A')!.path;
      expect(path).toMatchObject({
        moves: [y(4_000_000), y(3_000_000)],
        lines: [y(4_000_000), y(8_000_000), y(8_000_000), y(3_000_000)],
      });
      expect(y(0) - y(8_000_000)).toBeCloseTo(2 * (y(0) - y(4_000_000)));
      expect(y(0) - y(12_000_000)).toBe(78);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it('keeps integer ticks and rounds the scale up to cover the highest model in any window', () => {
    for (const [peak, ceiling] of [
      [1, 2],
      [73, 74],
      [218_376_000_000, 220_000_000_000],
    ]) {
      const { story } = sample([row('2026-01-01', 'A', peak)]);
      expect(story.timelineMax).toBe(ceiling);
    }
  });
  function yearFrames({ year, story }: ReturnType<typeof sample>) {
    const base = recapScenes(year, 'en', {
      title: 'year',
      first: 'start',
      active: 'active',
      cache: 'cache',
      streak: 'streak',
      peak: 'peak',
    });
    return storyFrames({ ...year, story }, base, storyWords(String), 'en');
  }
  const date = (i: number) => new Date(Date.UTC(2024, 0, 1 + i)).toISOString().slice(0, 10);
  function historyOf(count: number, model: (i: number) => string) {
    return sample(
      Array.from({ length: count }, (_, i) => row(date(i), model(i), 1)),
      date(count - 1),
    );
  }
  it('holds the first and last ranks, and includes every model during the scroll', () => {
    expect(RECAP_FPS).toBe(60);
    for (const count of [1, 8, 9, 15, 57, 120]) {
      const record = historyOf(count, (i) => 'M' + i);
      const { times, durationMs } = record.story.modelRoll;
      const list = yearFrames(record).find((scene) => scene.chapter?.kind === 'models')!;
      expect(sceneDuration(list)).toBe(durationMs);
      if (count <= MODEL_ROWS) {
        expect(times).toBeUndefined();
        continue;
      }
      expect(times).toHaveLength(count - MODEL_ROWS + 1);
      expect(timelinePosition(times!, 1400)).toBe(0);
      expect(timelinePosition(times!, durationMs - 850)).toBe(count - MODEL_ROWS);
      const visible = new Set<number>();
      for (let frame = 0; frame < (durationMs * RECAP_FPS) / 1000; frame++) {
        const start = timelinePosition(times!, (frame * 1000) / RECAP_FPS);
        for (let i = Math.ceil(start); i < Math.floor(start) + MODEL_ROWS; i++) visible.add(i);
      }
      expect(visible.size).toBe(count);
      times!.forEach((ms, i) => expect(cursorPosition(times!, ms)).toBe(i));
    }
  });
  it('budgets a long ranking within the full recap without dropping active days', () => {
    const record = historyOf(366, (i) => 'Model ' + (i % 57));
    const frames = yearFrames(record);
    expect(frames.reduce((sum, s) => sum + sceneDuration(s), 0)).toBeLessThanOrEqual(52000);
    const times = record.story.dayTimes;
    const shown = new Set(
      Array.from({ length: (times.at(-1)! * RECAP_FPS) / 1000 }, (_, i) =>
        cursorPosition(times, (i * 1000) / RECAP_FPS),
      ),
    );
    expect(shown.size).toBe(366);
  });
  it('moves continuously over long idle stretches without losing calendar weeks or active dates', () => {
    const record = sample(
      [row('2026-06-11', 'A', 1), row('2026-06-18', 'A', 2), row('2026-12-18', 'B', 3)],
      '2026-12-18',
    );
    const { story } = record;
    expect(story.periods).toHaveLength(28);
    expect(story.timeline).toHaveLength(191);
    expect(story.longest.length).toBe(2);
    const frames = yearFrames(record);
    const card = frames.find((s) => s.chapter?.kind === 'timeline')!;
    expect(card.chapter?.visits?.timeline.map((d) => [d.from, d.to, d.tokens])).toEqual([
      ['2026-06-11', '2026-06-11', 1],
      ['2026-06-18', '2026-06-18', 2],
      ['2026-12-18', '2026-12-18', 3],
    ]);
    expect(sceneDuration(card)).toBe(card.chapter?.visits?.dayTimes.at(-1));
    const duration = story.dayTimes.at(-1)!;
    expect(duration).toBeLessThan(historyOf(191, () => 'A').story.dayTimes.at(-1)!);
    const points = Array.from({ length: (duration * RECAP_FPS) / 1000 }, (_, i) =>
      timelinePosition(story.dayTimes, (i * 1000) / RECAP_FPS),
    );
    expect(points.every((p, i) => !i || p > points[i - 1])).toBe(true);
    const shown = new Set(points.map(Math.round));
    expect(story.timeline.every((day, i) => !day.tokens || shown.has(i))).toBe(true);
  });
  it('shows only active dates and true daily counts for a few days months apart, including ties', () => {
    const record = sample(
      [
        row('2026-01-01', 'A', 10),
        row('2026-01-03', 'A', 8),
        row('2026-01-03', 'B', 8, 'pi'),
        row('2026-06-05', 'B', 21, 'pi'),
      ],
      '2026-12-19',
    );
    const frames = yearFrames(record);
    const page = frames.find((p) => p.chapter?.kind === 'timeline')!;
    const { timeline, dayTimes } = page.chapter!.visits!;
    expect(timeline.map((p) => p.tokens)).toEqual([10, 16, 21]);
    expect(timeline[1].top.map((m) => m.rank)).toEqual([1, 1]);
    expect(timeline[2].top).toHaveLength(1);
    expect(dayTimes.map((t) => cursorPosition(dayTimes, t))).toEqual([0, 1, 2]);
    expect(frames.map((f) => f.chapter?.kind)).toEqual([
      'intro',
      'models',
      'timeline',
      'engines',
      'setup',
      'letter',
      'end',
    ]);
    expect(frames.at(-1)?.stats).toEqual([
      ['active', '3 days'],
      ['peak', 'Jun 5'],
    ]);
    expect(frames[0].note).toBe('Jan 1 – Jun 5');
  });
  it('keeps rolling history for longer records, including gaps between active dates', () => {
    const rows = Array.from({ length: 8 }, (_, i) => row(date(i * 12), 'A', i + 1));
    const record = sample(rows, date(200));
    const chapter = yearFrames(record).find((p) => p.chapter?.kind === 'timeline')!;
    expect(chapter.chapter?.visits).toBeUndefined();
    expect(sceneDuration(chapter)).toBe(record.story.dayTimes.at(-1));
    expect(record.story.timeline).toHaveLength(201);
    expect(chapter.value).toBe('usageHistory.recap.tokenUsage');
    expect(record.story.timelineMax).toBe(8);
    expect(record.story.timeline[7].modelTokens).toEqual([0]);
  });
  it('slows down around a lead change and allocates more time for a busy year', () => {
    const stable = historyOf(90, () => 'A').story;
    const changing = historyOf(90, (i) => (i < 40 ? 'A' : 'B')).story;
    const busy = historyOf(90, (i) => (i % 2 ? 'A' : 'B')).story;
    const t = changing.dayTimes;
    expect(t[43] - t[42]).toBeGreaterThan(t[23] - t[22]);
    expect(busy.dayTimes.at(-1)!).toBeGreaterThan(stable.dayTimes.at(-1)!);
    const reorder = sample([
      row('2026-01-01', 'A', 10),
      row('2026-01-01', 'B', 5),
      row('2026-01-03', 'A', 10),
      row('2026-01-03', 'B', 4),
      row('2026-01-03', 'C', 2),
      row('2026-01-04', 'A', 10),
      row('2026-01-04', 'C', 4),
      row('2026-01-04', 'B', 2),
      row('2026-01-05', 'A', 10),
      row('2026-01-05', 'C', 4),
      row('2026-01-05', 'B', 2),
      row('2026-01-06', 'A', 10),
      row('2026-01-06', 'C', 4),
      row('2026-01-06', 'B', 2),
    ]);
    const marks = reorder.story.dayTimes;
    expect(marks[3] - marks[2]).toBeGreaterThan(marks[5] - marks[4]);
  });
  it('keeps scrubbing aligned with export and shows every active day even in a busy leap year', () => {
    for (const count of [2, 7, 19, 28, 53, 191, 365, 366]) {
      const record = historyOf(count, (i) => (i % 2 ? 'A' : 'B'));
      const frames = yearFrames(record);
      const timeline = frames.find((s) => s.chapter?.kind === 'timeline')!;
      const times = timeline.chapter?.visits?.dayTimes ?? record.story.dayTimes;
      expect(!!timeline.chapter?.visits).toBe(count <= 7);
      const duration = times[count - 1];
      expect(duration).toBe(sceneDuration(frames.find((s) => s.chapter?.kind === 'timeline')!));
      expect(frames.at(-1)?.chapter?.startMs).toBe(
        frames.slice(0, -1).reduce((sum, s) => sum + sceneDuration(s), 0),
      );
      expect(frames.reduce((sum, s) => sum + sceneDuration(s), 0)).toBeLessThanOrEqual(52000);
      const rendered = new Set(
        Array.from({ length: (duration * RECAP_FPS) / 1000 }, (_, i) =>
          cursorPosition(times, (i * 1000) / RECAP_FPS),
        ),
      );
      expect(rendered.size).toBe(count);
      for (const [index, ms] of times.entries()) expect(cursorPosition(times, ms)).toBe(index);
      expect(cursorPosition(times, duration + 50)).toBe(count - 1);
    }
  });
  it('omits the edition if daily totals do not reconcile and hides unknown identifiers', () => {
    const { story, history, year } = sample([row('2026-01-01', 'user@example.test', 1)]);
    expect(JSON.stringify(story)).not.toContain('user@example');
    expect(analyzeYear(year, { ...history, modelDaily: [] })).toBeUndefined();
  });
  it('deduplicates connected providers and known subscription keys, ignoring unavailable snapshots', async () => {
    const snapshot = {
      providers: [
        { id: 'a', connected: true, subscriptionAccountKeys: ['x', 'y'] },
        { id: 'b', connected: true, subscriptionAccountKeys: ['y'] },
        { id: 'c', connected: true, subscriptionPoolAlias: true },
        { id: 'd', connected: false },
        { id: 'e', connected: true, removed: true },
      ],
    };
    const read = (catalog: RecapSource['catalog']) =>
      readRecapConnections(
        [
          {
            catalog,
            engines: async () => [],
            accounts: async (providerId) => ({ providerId, accounts: [] }),
          },
        ],
        () => true,
      );
    expect((await read(async () => snapshot)).counts).toEqual({ providers: 2, accounts: 2 });
    expect(
      (await read(async () => ({ ...snapshot, byokReadUnavailable: true }))).counts,
    ).toBeUndefined();
    expect((await read(async () => null)).counts).toBeUndefined();
  });
  it.each([1, 12])(
    'shows verified providers for %i active days even without model rankings',
    (count) => {
      const { year, history } = sample(
        Array.from({ length: count }, (_, i) =>
          row('2026-01-' + String(i + 1).padStart(2, '0'), 'A', 10),
        ),
        '2026-01-20',
      );
      const data = prepareYearRecap(
        year,
        {
          ...history,
          modelDaily: [],
          providersByYear: {
            2026: { count: 6, partial: true },
            2025: { count: 99, partial: false },
          },
        },
        { providers: 4, accounts: 5 },
        true,
      );
      expect(data.story).toBeUndefined();
      expect(data.desk).toEqual({
        computers: 1,
        usedProviders: 6,
        connections: { providers: 4, accounts: 5 },
        partial: true,
      });
      const base = recapScenes(year, 'en', {
        title: 'year',
        first: 'start',
        active: 'active',
        cache: 'cache',
        streak: 'streak',
        peak: 'peak',
      });
      const pages = storyFrames(data, base, storyWords(String), 'en');
      const desk = pages.find((page) => page.chapter?.kind === 'setup')!;
      expect(desk.value).toContain('usedProviders · 6');
      expect(desk.note).toContain('accounts 5');
      if (count > 7)
        expect(pages.filter((page) => page !== desk && page.chapter?.kind !== 'letter')).toEqual(
          base,
        );
    },
  );
  it('keeps the five source pages and makes a date card for a single day without ranking a model against itself', () => {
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
      'setup',
      'letter',
      'end',
    ]);
    expect(pages[1]).toMatchObject({ value: 'Alpha', note: 'Codex' });
    expect(pages.at(-1)).toMatchObject({ value: '54 tokens', stats: [], note: 'Jan 1' });
    expect(base[4].stats).toHaveLength(3);
    const solo = storyFrames(
      { ...year, story, desk: { computers: 1, partial: false } },
      base,
      storyWords(String),
      'en',
    );
    expect(solo.map((p) => p.chapter?.kind)).toEqual(['intro', 'models', 'letter', 'end']);
    expect(solo.reduce((n, p) => n + sceneDuration(p), 0)).toBe(16000);
    const unknown = storyFrames({ ...year, desk: undefined }, base, storyWords(String), 'en');
    expect(unknown.map((p) => p.chapter?.kind)).toEqual(['intro', 'letter', 'end']);
    expect(unknown.at(-1)?.exact).toBe('54 tokens');
  });
});

it('keeps distinct version labels on narrow cards and preserves original rows for the details view', () => {
  const source = [
    'GPT-5.6',
    'AlphaModel-Experimental-Release-2026',
    'AlphaModel-Experimental-Nightly-2026',
    '一个特别特别长的自定义模型名称 2.5',
  ].map((name, i) => ({ name, tokens: 100 - i }));
  const painted = displayRows(source, 16);
  expect(painted[0].name).toBe('GPT-5.6');
  expect(painted[1].name).toMatch(/^Alpha.*….*2026$/);
  expect(painted[2].name).not.toBe(painted[1].name);
  expect(painted[3].name).toMatch(/^一个.*…2.5$/);
  expect(painted.map((row) => row.tokens)).toEqual([100, 99, 98, 97]);
  expect(source[1].name).toBe('AlphaModel-Experimental-Release-2026');
});

it('keeps version or tier suffixes legible on the model and Harness pairing slide', () => {
  expect(displayName('DeepSeek V4.1 Flash', 16)).toBe('DeepSeek V…Flash');
  expect(displayName('Long Model Version V2.13 Reasoning 0', 16)).toBe('Long Model Ver…0');
  expect(displayName('Claude Code', 16)).toBe('Claude Code');
});

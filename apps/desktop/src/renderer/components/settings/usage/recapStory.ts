import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import type { ProvidersSnapshot } from '@/lib/providersSnapshotStore';
import type { YearRecap, RecapScene } from './yearRecap';
import { formatRecapTokens, RECAP_PAGE_MS } from './yearRecap';

export function currentConnections(snapshot: ProvidersSnapshot | null) {
  if (!snapshot || snapshot.byokReadUnavailable) return;
  const ids = new Set<string>(),
    accounts = new Set<string>();
  for (const p of snapshot.providers) {
    if (
      !p.connected ||
      p.removed ||
      p.subscriptionPoolAlias ||
      p.suspended ||
      p.subscriptionReadUnavailable ||
      p.subscriptionReadUnreachable
    )
      continue;
    ids.add(p.id);
    for (const k of p.subscriptionAccountKeys ?? []) if (k) accounts.add(k);
  }
  return { providers: ids.size, accounts: accounts.size };
}

type Rollup = Map<string, number>;
const add = (map: Rollup, id: string, n: number) => map.set(id, (map.get(id) ?? 0) + n);
const rank = (map: Rollup) => [...map.entries()].sort(([a, n], [b, m]) => m - n || a.localeCompare(b));
const iso = (at: number) => new Date(at).toISOString().slice(0, 10);
const dayMs = 86400000;
const publicName = (str?: string) =>
  str && /^[\p{L}\d][\p{L}\d ._()+:-]{0,46}$/u.test(str) && !/[a-f0-9]{16}/i.test(str) ? str : undefined;

type StoryHistory = Pick<UsageHistoryPayload, 'activeComputersByYear'> & {
  modelDaily?: Array<
    Pick<
      UsageHistoryPayload['modelDaily'][number],
      'day' | 'model' | 'tokens' | 'modelLabel' | 'agentKind' | 'engineName'
    >
  >;
};
export function analyzeYear(
  data: YearRecap,
  history: StoryHistory,
  connections?: ReturnType<typeof currentConnections>,
) {
  const models: Rollup = new Map(),
    engines: Rollup = new Map(),
    pairs: Rollup = new Map(),
    totals: Rollup = new Map();
  const names = new Map<string, string>();
  const first = Date.parse(data.first),
    last = Date.parse(data.through);
  const days = new Set(data.days.map((d) => d.day));
  const daily = last - first < 28 * dayMs;
  const dates = Array.from({ length: (last - first) / dayMs + 1 }, (_, i) => ({
    date: iso(first + i * dayMs),
    models: new Map<string, number>(),
  }));
  for (const row of history.modelDaily ?? []) {
    if (!row.tokens || !row.day.startsWith(data.year + '-')) continue;
    if (
      !days.has(row.day) ||
      !Number.isSafeInteger(row.tokens) ||
      row.tokens < 0 ||
      !row.agentKind ||
      !row.model
    )
      return;
    const harness =
      row.agentKind === 'acp'
        ? (publicName(row.engineName) ?? 'ACP')
        : {
            'claude-code': 'Claude Code',
            codex: 'Codex',
            pi: 'Pi',
            media: 'Media',
            auxiliary: 'Auxiliary',
          }[row.agentKind];
    const label = publicName(row.modelLabel);
    const model = label ? 'label/' + label.toLowerCase() : 'id/' + row.model;
    if (label) names.set(model, label);
    add(dates[(Date.parse(row.day) - first) / dayMs].models, model, row.tokens);
    add(totals, row.day, row.tokens);
    add(models, model, row.tokens);
    if (row.agentKind !== 'auxiliary' && row.agentKind !== 'media') {
      add(engines, harness, row.tokens);
      add(pairs, JSON.stringify([model, harness]), row.tokens);
    }
  }
  if (!models.size || !engines.size || data.days.some((d) => totals.get(d.day) !== d.tokens)) return;
  const ranked = rank(models);
  const seen = new Set<string>();
  const modelNames = ranked.map(([id], i) => {
    const name = names.get(id) ?? 'Model ' + (i + 1);
    const unique = seen.has(name) ? name + ' · ' + (i + 1) : name;
    seen.add(unique);
    return unique;
  });
  const indices = new Map(ranked.map(([id], index) => [id, index]));
  function snapshot(from: number, to: number) {
    const sums: Rollup = new Map();
    let total = 0;
    for (let i = from; i <= to; i++) {
      for (const [id, n] of dates[i].models) {
        add(sums, id, n);
        total += n;
      }
    }
    const sorted = rank(sums);
    const top = sorted[0]?.[1];
    return {
      from: dates[from].date,
      to: dates[to].date,
      tokens: total,
      changes: 0,
      top: sorted.slice(0, 3).map(([id, tokens], i) => ({
        model: indices.get(id)!,
        tokens,
        rank: sorted.findIndex(([, value]) => value === tokens) + 1,
        tied: sorted[i - 1]?.[1] === tokens || sorted[i + 1]?.[1] === tokens,
      })),
      shares: ranked.map(([id]) => (total ? (sums.get(id) ?? 0) / total : 0)),
      leaders: sorted.filter(([, n]) => n === top).map(([id]) => indices.get(id)!),
    };
  }
  const timeline = dates.map((_, i) => snapshot(daily ? i : Math.max(0, i - 6), i));
  const offset = (new Date(first).getUTCDay() + 6) % 7;
  const periods = daily
    ? timeline
    : Array.from({ length: Math.ceil((dates.length + offset) / 7) }, (_, i) => {
        const monday = i * 7 - offset;
        return snapshot(Math.max(0, monday), Math.min(dates.length - 1, monday + 6));
      });
  let changes = 0;
  for (let i = 1; i < timeline.length; i++) {
    const prev = timeline[i - 1].leaders,
      next = timeline[i].leaders;
    if (prev.length === 1 && next.length === 1 && prev[0] !== next[0]) changes++;
    timeline[i].changes = changes;
  }
  let run = 0,
    longest = { length: 0, index: 0, model: 0 };
  for (const [i, period] of periods.entries()) {
    if (period.leaders.length !== 1) {
      run = 0;
      continue;
    }
    run = periods[i - 1]?.leaders[0] === period.leaders[0] ? run + 1 : 1;
    if (run > longest.length) longest = { length: run, index: i, model: period.leaders[0] };
  }
  const [combo, comboTokens] = rank(pairs)[0];
  const [model, engine] = JSON.parse(combo) as [string, string];
  const computers = history.activeComputersByYear?.[data.year];
  return {
    models: ranked.map(([, tokens], i) => ({ name: modelNames[i], tokens })),
    engines: rank(engines).map(([name, tokens]) => ({ name, tokens })),
    combo: {
      model: modelNames[ranked.findIndex(([id]) => id === model)],
      engine,
      tokens: comboTokens,
    },
    periods,
    timeline,
    daily,
    changes,
    longest,
    connections,
    computers: computers && Number.isSafeInteger(computers) && computers > 0 ? computers : undefined,
  };
}
export type Story = NonNullable<ReturnType<typeof analyzeYear>>;
export function timelinePosition(count: number, chapter: StoryPage, elapsed: number) {
  const end = count - 1;
  return Math.max(0, Math.min(end, (elapsed * end) / (chapter.durationMs ?? RECAP_PAGE_MS)));
}
export function cursorPosition(count: number, chapter: StoryPage, elapsed: number) {
  return Math.round(timelinePosition(count, chapter, elapsed));
}
export function seekPeriod(count: number, chapter: StoryPage, index: number) {
  return (index * (chapter.durationMs ?? RECAP_PAGE_MS)) / Math.max(1, count - 1);
}
export const storyKeys = [
  'lead',
  'weeks',
  'report',
  'models',
  'engines',
  'daily',
  'weekly',
  'pair',
  'setup',
  'computers',
  'providers',
  'accounts',
  'connected',
  'rest',
  'empty',
  'tie',
  'changes',
  'share',
] as const;
export type Words = Record<(typeof storyKeys)[number], string>;
export const storyWords = (t: (key: string) => string) =>
  Object.fromEntries(storyKeys.map((k) => [k, t('usageHistory.recap.' + k)])) as Words;
export type StoryPage = {
  kind: 'intro' | 'lead' | 'models' | 'engines' | 'timeline' | 'pair' | 'setup' | 'end';
  words: Words;
  language: string;
  durationMs?: number;
  startMs: number;
};
export function storyFrames(
  data: YearRecap,
  base: RecapScene[],
  words: Words,
  language: string,
): RecapScene[] {
  const story = data.story;
  if (!story) return base;
  const { models, engines, combo, periods, daily, computers, connections } = story;
  const format = (n: number) => formatRecapTokens(n, language);
  const pages: RecapScene[] = [];
  let startMs = 0;
  function push(
    kind: StoryPage['kind'],
    title: string,
    value: string,
    note: string,
    durationMs = RECAP_PAGE_MS,
  ) {
    pages.push({ title, value, note, chapter: { kind, language, words, startMs, durationMs } });
    startMs += durationMs;
  }
  push('intro', base[0].title, base[0].value, base[4].note);
  push('models', words.models, models[0].name, format(models[0].tokens));
  if (periods.length > 1) {
    const bars = Math.ceil((periods.length * 1700) / RECAP_PAGE_MS);
    push(
      'timeline',
      daily ? words.daily : words.weekly,
      words.share,
      words.changes + ' · ' + story.changes,
      bars * RECAP_PAGE_MS,
    );
  }
  const { longest } = story;
  if (longest.length >= 2) {
    const duration = daily
      ? new Intl.NumberFormat(language, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(
          longest.length,
        )
      : longest.length + ' ' + words.weeks;
    push('lead', words.lead, models[longest.model].name, duration);
  }
  push('engines', words.engines, engines[0].name, format(engines[0].tokens));
  push('pair', words.pair, combo.model, combo.engine + ' · ' + format(combo.tokens));
  if (computers || connections?.providers)
    push(
      'setup',
      words.setup,
      computers ? words.computers + ' · ' + computers : '',
      connections
        ? words.connected +
            ' · ' +
            words.providers +
            ' ' +
            connections.providers +
            (connections.accounts ? ' · ' + words.accounts + ' ' + connections.accounts : '')
        : '',
    );
  pages.push({ ...base[4], chapter: { kind: 'end', language, words, startMs } });
  return pages;
}

import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';
import type { ProvidersSnapshot } from '@/lib/providersSnapshotStore';
import type { YearRecap, RecapScene } from './yearRecap';
import { formatRecapTokens } from './yearRecap';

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
  const size = dayMs * (daily ? 1 : 7);
  const start = daily ? first : first - ((new Date(first).getUTCDay() + 6) % 7) * dayMs;
  const slots = Array.from({ length: Math.floor((last - start) / size) + 1 }, (_, i) => ({
    from: iso(Math.max(first, start + i * size)),
    to: iso(Math.min(last, start + (i + 1) * size - dayMs)),
    tokens: 0,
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
        : { 'claude-code': 'Claude Code', codex: 'Codex', pi: 'Pi', media: 'Media', auxiliary: 'Auxiliary' }[
            row.agentKind
          ];
    const label = publicName(row.modelLabel);
    const model = label ? 'label/' + label.toLowerCase() : 'id/' + row.model;
    if (label) names.set(model, label);
    const period = slots[Math.floor((Date.parse(row.day) - start) / size)];
    period.tokens += row.tokens;
    add(period.models, model, row.tokens);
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
  const leadCounts: Rollup = new Map();
  const periods = slots.map((slot) => {
    const sorted = rank(slot.models);
    const top = sorted.length ? sorted[0][1] : 0;
    const leaders = sorted.filter(([, n]) => n === top).map(([id]) => id);
    for (const id of leaders) add(leadCounts, id, 1);
    return {
      from: slot.from,
      to: slot.to,
      tokens: slot.tokens,
      changes: 0,
      top: sorted.slice(0, 4).map(([id]) => ranked.findIndex(([k]) => k === id)),
      shares: ranked.map(([id]) => (slot.tokens ? (slot.models.get(id) ?? 0) / slot.tokens : 0)),
      leaders: leaders.map((id) => ranked.findIndex(([key]) => key === id)),
    };
  });
  const tracks = ranked
    .map(([id], i) => ({ i, wins: leadCounts.get(id) ?? 0 }))
    .sort((a, b) => b.wins - a.wins || a.i - b.i)
    .slice(0, 4)
    .map((t) => t.i);
  let changes = 0;
  for (let i = 1; i < periods.length; i++) {
    const prev = periods[i - 1].leaders,
      next = periods[i].leaders;
    if (prev.length === 1 && next.length === 1 && prev[0] !== next[0]) changes++;
    periods[i].changes = changes;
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
    combo: { model: modelNames[ranked.findIndex(([id]) => id === model)], engine, tokens: comboTokens },
    periods,
    daily,
    tracks,
    changes,
    longest,
    connections,
    computers: computers && Number.isSafeInteger(computers) && computers > 0 ? computers : undefined,
  };
}
export type Story = NonNullable<ReturnType<typeof analyzeYear>>;
export function cursorPosition(count: number, chapter: StoryPage, elapsed: number) {
  return Math.min(count - 1, (((chapter.part ?? 0) + elapsed / 4000) * count) / (chapter.parts ?? 1));
}
export function seekPeriod(count: number, parts: number, index: number) {
  const position = ((index + 0.5) * parts) / count;
  const part = Math.floor(position);
  return { part, elapsed: (position - part) * 4000 };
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
  part?: number;
  parts?: number;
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
  function push(
    kind: StoryPage['kind'],
    title: string,
    value: string,
    note: string,
    part?: number,
    parts?: number,
  ) {
    pages.push({ title, value, note, chapter: { kind, language, words, part, parts } });
  }
  push('intro', base[0].title, base[0].value, base[4].note);
  push('models', words.models, models[0].name, format(models[0].tokens));
  if (periods.length > 1) {
    const parts = periods.length > 20 ? 3 : periods.length > 6 ? 2 : 1;
    for (let i = 0; i < parts; i++)
      push(
        'timeline',
        daily ? words.daily : words.weekly,
        words.share,
        words.changes + ' · ' + story.changes,
        i,
        parts,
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
  pages.push({ ...base[4], chapter: { kind: 'end', language, words } });
  return pages;
}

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
  const modelRoll = planModelRoll(ranked.length);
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
    modelRoll,
    dayTimes: planDayTimes(timeline, modelRoll.durationMs),
    daily,
    changes,
    longest,
    connections,
    computers: computers && Number.isSafeInteger(computers) && computers > 0 ? computers : undefined,
  };
}
export type Story = NonNullable<ReturnType<typeof analyzeYear>>;
type RankedDay = { tokens: number; top: { model: number; rank: number }[] };

export const MODEL_ROWS = 8;

export function displayName(text: string, budget: number) {
  const weight = (glyph: string) => (glyph.codePointAt(0)! > 0x2ff ? 2 : 1);
  const letters = Array.from(text);
  let remaining = budget;
  for (const glyph of letters) remaining -= weight(glyph);
  if (remaining >= 0) return text;
  const suffix = text.match(/(?:[.-]?\d[\d.]*[a-z]?|Pro|Max|Mini|Flash|Lite|Turbo)$/i)?.[0];
  const end = suffix && suffix.length <= 6 ? suffix : '';
  let head = '';
  remaining = budget - 1 - end.length;
  for (const glyph of letters) {
    remaining -= weight(glyph);
    if (remaining < 0) break;
    head += glyph;
  }
  return head.trimEnd() + '…' + end;
}

export function displayRows(rows: { name: string; tokens: number }[], budget: number) {
  const labels = rows.map((row) => displayName(row.name, budget));
  const distinct = new Set<string>();
  return rows.map((item, i) => {
    const label = labels[i];
    let name = label;
    if (distinct.has(label)) name = label + ' #' + (i + 1);
    distinct.add(name);
    return name === item.name ? item : { ...item, name };
  });
}

function planModelRoll(count: number) {
  const travel = count - MODEL_ROWS;
  if (travel <= 0) return { durationMs: count <= 3 ? 3000 : 4000, times: undefined };
  const durationMs = Math.min(10000, 4000 + 500 * Math.ceil(travel / 4));
  const start = 1500,
    end = durationMs - 950;
  const ramp = Math.min(4, travel / 2);
  const edgeTime = (distance: number) => (distance < ramp ? 2 * Math.sqrt(distance * ramp) : distance + ramp);
  const times = Array.from({ length: travel + 1 }, (_, i) => {
    const t = edgeTime(Math.min(i, travel - i)) / (travel + 2 * ramp);
    return start + (end - start) * (i <= travel / 2 ? t : 1 - t);
  });
  return { durationMs, times };
}

function planDayTimes(days: RankedDay[], modelDurationMs: number) {
  if (days.length < 2) return [0];
  const weights = days.slice(1).map((day, i) => {
    const prev = days[i];
    if (!day.tokens && !prev.tokens) return 8;
    const leadChanged = day.top[0]?.model !== prev.top[0]?.model;
    const ranksChanged =
      day.top.length !== prev.top.length ||
      day.top.some(({ model, rank }, j) => prev.top[j]?.model !== model || prev.top[j]?.rank !== rank);
    return 70 + (leadChanged ? 180 : ranksChanged ? 70 : 0);
  });
  const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
  const timelineBudget = 28000 - Math.max(0, modelDurationMs - RECAP_PAGE_MS);
  const duration = Math.min(timelineBudget, 4000 + Math.round(sum(weights) / 1000) * 1000);
  const smooth = weights.map(
    (weight, i) => ((weights[i - 1] ?? weight) + 2 * weight + (weights[i + 1] ?? weight)) / 4,
  );
  const minimum = weights.map((_, i) => {
    if (i === 0 || i === weights.length - 1) return 160;
    return days[i].tokens || days[i + 1].tokens ? 48 : 4;
  });
  const scale = (duration - sum(minimum)) / sum(smooth);
  const times = [0];
  for (const [i, weight] of smooth.entries()) {
    times.push(times[i] + minimum[i] + weight * scale);
  }
  times[times.length - 1] = duration;
  return times;
}

export function timelinePosition(times: number[], elapsed: number) {
  let left = 0,
    right = times.length - 1;
  if (elapsed <= times[0]) return 0;
  if (elapsed >= times[right]) return right;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (times[mid] <= elapsed) left = mid;
    else right = mid;
  }
  return left + (elapsed - times[left]) / (times[right] - times[left]);
}
export function cursorPosition(times: number[], elapsed: number) {
  return Math.round(timelinePosition(times, elapsed));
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
  totalMs?: number;
  previousKind?: StoryPage['kind'];
};
export function storyFrames(
  data: YearRecap,
  base: RecapScene[],
  words: Words,
  language: string,
): RecapScene[] {
  const story = data.story;
  if (!story) return base;
  const { models, engines, combo, dayTimes, daily, computers, connections } = story;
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
  push('intro', base[0].title, base[0].value, base[4].note, 2500);
  push('models', words.models, models[0].name, format(models[0].tokens), story.modelRoll.durationMs);
  if (dayTimes.length > 1) {
    push(
      'timeline',
      daily ? words.daily : words.weekly,
      words.share,
      words.changes + ' · ' + story.changes,
      dayTimes[dayTimes.length - 1],
    );
  }
  const { longest } = story;
  if (longest.length >= 2) {
    const duration = daily
      ? new Intl.NumberFormat(language, { style: 'unit', unit: 'day', unitDisplay: 'long' }).format(
          longest.length,
        )
      : longest.length + ' ' + words.weeks;
    push('lead', words.lead, models[longest.model].name, duration, 3500);
  }
  push(
    'engines',
    words.engines,
    engines[0].name,
    format(engines[0].tokens),
    engines.length > 3 ? 4000 : 3000,
  );
  push('pair', words.pair, combo.model, combo.engine + ' · ' + format(combo.tokens), 2500);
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
      3500,
    );
  pages.push({ ...base[4], chapter: { kind: 'end', language, words, startMs } });
  for (const [i, page] of pages.entries()) {
    if (!page.chapter) continue;
    page.chapter.totalMs = startMs + RECAP_PAGE_MS;
    page.chapter.previousKind = pages[i - 1]?.chapter?.kind;
  }
  return pages;
}

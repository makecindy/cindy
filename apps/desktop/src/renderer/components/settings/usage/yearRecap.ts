import type { ConnectionCounts } from '@cindy/maker-shared/recap-connections';
import type { RecapLetter } from './recapLetter';
import type { Story, StoryPage } from './recapStory';
import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';

export interface YearRecap {
  year: number;
  story?: Story;
  desk?: { computers?: number; usedProviders?: number; connections?: ConnectionCounts; partial: boolean };
  first: string;
  through: string;
  days: { day: string; tokens: number; ordinal: number }[];
  total: number;
  cacheRead?: number;
  peak: { day: string; tokens: number };
  streak: { start: string; end: string; length: number };
}

export function buildYearRecaps(
  history: Pick<UsageHistoryPayload, 'days' | 'todayKey'> & {
    modelDaily?: Pick<UsageHistoryPayload['modelDaily'][number], 'day' | 'tokens' | 'cacheReadTokens'>[];
  },
): YearRecap[] {
  const totals = new Map<string, number>();
  for (const { day, tokens } of history.days) {
    if (!tokens || tokens < 0 || !Number.isSafeInteger(tokens) || day > history.todayKey) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const time = Date.parse(day);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) continue;
    totals.set(day, (totals.get(day) ?? 0) + tokens);
  }
  const recaps = new Map<number, YearRecap>();
  let run = 0;
  for (const day of [...totals.keys()].sort()) {
    const year = Number(day.slice(0, 4));
    const tokens = totals.get(day)!;
    const ordinal = (Date.parse(day) - Date.UTC(year, 0, 1)) / 86_400_000;
    let recap = recaps.get(year);
    if (!recap) {
      recap = {
        year,
        first: day,
        through: history.todayKey.startsWith(year + '-') ? history.todayKey : year + '-12-31',
        days: [],
        total: 0,
        peak: { day, tokens },
        streak: { start: day, end: day, length: 1 },
      };
      recaps.set(year, recap);
    }
    const prev = recap.days.at(-1);
    run = prev && prev.ordinal + 1 === ordinal ? run + 1 : 1;
    recap.days.push({ day, tokens, ordinal });
    if (run > recap.streak.length) {
      recap.streak = { start: recap.days[recap.days.length - run].day, end: day, length: run };
    }
    if (tokens > recap.peak.tokens) recap.peak = { day, tokens };
    recap.total += tokens;
  }
  const breakdown = new Map<string, { total: number; read: number }>();
  for (const { day, tokens, cacheReadTokens } of history.modelDaily ?? []) {
    if (!totals.has(day) || !tokens) continue;
    const sum = breakdown.get(day) ?? { total: 0, read: 0 };
    sum.total += tokens;
    sum.read +=
      cacheReadTokens !== undefined &&
      Number.isSafeInteger(cacheReadTokens) &&
      cacheReadTokens >= 0 &&
      cacheReadTokens <= tokens
        ? cacheReadTokens
        : NaN;
    breakdown.set(day, sum);
  }
  for (const recap of recaps.values()) {
    if (
      recap.days.every(
        (d) => breakdown.get(d.day)?.total === d.tokens && Number.isFinite(breakdown.get(d.day)?.read),
      )
    ) {
      recap.cacheRead = recap.days.reduce((n, d) => n + breakdown.get(d.day)!.read, 0);
    }
  }
  return [...recaps.values()].reverse();
}

export const RECAP_PAGE_MS = 4000;
export const RECAP_FPS = 60;

export function recapScenes(
  data: YearRecap,
  language: string,
  labels: {
    title: string;
    first: string;
    active: string;
    cache: string;
    streak: string;
    peak: string;
  },
) {
  const calendar = new Intl.DateTimeFormat(language, {
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  });
  const date = (day: string) => calendar.format(new Date(day));
  const span = (start: string, end: string) =>
    start === end ? date(start) : date(start) + ' – ' + date(end);
  const locale = new Intl.Locale(language).language;
  const days = new Intl.NumberFormat(language, { style: 'unit', unit: 'day', unitDisplay: 'long' });
  const dayCount = (n: number) => days.format(n).replace(/(\d)(天|日|일)/u, '$1 $2');
  const active = dayCount(data.days.length);
  const run = dayCount(data.streak.length);
  const share = new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 2 });
  const tokens = (n: number) => formatRecapTokens(n, language);
  const exact = (n: number) => new Intl.NumberFormat(language).format(n) + ' tokens';
  const year = String(data.year) + (locale === 'zh' || locale === 'ja' ? ' 年' : locale === 'ko' ? '년' : '');
  const dates = span(data.first, data.through);
  return [
    { title: labels.title, value: year, note: labels.first + ' · ' + date(data.first) },
    data.streak.length === data.days.length && data.cacheRead !== undefined
      ? { title: labels.streak, value: run, note: span(data.streak.start, data.streak.end) }
      : {
          title: labels.active,
          value: active,
          note: data.cacheRead === undefined ? dates : labels.streak + ' · ' + run,
        },
    data.cacheRead === undefined
      ? { title: labels.streak, value: run, note: span(data.streak.start, data.streak.end) }
      : {
          title: labels.cache,
          value: share.format(data.cacheRead / data.total),
          note: tokens(data.cacheRead),
          exact: exact(data.cacheRead),
        },
    {
      title: labels.peak,
      value: tokens(data.peak.tokens),
      note: date(data.peak.day),
      exact: exact(data.peak.tokens),
    },
    {
      title: labels.title,
      value: tokens(data.total),
      note: dates,
      exact: exact(data.total),
      stats: [
        [labels.active, active],
        data.cacheRead !== undefined && data.streak.length === data.days.length
          ? [labels.cache, share.format(data.cacheRead / data.total)]
          : [labels.streak, run],
        [labels.peak, date(data.peak.day)],
      ],
    },
  ];
}

function recapNumberFormats(language: string) {
  return {
    language,
    compact: new Intl.NumberFormat(language, {
      notation: 'compact',
      maximumFractionDigits: 2,
      useGrouping: true,
    }),
    integer: new Intl.NumberFormat(language),
    percent: new Intl.NumberFormat(language, { style: 'percent', maximumFractionDigits: 1 }),
    days: new Intl.NumberFormat(language, { style: 'unit', unit: 'day', unitDisplay: 'long' }),
  };
}
let currentFormats: ReturnType<typeof recapNumberFormats> | undefined;
export function recapNumbers(language: string) {
  if (currentFormats?.language !== language) currentFormats = recapNumberFormats(language);
  return currentFormats;
}

export function formatRecapTokens(value: number, language: string) {
  const { compact: formatted, integer } = recapNumbers(language);
  const parts = formatted.formatToParts(value);
  const magnitude = parts.find((p) => p.type === 'compact');
  if (!magnitude) return integer.format(value) + ' tokens';
  const compact = parts
    .map((part) => (part === magnitude ? ' ' + part.value : part.value))
    .join('')
    .replace(/\s+/gu, ' ')
    .trim();
  return compact + ' tokens';
}

export interface RecapScene {
  title: string;
  value: string;
  note: string;
  exact?: string;
  stats?: string[][];
  chapter?: StoryPage;
  letter?: RecapLetter;
}

export function sceneDuration(scene: RecapScene) {
  return scene.chapter?.durationMs ?? RECAP_PAGE_MS;
}

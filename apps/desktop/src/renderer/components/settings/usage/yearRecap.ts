import type { UsageHistoryPayload } from '@/hooks/useUsageHistory';

export interface YearRecap {
  year: number;
  first: string;
  through: string;
  days: { day: string; tokens: number; ordinal: number }[];
  total: number;
  peak: { day: string; tokens: number };
  streak: { start: string; end: string; length: number };
}

export function buildYearRecaps(history: Pick<UsageHistoryPayload, 'days' | 'todayKey'>): YearRecap[] {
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
        year, first: day,
        through: history.todayKey.startsWith(year + '-') ? history.todayKey : year + '-12-31',
        days: [], total: 0, peak: { day, tokens }, streak: { start: day, end: day, length: 1 },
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
  return [...recaps.values()].reverse();
}

export const RECAP_PAGE_MS = 4200;

export function recapScenes(data: YearRecap, language: string, labels: {
  title: string; first: string; active: string; stars: string; streak: string; peak: string;
}) {
  const calendar = new Intl.DateTimeFormat(language, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const date = (day: string) => calendar.format(new Date(day));
  const span = (start: string, end: string) => start === end ? date(start) : date(start) + ' – ' + date(end);
  const number = new Intl.NumberFormat(language);
  const tokens = (value: number) => number.format(value) + ' tokens';
  const active = number.format(data.days.length);
  const run = number.format(data.streak.length);
  return [
    { title: labels.title, value: String(data.year), note: labels.first + ' · ' + date(data.first) },
    { title: labels.active, value: active, note: labels.stars },
    { title: labels.streak, value: run, note: span(data.streak.start, data.streak.end) },
    { title: labels.peak, value: date(data.peak.day), note: tokens(data.peak.tokens) },
    { title: labels.title, value: tokens(data.total), note: span(data.first, data.through),
      stats: [[labels.active, active], [labels.streak, run], [labels.peak, date(data.peak.day)]] },
  ];
}

export type RecapScene = ReturnType<typeof recapScenes>[number];

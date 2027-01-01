import { getSessionInboxActivityAt, getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import type { Session } from '@/lib/ccAgent.types';

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_DATE_GROUP_DAYS = 7;

export type DateSessionGroupKind = 'today' | 'yesterday' | 'date' | 'older';
export type DateSessionSortBy = 'recency' | 'time' | 'manual';

export interface DateSessionGroup {
  kind: DateSessionGroupKind;
  dayKey: string;
  date: Date | null;
  sessions: Session[];
}

function toMs(iso: string | null | undefined): number {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
}

export function sessionCreatedMs(session: Session): number {
  return toMs(session.createdAt);
}

export function sessionActivityMs(session: Session): number {
  return toMs(getSessionListActivityAt(session));
}

export function sessionInboxActivityMs(session: Session): number {
  return toMs(getSessionInboxActivityAt(session));
}

function startOfLocalDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function localDayKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function localDayOrdinal(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

function classifyActivityDate(activity: Date, now: Date): Pick<DateSessionGroup, 'kind' | 'dayKey' | 'date'> {
  const todayStart = startOfLocalDay(now);
  const activityStart = startOfLocalDay(activity);
  const diffDays = localDayOrdinal(now) - localDayOrdinal(activity);

  if (diffDays <= 0) {
    return { kind: 'today', dayKey: localDayKey(todayStart), date: todayStart };
  }
  if (diffDays === 1) {
    return { kind: 'yesterday', dayKey: localDayKey(activityStart), date: activityStart };
  }
  if (diffDays < RECENT_DATE_GROUP_DAYS) {
    return { kind: 'date', dayKey: localDayKey(activityStart), date: activityStart };
  }
  return { kind: 'older', dayKey: 'older', date: null };
}

export function groupSessionsByActivityDate(
  sessions: readonly Session[],
  now: Date = new Date(),
  sortBy: DateSessionSortBy = 'recency',
): DateSessionGroup[] {
  if (sessions.length === 0) return [];

  const groups = new Map<string, DateSessionGroup>();
  const sorted = sessions
    .slice()
    .sort((a, b) =>
      sortBy === 'time'
        ? sessionActivityMs(a) - sessionActivityMs(b)
        : sessionActivityMs(b) - sessionActivityMs(a),
    );

  for (const session of sorted) {
    const activityMs = sessionActivityMs(session);
    const activity = activityMs > 0 ? new Date(activityMs) : new Date(0);
    const meta = classifyActivityDate(activity, now);
    const key = meta.kind === 'date' ? meta.dayKey : meta.kind;
    const existing = groups.get(key);
    if (existing) {
      existing.sessions.push(session);
    } else {
      groups.set(key, { ...meta, sessions: [session] });
    }
  }

  return Array.from(groups.values());
}

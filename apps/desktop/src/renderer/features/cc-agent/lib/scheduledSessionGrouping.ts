import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';

import type { Session, AgentKind } from '@/lib/ccAgent.types';

import { extractDisplayName, normalizeWorkingDir } from './projectGrouping';

export const SCHEDULE_TITLE_PREFIX = '[Schedule] ';
const SCHED_PREFIX = SCHEDULE_TITLE_PREFIX;

export function isScheduledSession(s: Session): boolean {
  if (typeof s.title !== 'string') return false;
  return s.title.startsWith(SCHED_PREFIX);
}

export function isAutomationGeneratedSession(s: Session): boolean {
  return s.source === 'scheduler' || isScheduledSession(s);
}

export function extractScheduleName(s: Session): string {
  if (typeof s.title !== 'string') return s.title;
  if (s.title.startsWith(SCHED_PREFIX)) return s.title.slice(SCHED_PREFIX.length);
  return s.title;
}

export function getAutomationSessionDisplayTitle(s: Session): string {
  return isScheduledSession(s) ? extractScheduleName(s) : s.title;
}

export interface ScheduleSubGroup {
  scheduleName: string;
  agentKind: AgentKind;
  sessions: Session[];
  latestActivityMs: number;
}

export interface ScheduledDirGroup {
  workingDir: string | null;
  displayName: string;
  schedules: ScheduleSubGroup[];
  latestActivityMs: number;
}

const toMs = (iso: string | null | undefined): number => {
  if (!iso) return 0;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? t : 0;
};

const sortTimeMs = (s: Session): number =>
  toMs(getSessionListActivityAt(s));

type TFunc = (key: string) => string;

export function groupScheduledSessions(sessions: readonly Session[], t?: TFunc): ScheduledDirGroup[] {
  if (!sessions || sessions.length === 0) return [];

  const NO_DIR = '__nodir__';
  const dirToSchedToSessions = new Map<string, Map<string, Session[]>>();

  for (const s of sessions) {
    if (!isAutomationGeneratedSession(s)) continue;
    const dir = normalizeWorkingDir(s.workingDir ?? null);
    const dirKey = dir ?? NO_DIR;
    const schedKey = getAutomationSessionDisplayTitle(s);

    let schedMap = dirToSchedToSessions.get(dirKey);
    if (!schedMap) {
      schedMap = new Map();
      dirToSchedToSessions.set(dirKey, schedMap);
    }
    const arr = schedMap.get(schedKey);
    if (arr) arr.push(s);
    else schedMap.set(schedKey, [s]);
  }

  const realDirs = Array.from(dirToSchedToSessions.keys()).filter((k) => k !== NO_DIR);

  const out: ScheduledDirGroup[] = [];
  for (const [dirKey, schedMap] of dirToSchedToSessions) {
    const subGroups: ScheduleSubGroup[] = [];
    let dirLatest = 0;
    for (const [scheduleName, sess] of schedMap) {
      const sorted = sess.slice().sort((a, b) => sortTimeMs(b) - sortTimeMs(a));
      const latestActivityMs = sorted.length > 0 ? sortTimeMs(sorted[0]) : 0;
      if (latestActivityMs > dirLatest) dirLatest = latestActivityMs;
      const agentKind: AgentKind = sorted[0]?.agentKind ?? 'cc';
      subGroups.push({ scheduleName, agentKind, sessions: sorted, latestActivityMs });
    }
    subGroups.sort((a, b) => b.latestActivityMs - a.latestActivityMs);

    const isNoDir = dirKey === NO_DIR;
    const displayName = isNoDir
      ? (t ? t('ccAgent.schedule.unspecifiedDir') : 'Unspecified directory')
      : extractDisplayName(dirKey, realDirs, 1).name;

    out.push({
      workingDir: isNoDir ? null : dirKey,
      displayName,
      schedules: subGroups,
      latestActivityMs: dirLatest,
    });
  }

  out.sort((a, b) => b.latestActivityMs - a.latestActivityMs);
  return out;
}

import type { AgentKind } from '@cindy/maker-scheduler';
import type { TFunction } from 'i18next';

import { stripTrailingPathSeparators } from '../../../../shared/pathText';

const MS_MIN = 60_000;
const MS_HOUR = 60 * MS_MIN;
const MS_DAY = 24 * MS_HOUR;

function hms(d: Date): string {
  return d.toTimeString().slice(0, 8);
}

function hm(d: Date): string {
  return d.toTimeString().slice(0, 5);
}

function ymd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${da}`;
}

function md(d: Date): string {
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const da = String(d.getDate()).padStart(2, '0');
  return `${m}-${da}`;
}

function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

export function formatLastRun(
  lastFiredAt?: number,
  now: number = Date.now(),
  translate?: TFunction,
): string | null {
  if (!lastFiredAt) return null;
  const fired = new Date(lastFiredAt);
  const today = startOfLocalDay(new Date(now));
  const firedDay = startOfLocalDay(fired);
  const time = hm(fired);
  const value = firedDay.getTime() === today.getTime()
    ? time
    : fired.getFullYear() === new Date(now).getFullYear()
      ? `${md(fired)} ${time}`
      : `${ymd(fired)} ${time}`;
  return translate?.('scheduler.presentation.time.last', {
    defaultValue: `Last ${value}`,
    value,
  }) ?? `Last ${value}`;
}

export function formatRunTimestamp(
  firedAt: number,
  now: number = Date.now(),
  translate?: TFunction,
): string {
  const fired = new Date(firedAt);
  const today = startOfLocalDay(new Date(now));
  const firedDay = startOfLocalDay(fired);
  const diffDays = Math.round((today.getTime() - firedDay.getTime()) / MS_DAY);
  const time = hms(fired);
  if (diffDays <= 0) {
    return translate?.('scheduler.presentation.time.today', {
      defaultValue: `Today · ${time}`,
      time,
    }) ?? `Today · ${time}`;
  }
  if (diffDays === 1) {
    return translate?.('scheduler.presentation.time.yesterday', {
      defaultValue: `Yesterday · ${time}`,
      time,
    }) ?? `Yesterday · ${time}`;
  }
  if (diffDays < 7) {
    return translate?.('scheduler.presentation.time.daysAgo', {
      defaultValue: `${diffDays} days ago · ${time}`,
      count: diffDays,
      time,
    }) ?? `${diffDays} days ago · ${time}`;
  }
  return `${ymd(fired)} ${time}`;
}

export function formatDuration(start: number, end?: number): string {
  if (!end) return '—';
  const diff = Math.max(0, end - start);
  if (diff < 1000) return `${diff} ms`;
  if (diff < MS_MIN) return `${(diff / 1000).toFixed(1)} s`;
  const min = Math.floor(diff / MS_MIN);
  const sec = Math.floor((diff % MS_MIN) / 1000);
  return `${min}m ${sec}s`;
}

export function formatUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd <= 0) return '$0.00';
  if (costUsd < 0.01) return '<$0.01';
  return `$${costUsd.toFixed(2)}`;
}

export function formatStartedAgo(
  start: number,
  now: number = Date.now(),
  translate?: TFunction,
): string {
  const diff = Math.max(0, now - start);
  if (diff < MS_MIN) {
    const count = Math.floor(diff / 1000);
    return translate?.('scheduler.presentation.time.startedSeconds', {
      defaultValue: `Started ${count}s ago`,
      count,
    }) ?? `Started ${count}s ago`;
  }
  if (diff < MS_HOUR) {
    const count = Math.floor(diff / MS_MIN);
    return translate?.('scheduler.presentation.time.startedMinutes', {
      defaultValue: `Started ${count}m ago`,
      count,
    }) ?? `Started ${count}m ago`;
  }
  const count = Math.floor(diff / MS_HOUR);
  return translate?.('scheduler.presentation.time.startedHours', {
    defaultValue: `Started ${count}h ago`,
    count,
  }) ?? `Started ${count}h ago`;
}

export function formatNextRun(
  nextFireAt?: number,
  now: number = Date.now(),
  translate?: TFunction,
): string | null {
  if (!nextFireAt) return null;
  const diff = nextFireAt - now;
  if (diff <= 0 || diff < MS_MIN) {
    return translate?.('scheduler.presentation.time.nextLessThanMinute', {
      defaultValue: 'Next less than 1 min',
    }) ?? 'Next less than 1 min';
  }
  const next = new Date(nextFireAt);
  const today = startOfLocalDay(new Date(now));
  const nextDay = startOfLocalDay(next);
  let interval: string;
  if (diff < MS_HOUR) {
    const count = Math.floor(diff / MS_MIN);
    interval = translate?.('scheduler.presentation.time.intervalMinutes', {
      defaultValue: `${count}m`,
      count,
    }) ?? `${count}m`;
  } else if (diff < MS_DAY) {
    const count = Math.floor(diff / MS_HOUR);
    interval = translate?.('scheduler.presentation.time.intervalHours', {
      defaultValue: `${count}h`,
      count,
    }) ?? `${count}h`;
  } else {
    const count = Math.floor(diff / MS_DAY);
    interval = translate?.('scheduler.presentation.time.intervalDays', {
      defaultValue: `${count}d`,
      count,
    }) ?? `${count}d`;
  }
  const time = hm(next);
  let when: string;
  if (nextDay.getTime() === today.getTime()) when = time;
  else if (next.getFullYear() === new Date(now).getFullYear()) when = `${md(next)} ${time}`;
  else when = `${ymd(next)} ${time}`;
  return translate?.('scheduler.presentation.time.next', {
    defaultValue: `Next ${when} (in ${interval})`,
    interval,
    when,
  }) ?? `Next ${when} (in ${interval})`;
}

export function shortenWorkingDir(p?: string | null): string | null {
  if (!p) return null;
  const segs = stripTrailingPathSeparators(p).split(/[\\/]/);
  if (segs.length <= 2) return p;
  return `…/${segs.slice(-2).join('/')}`;
}

export function basenameOf(p?: string | null): string | null {
  if (!p) return null;
  const segs = stripTrailingPathSeparators(p).split(/[\\/]/);
  return segs[segs.length - 1] || p;
}

export function humanizeAgentKind(k: AgentKind): string {
  switch (k) {
    case 'claude-code':
      return 'Claude';
    case 'codex':
      return 'Codex';
    case 'pi':
      return 'Pi';
    default: {
      const unreachable: never = k;
      return unreachable;
    }
  }
}

export function describeDestination(s: {
  targetSessionId?: string;
  workspaceKind?: 'project' | 'dialogue';
  workingDir?: string;
  useWorktree: boolean;
}, translate?: TFunction): { prefix: string; workingDir?: string } {
  if (s.targetSessionId) {
    const id = s.targetSessionId.slice(0, 8);
    return {
      prefix: translate?.('scheduler.presentation.destination.boundSession', {
        defaultValue: `Heartbeat to session ${id}`,
        id,
      }) ?? `Heartbeat to session ${id}`,
    };
  }
  if (s.workspaceKind === 'dialogue') {
    return {
      prefix: translate?.('scheduler.presentation.destination.newDialogue', {
        defaultValue: 'New dialogue',
      }) ?? 'New dialogue',
    };
  }
  const base = s.useWorktree
    ? translate?.('scheduler.presentation.destination.newWorktreeSession', {
        defaultValue: 'New worktree session',
      }) ?? 'New worktree session'
    : translate?.('scheduler.presentation.destination.newSession', {
        defaultValue: 'New session',
      }) ?? 'New session';
  if (!s.workingDir) return { prefix: base };
  return {
    prefix: translate?.('scheduler.presentation.destination.inDirectory', {
      defaultValue: `${base} in `,
      base,
    }) ?? `${base} in `,
    workingDir: s.workingDir,
  };
}

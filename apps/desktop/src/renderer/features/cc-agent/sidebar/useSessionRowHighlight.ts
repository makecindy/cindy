import type { CSSProperties } from 'react';

import { useRemindersSeen, type ReminderSession } from '@/lib/sessionReminderSeen';
import {
  isSessionReminderKind,
  useReminderFlash,
  useStrongReminderEnabled,
} from '@/lib/strongReminder';
import type { SidebarRightStatusKind } from './sidebarRightStatus';

export interface SessionHighlightProps {
  'data-session-tint'?: 'running' | 'awaiting' | 'error' | 'done';
  'data-session-reminder'?: 'flash' | 'steady';
  style?: CSSProperties;
}

export function sessionReminderProps(flashElapsedMs: number | null): SessionHighlightProps {
  if (flashElapsedMs === null) return { 'data-session-reminder': 'steady' };
  return {
    'data-session-reminder': 'flash',
    style: { '--session-reminder-delay': `${-flashElapsedMs}ms` } as CSSProperties,
  };
}

export function useSessionRowHighlight(
  rowKey: string,
  kind: SidebarRightStatusKind,
  suppressed: boolean,
  sessions: readonly ReminderSession[],
): SessionHighlightProps {
  const strong = useStrongReminderEnabled();
  const flashElapsedMs = useReminderFlash(`row:${rowKey}`, kind, suppressed);
  const seen = useRemindersSeen(sessions, kind);
  const reminding = strong && !seen;
  if (suppressed) return {};
  if (kind === 'running') return { 'data-session-tint': kind };
  if (!isSessionReminderKind(kind) || (kind === 'done' && !reminding)) return {};
  return {
    'data-session-tint': kind,
    ...(reminding ? sessionReminderProps(flashElapsedMs) : {}),
  };
}

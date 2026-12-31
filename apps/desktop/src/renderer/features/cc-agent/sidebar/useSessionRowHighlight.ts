import type { CSSProperties } from 'react';

import { useRemindersSeen } from '@/lib/sessionReminderSeen';
import {
  isSessionReminderKind,
  useReminderFlash,
  useStrongReminderEnabled,
  type ReminderSession,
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
  const seen = useRemindersSeen(sessions, kind);
  const flashElapsedMs = useReminderFlash(`row:${rowKey}`, seen ? null : kind, suppressed);
  const reminding = strong && !seen;
  if (suppressed) return {};
  if (kind === 'running') return { 'data-session-tint': kind };
  if (!isSessionReminderKind(kind) || (kind === 'done' && !reminding)) return {};
  return {
    'data-session-tint': kind,
    ...(reminding ? sessionReminderProps(flashElapsedMs) : {}),
  };
}

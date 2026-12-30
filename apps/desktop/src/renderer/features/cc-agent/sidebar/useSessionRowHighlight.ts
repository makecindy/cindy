import type { CSSProperties } from 'react';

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
): SessionHighlightProps {
  const strong = useStrongReminderEnabled();
  const flashElapsedMs = useReminderFlash(`row:${rowKey}`, kind, suppressed);
  if (suppressed) return {};
  if (kind === 'running') return { 'data-session-tint': kind };
  if (!isSessionReminderKind(kind) || (kind === 'done' && !strong)) return {};
  return {
    'data-session-tint': kind,
    ...(strong ? sessionReminderProps(flashElapsedMs) : {}),
  };
}

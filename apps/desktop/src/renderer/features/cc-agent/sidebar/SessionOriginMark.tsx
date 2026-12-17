import { CornerDownRight, Users } from 'lucide-react';
import { useStableTranslation as useTranslation } from '@/hooks/useStableTranslation';

import { Tip } from '@/components/ui/tooltip';
import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';

export interface SessionOriginMarkProps {
  session: Session;
  isActive?: boolean;
  size?: number;
  suppressTaskOrigin?: boolean;
  className?: string;
}

export function SessionOriginMark({
  session,
  isActive = false,
  size = 12,
  suppressTaskOrigin = false,
  className,
}: SessionOriginMarkProps) {
  const { t } = useTranslation();
  const toneClass = isActive
    ? 'text-sidebar-item-active-foreground/80'
    : 'text-[var(--cmd-palette-item-meta)]';

  if (session.orcaRemoteLead) {
    const lead = session.orcaRemoteLead;
    const device = lead.leadDeviceName || t('ccAgent.sessionHeader.orcaRemoteLeadUnknownDevice');
    const released = lead.releasedAt !== undefined;
    const label = released
      ? t('ccAgent.sessionHeader.orcaRemoteLeadReleased', { device })
      : t('ccAgent.sessionHeader.orcaRemoteLead', { device });
    const tip = released
      ? label
      : t('ccAgent.sessionHeader.orcaRemoteLeadTip', {
          device,
          lead: lead.leadTitle || device,
        });
    return (
      <Tip text={tip} side="right">
        <span
          role="img"
          aria-label={label}
          data-testid={`session-origin-orca-remote-${session.id}`}
          className={cn('inline-flex shrink-0 items-center justify-center', toneClass, className)}
        >
          <Users size={size} strokeWidth={1.8} aria-hidden="true" />
        </span>
      </Tip>
    );
  }

  const origin = suppressTaskOrigin ? null : session.createdBySession;
  if (!origin) return null;

  const title = origin.title?.trim();
  const device = origin.deviceName?.trim()
    || (origin.deviceId ? t('ccAgent.sessionHeader.orcaRemoteLeadUnknownDevice') : '');
  const tip = origin.deviceId
    ? title
      ? t('ccAgent.sidebar.origin.createdByRemoteTaskNamed', { device, title })
      : t('ccAgent.sidebar.origin.createdByRemoteTask', { device })
    : title
      ? t('ccAgent.sidebar.origin.createdByTaskNamed', { title })
      : t('ccAgent.sidebar.origin.createdByTask');

  return (
    <Tip text={tip} side="right">
      <span
        role="img"
        aria-label={tip}
        data-testid={`session-origin-task-${session.id}`}
        className={cn('inline-flex shrink-0 items-center justify-center', toneClass, className)}
      >
        <CornerDownRight size={size} strokeWidth={1.8} aria-hidden="true" />
      </span>
    </Tip>
  );
}

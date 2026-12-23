import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  getOrcaWorkersAttentionLabelKey,
  useOrcaWorkersUrgentAttentionTone,
} from '@/features/right-sidebar/plugins/orca-workers/OrcaWorkersAttentionIcon';
import { RightSidebarToggle, type RightSidebarToggleProps } from './RightSidebarToggle';

export interface RightSidebarToggleWithOrcaAttentionProps
  extends Omit<RightSidebarToggleProps, 'attentionBadge'> {
  sessionId: string | null;
}

function OrcaAttentionBadge({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const tone = useOrcaWorkersUrgentAttentionTone(sessionId);
  if (!tone) return null;
  return (
    <span
      role="img"
      aria-label={t(getOrcaWorkersAttentionLabelKey(tone))}
      className="pointer-events-none absolute -right-[3px] -top-[3px] inline-flex rounded-full"
      style={{ boxShadow: '0 0 0 1.5px var(--surface)' }}
    >
      <AttentionDot size={6} tone={tone} />
    </span>
  );
}

export function RightSidebarToggleWithOrcaAttention({
  sessionId,
  ...props
}: RightSidebarToggleWithOrcaAttentionProps) {
  return (
    <RightSidebarToggle
      {...props}
      attentionBadge={sessionId ? <OrcaAttentionBadge sessionId={sessionId} /> : undefined}
    />
  );
}

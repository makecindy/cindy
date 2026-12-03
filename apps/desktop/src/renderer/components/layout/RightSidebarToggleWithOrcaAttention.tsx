import { useTranslation } from 'react-i18next';

import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  getOrcaWorkersAttentionLabelKey,
  useOrcaWorkersAttentionTone,
} from '@/features/right-sidebar/plugins/orca-workers/OrcaWorkersAttentionIcon';
import { isSecondaryWindow } from '@/lib/secondaryWindow';
import { RightSidebarToggle, type RightSidebarToggleProps } from './RightSidebarToggle';

export interface RightSidebarToggleWithOrcaAttentionProps
  extends Omit<RightSidebarToggleProps, 'attentionBadge'> {
  sessionId: string | null;
}

function OrcaAttentionBadge({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const tone = useOrcaWorkersAttentionTone(sessionId, false, {
    includeUnacknowledgedDone: isSecondaryWindow(),
  });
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

/**
 * 仅在侧边栏收起且处于聊天会话内时订阅当前会话的协同提醒，
 * 避免 MainLayout 顶层因 Worker 状态变化而整树重渲染，也保持 RightSidebarToggle 纯 UI 零业务依赖。
 */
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

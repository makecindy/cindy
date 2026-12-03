import { useTranslation } from 'react-i18next';

import {
  getOrcaWorkersAttentionLabelKey,
  useOrcaWorkersAttentionTone,
} from '@/features/right-sidebar/plugins/orca-workers/OrcaWorkersAttentionIcon';
import {
  RightSidebarToggle,
  type RightSidebarToggleProps,
} from './RightSidebarToggle';

export interface RightSidebarToggleWithOrcaAttentionProps
  extends Omit<RightSidebarToggleProps, 'attentionTone' | 'attentionLabel'> {
  sessionId: string | null;
}

function SubscribedCollapsedRightSidebarToggle({
  sessionId,
  ...props
}: Omit<RightSidebarToggleWithOrcaAttentionProps, 'sessionId'> & { sessionId: string }) {
  const { t } = useTranslation();
  const tone = useOrcaWorkersAttentionTone(sessionId, false);
  return (
    <RightSidebarToggle
      {...props}
      attentionTone={tone}
      attentionLabel={tone ? t(getOrcaWorkersAttentionLabelKey(tone)) : undefined}
    />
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
  if (!props.collapsed || props.action === 'close' || !sessionId) {
    return <RightSidebarToggle {...props} />;
  }
  return <SubscribedCollapsedRightSidebarToggle {...props} sessionId={sessionId} />;
}

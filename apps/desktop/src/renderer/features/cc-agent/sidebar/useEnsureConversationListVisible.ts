import { useMatch, useNavigate } from 'react-router-dom';

import { useActiveMainView } from '@/hooks/useActiveMainView';

/**
 * 与 MachineSwitcherMenu 里选设备后的处理同一条规则（那边的写法被
 * machineSwitcherMenu.test.ts 按源码固定，这里供展示方式开关和设备标签使用；
 * 改规则时两处一起改）。
 *
 * 设备范围只作用于任务列表侧栏。范围标题和设备标签在所有非 rail 视图常驻，
 * 选设备后必须让过滤结果可见：
 *   - /settings 等非 view 路由 → navigateToView('cc-agent') 切回任务视图
 *     （与「新建 / 自动任务」行、搜索行 ensureConversationView 同一惯例；
 *     /skillhub、/issues 的侧栏本就复用同一份任务列表，no-op 也可见）；
 *   - doc-browse（/cc-agent/files/:sessionId，侧栏被换成文件树）→ 显式退回该
 *     任务的对话路由，侧栏恢复任务列表（navigateToView 对 /cc-agent/* 是 no-op，
 *     兜不住这个子路由）；/cc-agent 其余子路由侧栏都是任务列表，无需处理。
 */
export function useEnsureConversationListVisible(): () => void {
  const navigate = useNavigate();
  const { navigateToView } = useActiveMainView();
  const docBrowseMatch = useMatch('/cc-agent/files/:sessionId');
  return () => {
    const docSessionId = docBrowseMatch?.params.sessionId;
    if (docSessionId) {
      navigate(`/cc-agent/${docSessionId}`);
      return;
    }
    navigateToView('cc-agent');
  };
}

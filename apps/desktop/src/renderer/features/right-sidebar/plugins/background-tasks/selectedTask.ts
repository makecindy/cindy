/**
 * 「后台任务」面板当前打开的详情条目(纯函数)。
 *
 * 列表只是入口,详情不能依赖条目还在列表里:本机执行器(cindy_exec)或子 Agent 起的后台命令
 * 在对话里没有对应的 Bash 调用,只能从任务更新生成孤儿行;会话空闲后 listSessionTasks 不再
 * 列出已结束的孤儿,打开着的详情若只按列表查找,命令一结束就会消失,用户看不到最终输出与
 * 退出码。所以后台命令在列表里找不到时,改从最新的任务更新生成详情条目。
 */

import type { AgentTaskUpdate } from '@/lib/makerChatStore';
import type { SessionTaskItem } from './listSessionTasks';

/** 只有任务更新、没有对话里 Bash 调用的后台命令详情条目。 */
export function bashTaskItemFromUpdate(update: AgentTaskUpdate): SessionTaskItem {
  return {
    key: update.taskId,
    taskId: update.taskId,
    kind: 'bash',
    title: update.title ?? '',
    status: update.status,
    provider: update.provider,
    update,
    orderIndex: -1,
  };
}

export function resolveSelectedTaskItem(input: {
  selectedKey: string | null;
  running: readonly SessionTaskItem[];
  completed: readonly SessionTaskItem[];
  /** focusTaskId 未命中时合成的 workflow 详情(读 wf 文件兜底)。 */
  synthetic: SessionTaskItem | null;
  taskUpdates: ReadonlyMap<string, AgentTaskUpdate>;
}): SessionTaskItem | null {
  const { selectedKey, running, completed, synthetic, taskUpdates } = input;
  if (!selectedKey) return null;
  const listed =
    running.find((it) => it.key === selectedKey) ?? completed.find((it) => it.key === selectedKey);
  if (listed) return listed;
  const update = taskUpdates.get(selectedKey);
  if (update?.taskType === 'local_bash') return bashTaskItemFromUpdate(update);
  return synthetic?.key === selectedKey ? synthetic : null;
}

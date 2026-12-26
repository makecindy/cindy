import type { AgentTaskUpdate } from '@/lib/makerChatStore';
import type { SessionTaskItem } from './listSessionTasks';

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
  const launched = [...running, ...completed].filter((it) => it.kind === 'bash' && it.toolUseId === selectedKey);
  if (launched.length === 1) return launched[0];
  return synthetic?.key === selectedKey ? synthetic : null;
}

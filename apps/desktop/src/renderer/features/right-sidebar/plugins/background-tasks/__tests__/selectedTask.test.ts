/**
 * 「后台任务」面板打开着的详情条目。
 *
 * 依据(PR #16243 审阅):本机执行器起的后台命令在对话里没有 Bash 调用,只能从任务更新生成孤儿行;
 * 会话空闲后已结束的孤儿不再列出,打开着的详情若只按列表查找,命令一结束就消失。
 * 覆盖缺口:此前详情只认列表行。最小失败输入:选中的执行器命令转为 failed 且不在列表里。
 * tier: unit。
 */
import { describe, expect, it } from 'vitest';

import type { AgentTaskUpdate } from '@/lib/makerChatStore';
import type { SessionTaskItem } from '../listSessionTasks';
import { resolveSelectedTaskItem } from '../selectedTask';

const executorUpdate = (status: AgentTaskUpdate['status']): AgentTaskUpdate => ({
  provider: 'claude-code',
  taskId: 'bash_1',
  status,
  taskType: 'local_bash',
  title: '运行单测',
  description: 'pnpm test',
  ...(status === 'running' ? {} : { summary: 'Exit code 1' }),
});

describe('resolveSelectedTaskItem', () => {
  it('keeps an opened background command after it ends and leaves the list, using its latest update', () => {
    const running = executorUpdate('running');
    const listed: SessionTaskItem = {
      key: 'bash_1', taskId: 'bash_1', kind: 'bash', title: '运行单测', status: 'running',
      provider: 'claude-code', update: running, orderIndex: 3,
    };
    expect(resolveSelectedTaskItem({
      selectedKey: 'bash_1', running: [listed], completed: [], synthetic: null,
      taskUpdates: new Map([['bash_1', running]]),
    })).toBe(listed);

    // 结束后空闲会话不再列出这条孤儿命令:详情改用最新任务更新,带上终态与退出码摘要。
    const failed = executorUpdate('failed');
    const item = resolveSelectedTaskItem({
      selectedKey: 'bash_1', running: [], completed: [], synthetic: null,
      taskUpdates: new Map([['bash_1', failed]]),
    });
    expect(item).toMatchObject({ key: 'bash_1', kind: 'bash', status: 'failed', title: '运行单测', update: failed });
  });

  it('falls back to the focus workflow stand-in and returns nothing for unknown tasks', () => {
    const synthetic: SessionTaskItem = {
      key: 'wf_1', taskId: 'wf_1', kind: 'workflow', title: '', status: 'completed',
      provider: 'claude-code', orderIndex: -1,
    };
    const base = { running: [], completed: [], synthetic, taskUpdates: new Map<string, AgentTaskUpdate>() };
    expect(resolveSelectedTaskItem({ ...base, selectedKey: 'wf_1' })).toBe(synthetic);
    expect(resolveSelectedTaskItem({ ...base, selectedKey: 'gone' })).toBeNull();
    // 非后台命令的任务更新不合成命令详情。
    expect(resolveSelectedTaskItem({
      ...base,
      selectedKey: 'agent_1',
      taskUpdates: new Map([['agent_1', { provider: 'claude-code', taskId: 'agent_1', status: 'completed', taskType: 'local_agent' }]]),
    })).toBeNull();
  });
});

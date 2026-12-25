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
    expect(resolveSelectedTaskItem({
      ...base,
      selectedKey: 'agent_1',
      taskUpdates: new Map([['agent_1', { provider: 'claude-code', taskId: 'agent_1', status: 'completed', taskType: 'local_agent' }]]),
    })).toBeNull();
  });

  it('follows an opened launch to its task row only when exactly one background command owns the call', () => {
    const update = executorUpdate('running');
    const owner: SessionTaskItem = {
      key: 'bash_1', taskId: 'bash_1', kind: 'bash', title: '运行单测', status: 'running',
      provider: 'claude-code', toolUseId: 'tu_1', update, orderIndex: 0,
    };
    const base = { selectedKey: 'tu_1', completed: [], synthetic: null, taskUpdates: new Map([['bash_1', update]]) };
    expect(resolveSelectedTaskItem({ ...base, running: [owner] })).toBe(owner);
    expect(resolveSelectedTaskItem({ ...base, running: [owner, { ...owner, key: 'bash_2', taskId: 'bash_2' }] })).toBeNull();
    expect(resolveSelectedTaskItem({ ...base, running: [{ ...owner, toolUseId: 'tu_2' }] })).toBeNull();
    expect(resolveSelectedTaskItem({ ...base, running: [{ ...owner, toolUseId: undefined }] })).toBeNull();
    expect(resolveSelectedTaskItem({ ...base, running: [{ ...owner, kind: 'agent' }] })).toBeNull();
  });
});

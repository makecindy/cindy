import { describe, expect, it } from 'vitest';

import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

import type { SessionTaskItem } from '../listSessionTasks';
import { findUnconfirmedCommands } from '../unconfirmedCommands';

const item = (id: string, patch: Partial<SessionTaskItem> = {}): SessionTaskItem => ({
  key: `tu-${id}`, kind: 'bash', title: id, status: 'completed', provider: 'claude-code', toolUseId: `tu-${id}`, orderIndex: 0, ...patch,
});
const call = (id: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  clientId: `call-${id}`, role: 'tool_use', content: '', toolUseId: `tu-${id}`, toolName: 'Bash',
  toolInput: { command: 'x', run_in_background: true }, ...patch,
});
const result = (id: string, content = `Command running in background with ID: job-${id}.`): ChatMessage => ({
  clientId: `res-${id}`, role: 'tool_result', content, toolUseId: `tu-${id}`,
});
const update: AgentTaskUpdate = { provider: 'claude-code', taskId: 'job-a', status: 'failed' };
const none = new Map<string, AgentTaskUpdate>();

describe('findUnconfirmedCommands', () => {
  it('只选中仅有启动回执的后台命令', () => {
    const a = item('a');
    expect([...findUnconfirmedCommands([a], [call('a'), result('a')], none)]).toEqual([a]);
  });

  it.each([
    ['已有更新', item('a', { update }), [call('a'), result('a')], none],
    ['更新只登记了任务 ID', item('a'), [call('a'), result('a')], new Map([['job-a', update]])],
    ['有持久终态', item('a'), [call('a', { agentTaskStatus: 'completed' }), result('a')], none],
    ['失败', item('a', { status: 'failed' }), [call('a'), result('a')], none],
    ['停止', item('a', { status: 'stopped' }), [call('a'), result('a')], none],
    ['非 Bash', item('a', { kind: 'agent' }), [call('a'), result('a')], none],
    ['前台 Bash', item('a'), [call('a', { toolInput: { command: 'x' } }), result('a')], none],
    ['结果不是回执', item('a'), [call('a'), result('a', 'done')], none],
    ['调用不在窗口内', item('a'), [result('a')], none],
    ['批量结束通知', item('a'), [call('a'), result('a'), { clientId: 'remote-exec-bg:n', role: 'user', content: 'Background commands completed:\n- job-b (exit code 0)\n- job-a (exit code 1)' }], none],
    ['导入的任务通知', item('a'), [call('a'), result('a'), result('a', 'Background command "x" completed (exit code 0)')], none],
  ] as Array<[string, SessionTaskItem, ChatMessage[], Map<string, AgentTaskUpdate>]>)('%s 时不选中', (_name, target, messages, updates) => {
    expect(findUnconfirmedCommands([target], messages, updates).size).toBe(0);
  });

  it('同名任务再次启动后,终态只归最近一次启动', () => {
    const reader: ChatMessage = { ...call('q'), toolName: 'BashOutput', toolInput: { bash_id: 'job-a' } };
    const messages = [call('a'), result('a'), call('b'), result('b', 'Command running in background with ID: job-a.'), reader, result('q', '<status>completed</status>')];
    const a = item('a');
    const b = item('b');
    expect([...findUnconfirmedCommands([a, b], messages, none)]).toEqual([a]);
    expect([...findUnconfirmedCommands([a, item('b', { status: 'failed' })], messages, none)]).toEqual([a]);
    const updates = new Map([['job-a', { ...update, parentToolUseId: 'tu-b' }]]);
    expect([...findUnconfirmedCommands([a], messages, updates)]).toEqual([a]);
  });

  it('多条命令共用一次历史扫描,没有候选时不扫描', () => {
    const ids = Array.from({ length: 50 }, (_, index) => `n${index}`);
    let passes = 0;
    const messages = ids.flatMap((id) => [call(id), result(id)]);
    const iterate = messages[Symbol.iterator].bind(messages);
    messages[Symbol.iterator] = () => { passes += 1; return iterate(); };
    expect(findUnconfirmedCommands(ids.map((id) => item(id)), messages, none).size).toBe(50);
    expect(passes).toBe(1);
    expect(findUnconfirmedCommands([item('a', { update })], messages, none).size).toBe(0);
    expect(passes).toBe(1);
  });
});

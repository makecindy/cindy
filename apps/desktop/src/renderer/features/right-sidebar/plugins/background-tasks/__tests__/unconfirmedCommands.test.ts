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

  it.each([
    ['两次启动共用任务 ID', [call('a'), result('a'), call('b'), result('b', 'Command running in background with ID: job-a.')]],
    ['另一份回执缺少调用', [call('a'), result('a'), result('b', 'Command running in background with ID: job-a.')]],
    ['另一份回执缺少调用 ID', [{ ...result('b', 'Command running in background with ID: job-a.'), toolUseId: undefined }, call('a'), result('a')]],
    ['同一调用 ID 启动两次', [call('a'), result('a'), call('a', { clientId: 'call-again' })]],
    ['同一调用有两个任务 ID', [call('a'), result('a', 'Command running in background with ID: job-z.'), result('a')]],
  ] as Array<[string, ChatMessage[]]>)('%s 时,只带任务 ID 的更新不算确认', (_name, messages) => {
    const a = item('a');
    for (const status of ['running', 'completed', 'failed', 'stopped'] as const) {
      expect([...findUnconfirmedCommands([a], messages, new Map([['job-a', { ...update, status }]]))]).toEqual([a]);
    }
    expect(findUnconfirmedCommands([a], messages, new Map([['job-a', { ...update, parentToolUseId: 'tu-a' }]])).size).toBe(0);
  });

  describe('查询和停止命令的任务 ID 别名', () => {
    const ENDED = '<status>completed</status>';
    const KILLED = 'Successfully killed background command job-a';
    const isUnconfirmed = (toolName: string, toolInput: unknown, content: string) => {
      const query = call('q', { toolName, toolInput });
      return findUnconfirmedCommands([item('a')], [call('a'), result('a'), query, result('q', content)], none).size === 1;
    };

    it.each([
      ['BashOutput', ENDED, ['bash_id', 'task_id', 'shell_id']],
      ['KillShell', KILLED, ['shell_id', 'task_id', 'bash_id']],
    ] as Array<[string, string, [string, string, string]]>)('%s 按执行端的顺序读取', (toolName, content, fields) => {
      const [first, second, third] = fields;
      for (const field of fields) expect(isUnconfirmed(toolName, { [field]: 'job-a' }, content)).toBe(false);
      for (const [high, low] of [[first, second], [first, third], [second, third]]) {
        expect(isUnconfirmed(toolName, { [low]: 'job-z', [high]: 'job-a' }, content)).toBe(false);
        expect(isUnconfirmed(toolName, { [low]: 'job-a', [high]: 'job-z' }, content)).toBe(true);
        for (const missing of [undefined, null]) {
          expect(isUnconfirmed(toolName, { [high]: missing, [low]: 'job-a' }, content)).toBe(false);
        }
        for (const invalid of ['', ' ', 0, false, {}, ['job-a']]) {
          expect(isUnconfirmed(toolName, { [high]: invalid, [low]: 'job-a' }, content)).toBe(true);
          expect(isUnconfirmed(toolName, { [high]: 'job-a', [low]: invalid }, content)).toBe(false);
        }
      }
    });

    const STOPPED = JSON.stringify({
      message: 'Successfully stopped task: job-a (pnpm dev)',
      task_id: 'job-a',
      task_type: 'local_bash',
      command: 'pnpm dev',
    });
    const STOPPED_REMOTE = JSON.stringify({
      message: 'Successfully stopped background command job-a on host',
      task_id: 'job-a',
      task_type: 'local_bash',
    });
    const STOP_FAILED = JSON.stringify({
      message: "No background command with ID job-a is running on host for this session: it has already finished or been stopped, or it was never this session's.",
      task_id: 'job-a',
      task_type: 'local_bash',
    });

    it('TaskStop 按 task_id 优先于 shell_id 确认 SDK 的 JSON 停止结果', () => {
      expect(isUnconfirmed('TaskStop', { task_id: 'job-a' }, STOPPED)).toBe(false);
      expect(isUnconfirmed('TaskStop', { shell_id: 'job-a' }, STOPPED)).toBe(false);
      expect(isUnconfirmed('TaskStop', { shell_id: 'job-z', task_id: 'job-a' }, STOPPED)).toBe(false);
      expect(isUnconfirmed('TaskStop', { shell_id: 'job-a', task_id: 'job-z' }, STOPPED)).toBe(true);
      expect(isUnconfirmed('TaskStop', { task_id: 'job-a' }, STOPPED_REMOTE)).toBe(false);
      expect(isUnconfirmed('TaskStop', { task_id: 'job-a' }, 'No task found with ID: job-a')).toBe(true);
      expect(isUnconfirmed('TaskStop', { task_id: 'job-a' }, STOP_FAILED)).toBe(true);
      expect(isUnconfirmed('TaskStop', { task_id: 'job-a' }, JSON.stringify({
        message: 'Successfully stopped task: job-b (pnpm dev)',
        task_id: 'job-b',
        task_type: 'local_bash',
        command: 'pnpm dev',
      }))).toBe(true);
    });

    it.each(['KillShell', 'KillBash'])('%s 别名接受同样格式的 JSON 停止结果', (toolName) => {
      expect(isUnconfirmed(toolName, { task_id: 'job-a' }, STOPPED)).toBe(false);
      expect(isUnconfirmed(toolName, { shell_id: 'job-a' }, STOPPED)).toBe(false);
      expect(isUnconfirmed(toolName, { task_id: 'job-a' }, STOPPED_REMOTE)).toBe(false);
      expect(isUnconfirmed(toolName, { task_id: 'job-a' }, STOP_FAILED)).toBe(true);
    });

    it('KillBash 按 task_id 优先于 shell_id', () => {
      expect(isUnconfirmed('KillBash', { shell_id: 'job-z', task_id: 'job-a' }, STOPPED)).toBe(false);
      expect(isUnconfirmed('KillBash', { shell_id: 'job-a', task_id: 'job-z' }, STOPPED)).toBe(true);
    });

    it('TaskOutput 和无关工具不接受别名', () => {
      expect(isUnconfirmed('TaskOutput', { task_id: 'job-a' }, ENDED)).toBe(false);
      for (const field of ['bash_id', 'shell_id']) {
        expect(isUnconfirmed('TaskOutput', { [field]: 'job-a' }, ENDED)).toBe(true);
        expect(isUnconfirmed('mcp__demo__get', { [field]: 'job-a' }, ENDED)).toBe(true);
      }
    });

    it.each([
      ['BashOutput', ENDED],
      ['KillShell', KILLED],
    ])('%s 用别名查询重复使用的旧编号时,终态只归最近一次启动', (toolName, content) => {
      const a = item('a');
      const b = item('b');
      const query = [call('q', { toolName, toolInput: { task_id: 'job-a' } }), result('q', content)];
      const relaunch = [call('b'), result('b', 'Command running in background with ID: job-a.')];
      expect([...findUnconfirmedCommands([a, b], [call('a'), result('a'), ...query, ...relaunch], none)]).toEqual([b]);
      expect([...findUnconfirmedCommands([a, b], [call('a'), result('a'), ...relaunch, ...query], none)]).toEqual([a]);
    });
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

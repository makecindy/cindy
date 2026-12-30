import { describe, expect, it } from 'vitest';

import { UI_ACTION_TRIGGER_PREFIX } from '@cindy/maker-shared/synthetic-trigger';
import { makerChatStore, type AgentTaskUpdate } from '@/lib/makerChatStore';

import {
  formatBackgroundJobContinuationMessage,
  type BackgroundJobExitEvent,
} from '../../../../../../main/remote-agent/controller/backgroundJobWakeup';
import type { SessionTaskItem } from '../listSessionTasks';
import { findUnconfirmedCommands } from '../unconfirmedCommands';

type Row = Parameters<typeof makerChatStore.__mapServerMessagesForTest>[0][number];

const A = 'bash_aaaa1111';
const B = 'bash_bbbb2222';
const WAKE = 'remote-exec-bg:batch-1';
const exit = (id: string, patch: Partial<BackgroundJobExitEvent> = {}): BackgroundJobExitEvent =>
  ({ id, exitCode: 0, errored: false, ...patch });
const wakeText = (...jobs: BackgroundJobExitEvent[]) =>
  `${UI_ACTION_TRIGGER_PREFIX}${formatBackgroundJobContinuationMessage(jobs)}`;
const row = (second: number, clientId: string, role: string, content: unknown, toolUseId?: string): Row => ({
  id: clientId, clientId, sessionId: 'synthetic', role, content, ...(toolUseId ? { toolUseId } : {}),
  createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
}) as unknown as Row;
const tool = (second: number, id: string, toolName: string, input: Record<string, unknown>) =>
  row(second, `call-${id}`, 'tool_use', { toolName, toolUseId: `tu-${id}`, input }, `tu-${id}`);
const toolResult = (second: number, id: string, content: string) =>
  row(second, `res-${id}`, 'tool_result', content, `tu-${id}`);
const launch = (second: number, id: string, taskId: string) => [
  tool(second, id, 'Bash', { command: 'synthetic', run_in_background: true }),
  toolResult(second + 1, id, `Command running in background with ID: ${taskId}. Output is being written to: /tmp/synthetic/${taskId}.output. Use BashOutput with this ID to read new output, and KillShell to stop it.`),
];
const wake = (second: number, content: unknown, clientId = WAKE) => row(second, clientId, 'user', content);
const map = (rows: Row[]) => makerChatStore.__mapServerMessagesForTest(rows);
const unconfirmedWith = (updates: ReadonlyMap<string, AgentTaskUpdate>, rows: Row[], ...ids: string[]) => {
  const items = ids.map((id): SessionTaskItem => ({
    key: `tu-${id}`, kind: 'bash', title: id, status: 'completed', provider: 'claude-code', toolUseId: `tu-${id}`, orderIndex: 0,
  }));
  return [...findUnconfirmedCommands(items, map(rows), updates)].map((item) => item.title);
};
const unconfirmed = (rows: Row[], ...ids: string[]) => unconfirmedWith(new Map(), rows, ...ids);

describe('持久化的后台命令完成唤醒', () => {
  it('单条退出码 0 经消息归一化后确认完成', () => {
    expect(unconfirmed([...launch(0, 'a', A), wake(5, wakeText(exit(A)))], 'a')).toEqual([]);
  });

  it.each([
    ['非零退出', exit(A, { exitCode: 137 })],
    ['负退出码', exit(A, { exitCode: -1 })],
    ['退出码未知', exit(A, { exitCode: null })],
    ['启动失败', exit(A, { exitCode: null, errored: true })],
    ['超时', exit(A, { exitCode: null, timedOut: true })],
  ])('%s 单条和批量都保持未确认', (_name, job) => {
    const rows = [...launch(0, 'a', A), ...launch(2, 'b', B)];
    const [mapped] = map([wake(5, wakeText(job))]);
    expect(mapped.content).toBe('');
    expect(mapped).not.toHaveProperty('succeededBackgroundCommandIds');
    expect(unconfirmed([...rows, wake(5, wakeText(job))], 'a', 'b')).toEqual(['a', 'b']);
    expect(unconfirmed([...rows, wake(5, wakeText(job, exit(B)))], 'a', 'b')).toEqual(['a']);
    expect(unconfirmed([...rows, wake(5, wakeText(exit(B), job))], 'a', 'b')).toEqual(['a']);
  });

  it('批量唤醒只确认列出且退出码为 0 的命令', () => {
    const rows = [...launch(0, 'a', A), ...launch(2, 'b', B), ...launch(4, 'c', 'bash_cccc3333')];
    const jobs = [exit(A), exit(B, { exitCode: null, errored: true })];
    expect(unconfirmed([...rows, wake(8, wakeText(...jobs))], 'a', 'b', 'c')).toEqual(['b', 'c']);
  });

  it('归一化后正文为空,不带原文,重复映射的字段值相同', () => {
    const text = wakeText(exit(A), exit('bash_cccc3333', { exitCode: 1 }), exit(B));
    const [first] = map([wake(5, text)]);
    const [second] = map([wake(5, text)]);
    expect(first).toMatchObject({ content: '', isSyntheticTrigger: true, succeededBackgroundCommandIds: `${A} ${B}` });
    expect(JSON.stringify(first)).not.toMatch(/Background command|BashOutput|exit code|UI_ACTION_TRIGGER/);
    expect(Object.is(first.succeededBackgroundCommandIds, second.succeededBackgroundCommandIds)).toBe(true);
  });

  it.each([
    ['用户手写完整唤醒内容', 'user-1', wakeText(exit(A))],
    ['用户手写不带前缀的正文', 'user-1', formatBackgroundJobContinuationMessage([exit(A)])],
    ['其他合成消息', 'input-handoff-result:1', wakeText(exit(A))],
    ['唤醒后追加内容', WAKE, `${wakeText(exit(A))}\nmore`],
    ['唤醒前有其他内容', WAKE, `${UI_ACTION_TRIGGER_PREFIX}note ${formatBackgroundJobContinuationMessage([exit(A)])}`],
    ['只提到编号', WAKE, `${UI_ACTION_TRIGGER_PREFIX}Background command ${A} is still running.`],
    ['前后编号不一致', WAKE, wakeText(exit(A)).replace(`bash_id="${A}"`, `bash_id="${B}"`)],
    ['批量中编号重复', WAKE, wakeText(exit(A), exit(A, { exitCode: 1 }))],
    ['批量中有未知状态', WAKE, wakeText(exit(A), exit(B)).replace(`${B} (exit code 0)`, `${B} (running)`)],
  ])('%s 不算成功证据', (_name, clientId, content) => {
    const rows = [...launch(0, 'a', A), wake(5, content, clientId)];
    expect(map(rows).some((message) => 'succeededBackgroundCommandIds' in message)).toBe(false);
    expect(unconfirmed(rows, 'a')).toEqual(['a']);
  });

  it('旧唤醒不确认之后重复使用同一编号的启动', () => {
    const rows = [...launch(0, 'a', A), wake(3, wakeText(exit(A))), ...launch(5, 'b', A)];
    expect(unconfirmed(rows, 'a', 'b')).toEqual(['b']);
    expect(unconfirmed([wake(0, wakeText(exit(A))), ...launch(5, 'b', A)], 'b')).toEqual(['b']);
  });

  it('无法确定唤醒属于哪次启动时保持未确认', () => {
    const done = wake(9, wakeText(exit(A)));
    expect(unconfirmed([...launch(0, 'a', A), ...launch(3, 'b', A), done], 'a', 'b')).toEqual(['a', 'b']);
    const [, orphan] = launch(3, 'x', A);
    expect(unconfirmed([...launch(0, 'a', A), orphan, done], 'a')).toEqual(['a']);
    expect(unconfirmed([orphan, ...launch(5, 'a', A), done], 'a')).toEqual(['a']);
    const again = { ...launch(6, 'a', A)[0], id: 'call-again', clientId: 'call-again' };
    expect(unconfirmed([...launch(0, 'a', A), again, done], 'a')).toEqual(['a']);
    expect(unconfirmed([...launch(0, 'a', A), wake(3, wakeText(exit(A))), again], 'a')).toEqual(['a']);
  });

  it('按时间而不是到达顺序判断', () => {
    const early = wake(1, wakeText(exit(A)));
    const late = wake(9, wakeText(exit(A)));
    expect(unconfirmed([...launch(3, 'a', A), early], 'a')).toEqual(['a']);
    expect(unconfirmed([late, ...launch(3, 'a', A)], 'a')).toEqual([]);
  });

  it('不盖掉同一编号已有的其他任务更新', () => {
    const rows = [...launch(0, 'a', A), wake(5, wakeText(exit(A)))];
    const update: AgentTaskUpdate = { provider: 'claude-code', taskId: A, status: 'failed', parentToolUseId: 'tu-other' };
    expect(unconfirmedWith(new Map([[A, update]]), rows, 'a')).toEqual(['a']);
  });

  it('尚未持久化的隐藏唤醒原文不作为证据', () => {
    const [item] = [{ key: 'tu-a', kind: 'bash', title: 'a', status: 'completed', provider: 'claude-code', toolUseId: 'tu-a', orderIndex: 0 } as SessionTaskItem];
    for (const job of [exit(A), exit(A, { exitCode: 1 })]) {
      const pending = { clientId: WAKE, role: 'user' as const, content: wakeText(job), isPendingPersist: true };
      expect(findUnconfirmedCommands([item], [...map(launch(0, 'a', A)), pending], new Map()).size).toBe(1);
    }
  });

  it('重新读取的记录没有成功证据时,不保留旧证据', () => {
    const [before] = map([wake(5, wakeText(exit(A)))]);
    const [after] = map([wake(5, wakeText(exit(A, { exitCode: 1 })))]);
    expect(before).toHaveProperty('succeededBackgroundCommandIds', A);
    expect(makerChatStore.__hydratePersistedMessageForTest(before, after)).not.toHaveProperty('succeededBackgroundCommandIds');
    expect(makerChatStore.__hydratePersistedMessageForTest(before, map([wake(5, wakeText(exit(A)))])[0])).toBe(before);
  });

  it('其他命令的唤醒和工具报错都不确认结束', () => {
    const failedQuery = [
      tool(5, 'q', 'BashOutput', { bash_id: A }),
      toolResult(6, 'q', `No background command found with ID: ${A}`),
    ];
    const rows = [...launch(0, 'a', A), ...failedQuery];
    expect(unconfirmed(rows, 'a')).toEqual(['a']);
    expect(unconfirmed([...rows, wake(8, wakeText(exit(B)))], 'a')).toEqual(['a']);
    expect(unconfirmed([...rows, wake(8, wakeText(exit(A)))], 'a')).toEqual([]);
  });
});

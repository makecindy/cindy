// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import zh from '@/i18n/locales/zh-CN/common.json';
import type { BackgroundTaskOutputTailResult } from '../../../../../../shared/backgroundTaskOutput';

const h = vi.hoisted(() => ({
  rows: [] as unknown[],
  alive: [] as unknown[],
  readTail: vi.fn<
    (sessionId: string, taskId: string) => Promise<BackgroundTaskOutputTailResult>
  >(async () => ({ ok: false, reason: 'unavailable' })),
  listTasks: vi.fn(),
  text: (_key: string, _options?: Record<string, unknown>): string => '',
}));
vi.mock('react-i18next', async (original) => {
  const t = (key: string, options?: Record<string, unknown>) => h.text(key, options);
  return { ...(await original<typeof import('react-i18next')>()), useTranslation: () => ({ t }) };
});
vi.mock('@/lib/makerTransport', async (original) => ({
  ...(await original<typeof import('@/lib/makerTransport')>()),
  isRemoteSession: () => false,
  isRemoteSessionSticky: () => false,
  getSessionFor: vi.fn(async () => ({ agentKind: 'cc', remoteHostId: null, sdkSessionId: null })),
  listMessagesFor: vi.fn(async () => structuredClone(h.rows)),
  listSessionBackgroundTasksFor: h.listTasks,
  readBackgroundTaskOutputTailFor: h.readTail,
}));
vi.mock('@/lib/backgroundTaskStop', () => ({ canManageBackgroundTasks: () => true, stopBackgroundTask: vi.fn() }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => false, isSecondaryWindow: () => false }));

import { stopBackgroundTask } from '@/lib/backgroundTaskStop';
import { makerChatStore } from '@/lib/makerChatStore';
import { listMessagesFor } from '@/lib/makerTransport';
import { BackgroundTasksBody } from '../BackgroundTasksBody';
import { canLocateBashTaskInSession } from '../selectedTask';

h.text = (key, options) => {
  let node: unknown = zh;
  for (const part of key.split('.')) node = (node as Record<string, unknown> | undefined)?.[part];
  return typeof node === 'string'
    ? node.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? ''))
    : key;
};

const at = (seconds: number) => new Date(Date.parse('2026-12-07T03:00:00.000Z') + seconds * 1000).toISOString();
const toolUse = (id: string, seconds: number, toolName: string, input: Record<string, unknown>) => ({
  id: `call-${id}`, clientId: `call-${id}`, sessionId: 'x', role: 'tool_use', toolUseId: `tu-${id}`, createdAt: at(seconds),
  content: { toolName, toolUseId: `tu-${id}`, input },
});
const launch = (id: string, title: string, seconds: number) =>
  toolUse(id, seconds, 'Bash', { command: `run-${id}`, description: title, run_in_background: true });
const result = (id: string, seconds: number, content = `Command running in background with ID: job-${id}. Output is being written to: /tmp/job-${id}.output`) => ({
  id: `res-${id}-${seconds}`, clientId: `res-${id}-${seconds}`, sessionId: 'x', role: 'tool_result', toolUseId: `tu-${id}`, content, createdAt: at(seconds),
});

const UNCONFIRMED = '状态未确认';
let sequence = 0;
let sid = '';

const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(20); }); };
const emit = async (id: string, status: string, extra: Record<string, unknown> = {}) => {
  h.alive = status === 'running' ? [{ taskId: `job-${id}`, toolUseId: `tu-${id}`, taskType: 'local_bash' }] : [];
  await act(async () => {
    makerChatStore.__applyStreamEventForTest(sid, {
      sessionId: sid, type: 'agent_task_update', source: 'claude-code',
      data: { provider: 'claude-code', taskId: `job-${id}`, parentToolUseId: `tu-${id}`, taskType: 'local_bash', status, ...extra },
    } as CCAgentStreamEvent);
  });
  await flush();
};
const mount = async (
  state: {
    focusTaskId?: string | null;
    focusTaskKind?: 'bash' | null;
    focusTaskTitle?: string | null;
    focusTaskCommand?: string | null;
  } = {},
) => {
  const ctx = { sessionId: sid, patchState: vi.fn() } as never;
  const view = render(<BackgroundTasksBody state={state} ctx={ctx} active shellVisible />);
  await flush();
  return view;
};
const row = (id: string) => document.querySelector(`[data-background-task-row="${id}"]`)!;
const text = () => document.body.textContent ?? '';
const open = async (id: string) => { fireEvent.click(row(id).querySelector('button')!); await flush(); };

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse(at(600)) });
  sid = `panel-${++sequence}`;
  h.rows = [launch('a', '构建', 0), result('a', 1)];
  h.alive = [];
  h.readTail.mockClear();
  h.listTasks.mockReset();
  h.listTasks.mockImplementation(async () => ({ tasks: h.alive, pendingContinuations: 0 }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { getPendingInteractions: async () => [] }, deviceLink: {}, localDb: {},
  };
});
afterEach(() => {
  cleanup();
  makerChatStore.purgeSession(sid);
  vi.useRealTimers();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('BackgroundTasksBody 只有启动回执的后台命令', () => {
  it('列表单独分组,详情不声称已有结果', async () => {
    await mount();
    expect(text()).toBe(`${UNCONFIRMED}构建${UNCONFIRMED}`);
    await open('tu-a');
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toContain('已完成');
    expect(text()).not.toContain('最终结果');
    expect(text()).not.toContain('已收到这个结果');
  });

  it('不增加请求,也不提供停止按钮', async () => {
    await mount();
    await open('tu-a');
    expect(h.listTasks).toHaveBeenCalledTimes(1);
    expect(h.readTail).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

  it('迟到的更新让已打开的详情恢复真实状态', async () => {
    await mount();
    await open('tu-a');
    expect(text()).toContain(UNCONFIRMED);
    await emit('a', 'running');
    expect(text()).toContain('运行中');
    expect(text()).not.toContain(UNCONFIRMED);
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
    await emit('a', 'completed');
    expect(text()).toContain('已完成');
    expect(text()).toContain('最终结果');
    expect(text()).not.toContain(UNCONFIRMED);
  });

  it('重建时仍在运行的命令直接恢复为运行中', async () => {
    h.alive = [{ taskId: 'job-a', toolUseId: 'tu-a', taskType: 'local_bash' }];
    await mount();
    expect(text()).toContain('运行中');
    expect(text()).not.toContain(UNCONFIRMED);
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();
  });

  it.each([['completed', '已完成'], ['failed', '失败'], ['stopped', '已停止']])('明确的 %s 保持原样', async (status, label) => {
    await mount();
    await emit('a', 'running');
    await emit('a', status);
    expect(text()).toContain(`已完成构建${label}`);
    expect(text()).not.toContain(UNCONFIRMED);
  });

  it('与已有结果的命令分开显示', async () => {
    h.rows.push(launch('b', '测试', 10), result('b', 11), launch('c', '旧格式', 20), result('c', 21, 'done'));
    await mount();
    await emit('b', 'running');
    await emit('b', 'completed');
    expect(text().startsWith(`${UNCONFIRMED}构建${UNCONFIRMED}已完成`)).toBe(true);
    expect(row('job-b').textContent).toContain('已完成');
    expect(row('tu-c').textContent).toContain('已完成');
  });
});

describe('BackgroundTasksBody 历史中已有明确终态', () => {
  it.each([
    ['读取输出显示已结束', () => [toolUse('q', 5, 'BashOutput', { bash_id: 'job-a' }), result('q', 6, '<status>completed</status>\n<exit_code>0</exit_code>')]],
    ['任务输出显示失败', () => [toolUse('q', 5, 'TaskOutput', { task_id: 'job-a' }), result('q', 6, '<retrieval_status>success</retrieval_status>\n<status>failed</status>')]],
    ['已被停止', () => [toolUse('q', 5, 'KillShell', { shell_id: 'job-a' }), result('q', 6, 'Successfully killed background command job-a')]],
    ['结束通知', () => [{ id: 'n', clientId: 'remote-exec-bg:n', sessionId: 'x', role: 'user', content: 'Background command job-a completed (exit code 0).', createdAt: at(5) }]],
    ['同一调用又收到最终结果', () => [result('a', 5, 'build ok')]],
  ])('%s 时不改成未确认', async (_name, extra) => {
    h.rows.push(...extra());
    await mount();
    expect(row('tu-a').textContent).toContain('已完成');
    expect(text()).not.toContain(UNCONFIRMED);
  });

  const STOPPED_TASK = (taskId: string, command = 'run-a') => JSON.stringify({
    message: `Successfully stopped task: ${taskId} (${command})`,
    task_id: taskId,
    task_type: 'local_bash',
    command,
  });
  const STOPPED_REMOTE = (taskId: string) => JSON.stringify({
    message: `Successfully stopped background command ${taskId} on host`,
    task_id: taskId,
    task_type: 'local_bash',
  });
  const STOP_FAILED = (taskId: string) => JSON.stringify({
    message: `No background command with ID ${taskId} is running on host for this session: it has already finished or been stopped, or it was never this session's.`,
    task_id: taskId,
    task_type: 'local_bash',
  });

  it.each([
    ['TaskStop', 'task_id', STOPPED_TASK('job-a')],
    ['TaskStop', 'shell_id', STOPPED_TASK('job-a')],
    ['TaskStop', 'task_id', STOPPED_REMOTE('job-a')],
    ['KillShell', 'task_id', STOPPED_TASK('job-a')],
    ['KillShell', 'shell_id', STOPPED_TASK('job-a')],
    ['KillBash', 'task_id', STOPPED_TASK('job-a')],
    ['KillBash', 'shell_id', STOPPED_TASK('job-a')],
  ])('%s 的 JSON 停止结果确认后台命令已结束（%s）', async (toolName, field, content) => {
    h.rows.push(toolUse('q', 5, toolName, { [field]: 'job-a' }), result('q', 6, content));
    await mount();
    expect(row('tu-a').textContent).toContain('已完成');
    expect(text()).not.toContain(UNCONFIRMED);
  });

  it.each([
    ['TaskStop', 'task_id', STOP_FAILED('job-a')],
    ['KillShell', 'task_id', STOP_FAILED('job-a')],
    ['KillBash', 'task_id', STOP_FAILED('job-a')],
  ])('%s 的 JSON 失败结果不当作已停止（%s）', async (toolName, field, content) => {
    h.rows.push(toolUse('q', 5, toolName, { [field]: 'job-a' }), result('q', 6, content));
    await mount();
    expect(row('tu-a').textContent).toContain(UNCONFIRMED);
  });

  it('只有带隐藏前缀的持久化唤醒时不改成未确认,也不显示隐藏内容或增加请求', async () => {
    h.rows.push({ id: 'n', clientId: 'remote-exec-bg:n', sessionId: 'x', role: 'user', createdAt: at(5),
      content: '[UI_ACTION_TRIGGER]Background command job-a completed (exit code 0). Call BashOutput with bash_id="job-a" to read the remaining output and continue the task.' });
    await mount();
    expect(row('tu-a').textContent).toContain('已完成');
    expect(text()).not.toContain(UNCONFIRMED);
    expect(document.body.innerHTML).not.toMatch(/UI_ACTION_TRIGGER|BashOutput/);
    expect(h.listTasks).toHaveBeenCalledTimes(1);
    expect(h.readTail).not.toHaveBeenCalled();
  });

  it.each([
    ['非零退出', 'completed (exit code 1)', 'remaining'],
    ['退出码未知', 'exited (status unknown)', 'remaining'],
    ['启动失败', 'failed to start', 'remaining'],
    ['超时', 'timed out', 'partial'],
  ])('持久化唤醒为%s时,行和详情都不显示成功', async (_name, outcome, output) => {
    h.rows.push({ id: 'n', clientId: 'remote-exec-bg:n', sessionId: 'x', role: 'user', createdAt: at(5),
      content: `[UI_ACTION_TRIGGER]Background command job-a ${outcome}. Call BashOutput with bash_id="job-a" to read the ${output} output and continue the task.` });
    await mount();
    expect(text()).toBe(`${UNCONFIRMED}构建${UNCONFIRMED}`);
    await open('tu-a');
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toMatch(/已完成|最终结果|UI_ACTION_TRIGGER/);
  });

  it('另一会话的成功唤醒不影响当前会话', async () => {
    const own = h.rows;
    h.rows = [...own, { id: 'n', clientId: 'remote-exec-bg:n', sessionId: 'x', role: 'user', createdAt: at(5),
      content: '[UI_ACTION_TRIGGER]Background command job-a completed (exit code 0). Call BashOutput with bash_id="job-a" to read the remaining output and continue the task.' }];
    const other = sid;
    (await mount()).unmount();
    h.rows = own;
    sid = `panel-${++sequence}`;
    await mount();
    expect(makerChatStore.getSnapshot(other).messages.some((message) => message.clientId === 'remote-exec-bg:n')).toBe(true);
    makerChatStore.purgeSession(other);
    expect(text()).toBe(`${UNCONFIRMED}构建${UNCONFIRMED}`);
  });

  it.each([
    ['BashOutput', 'task_id', '<status>completed</status>'],
    ['BashOutput', 'shell_id', '<status>completed</status>'],
    ['KillShell', 'task_id', 'Successfully killed background command job-a'],
    ['KillShell', 'bash_id', 'Successfully killed background command job-a'],
  ])('没有任务更新时,%s 用 %s 得到的终态不改成未确认', async (toolName, field, content) => {
    h.rows.push(toolUse('q', 5, toolName, { [field]: 'job-a' }), result('q', 6, content));
    await mount();
    expect(row('tu-a').textContent).toContain('已完成');
    expect(text()).not.toContain(UNCONFIRMED);
  });

  it('只按任务 ID 到达的终态不改成未确认', async () => {
    await mount();
    await emit('a', 'completed', { parentToolUseId: undefined });
    expect(row('tu-a').textContent).toContain('已完成');
    expect(text()).not.toContain(UNCONFIRMED);
  });

  it.each([
    ['同名任务更早的结果', () => [toolUse('q', -5, 'BashOutput', { bash_id: 'job-a' }), result('q', -4, '<status>completed</status>')]],
    ['同名任务更早的结束通知', () => [{ id: 'n', clientId: 'remote-exec-bg:n', sessionId: 'x', role: 'user', content: 'Background command job-a completed (exit code 0).', createdAt: at(-5) }]],
    ['用户正文', () => [{ id: 'n', clientId: 'n', sessionId: 'x', role: 'user', content: 'Background command job-a completed (exit code 0).', createdAt: at(5) }]],
    ['用户粘贴的任务通知', () => [{ id: 'n', clientId: 'n', sessionId: 'x', role: 'user', content: '<task-notification><task-id>job-a</task-id></task-notification>', createdAt: at(5) }]],
    ['无关工具的同名参数', () => [toolUse('q', 5, 'mcp__demo__get', { task_id: 'job-a' }), result('q', 6, '<status>completed</status>')]],
    ['查询输出出错', () => [toolUse('q', 5, 'TaskOutput', { task_id: 'job-a' }), result('q', 6, '<tool_use_error>No task found with ID: job-a</tool_use_error>')]],
    ['停止命令出错', () => [toolUse('q', 5, 'KillShell', { shell_id: 'job-a' }), result('q', 6, 'No background command found with ID: job-a')]],
    ['输出正文里的状态文字', () => [toolUse('q', 5, 'BashOutput', { bash_id: 'job-a' }), result('q', 6, '<status>running</status>\n<output>\n<status>completed</status>\n</output>')]],
  ])('%s 不算这次启动的终态', async (_name, extra) => {
    h.rows.push(...extra());
    await mount();
    expect(row('tu-a').textContent).toContain(UNCONFIRMED);
    await open('tu-a');
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toContain('最终结果');
  });

  it('未确认行只用静态图标,数量与已完成行相同', async () => {
    h.rows.push(launch('c', '旧格式', 20), result('c', 21, 'done'));
    await mount();
    expect(row('tu-a').querySelectorAll('svg')).toHaveLength(row('tu-c').querySelectorAll('svg').length);
    expect(row('tu-a').querySelector('[class*="animate"]')).toBeNull();
  });

  it('读取输出显示仍在运行时不算终态', async () => {
    h.rows.push(toolUse('q', 5, 'BashOutput', { bash_id: 'job-a' }), result('q', 6, '<status>running</status>\n<output>(No new output)</output>'));
    await mount();
    expect(row('tu-a').textContent).toContain(UNCONFIRMED);
  });
});

describe('BackgroundTasksBody 只带任务 ID 的更新', () => {
  const FIRST = 'bash_aaaa1111';
  const SECOND = 'bash_bbbb2222';
  const receipt = (id: string, taskId: string, seconds: number) =>
    result(id, seconds, `Command running in background with ID: ${taskId}. Output is being written to: /tmp/synthetic/${taskId}.output. Use BashOutput with this ID to read new output, and KillShell to stop it.`);
  const alive = (taskId: string) => ({ taskId, taskType: 'local_bash', title: taskId });
  const emitTaskOnly = async (taskId: string, status: string) => {
    h.alive = status === 'running' ? [alive(taskId)] : [];
    await act(async () => {
      makerChatStore.__applyStreamEventForTest(sid, {
        sessionId: sid, type: 'agent_task_update', source: 'claude-code',
        data: { provider: 'claude-code', taskId, taskType: 'local_bash', status },
      } as CCAgentStreamEvent);
    });
    await flush();
  };
  const openedTask = () => document.querySelector('[data-bash-command-detail]')?.getAttribute('data-bash-command-detail');
  const stops = () => vi.mocked(stopBackgroundTask).mock.calls;

  beforeEach(() => {
    vi.mocked(stopBackgroundTask).mockReset();
    vi.mocked(stopBackgroundTask).mockResolvedValue(undefined as never);
    h.rows = [launch('a', '构建', 0), launch('b', '测试', 1), receipt('b', SECOND, 2), receipt('a', FIRST, 3)];
  });

  it.each([['running', '运行中'], ['completed', '已完成'], ['failed', '失败'], ['stopped', '已停止']])('已打开的未确认详情收到 %s 后保持打开', async (status, label) => {
    await mount();
    await open('tu-a');
    await emitTaskOnly(SECOND, 'failed');
    expect(openedTask()).toBe('tu-a');
    expect(text()).toContain(UNCONFIRMED);
    await emitTaskOnly(FIRST, status);
    expect(openedTask()).toBe(FIRST);
    expect(text()).toContain(label);
    expect(text()).not.toContain(UNCONFIRMED);
    const stop = screen.queryByRole('button', { name: '停止' });
    expect(Boolean(stop)).toBe(status === 'running');
    if (stop) fireEvent.click(stop);
    await flush();
    expect(stops()).toEqual(status === 'running' ? [[sid, FIRST]] : []);
  });

  it('任务快照晚于点击时详情保持打开', async () => {
    let release: (value: unknown) => void = () => {};
    h.listTasks.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    await mount();
    await open('tu-a');
    await act(async () => { release({ tasks: [alive(SECOND), alive(FIRST)], pendingContinuations: 0 }); });
    await flush();
    expect(openedTask()).toBe(FIRST);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await flush();
    expect(stops()).toEqual([[sid, FIRST]]);
  });

  it.each(['running', 'completed', 'failed', 'stopped'])('两次启动共用任务 ID 且收到 %s 时都保持未确认', async (status) => {
    h.rows = [launch('a', '构建', 0), receipt('a', FIRST, 1), launch('b', '测试', 2), receipt('b', FIRST, 3)];
    await mount();
    await emitTaskOnly(FIRST, status);
    for (const id of ['tu-a', 'tu-b']) {
      expect(row(id).textContent).toContain(UNCONFIRMED);
      expect(row(id).querySelector('button[aria-label="停止"]')).toBeNull();
    }
    expect(Boolean(row(FIRST))).toBe(status === 'running');
    await open('tu-a');
    expect(openedTask()).toBe('tu-a');
    expect(text()).toContain(UNCONFIRMED);
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });
});

describe('BackgroundTasksBody 通过 focusTaskId 定位后台命令', () => {
  const openedTask = () =>
    document.querySelector('[data-bash-command-detail]')?.getAttribute('data-bash-command-detail');

  it.each([
    ['running', '运行中'],
    ['completed', '已完成'],
    ['failed', '失败'],
    ['stopped', '已停止'],
  ] as const)('定位到 %s 状态的后台命令而不跳到其他命令', async (status, label) => {
    h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
    await emit('b', 'completed');
    await emit('a', status);
    await mount({ focusTaskId: 'job-a' });
    expect(openedTask()).toBe('job-a');
    expect(text()).toContain('构建');
    expect(text()).toContain(label);
    expect(text()).not.toContain('run-b');
  });

  it('历史回放带持久化 backgroundBashResult 时定位到命令详情', async () => {
    h.rows = [
      {
        ...launch('a', '构建', 0),
        agentMeta: {
          agentTaskStatus: 'failed',
          backgroundBashResult: { taskId: 'job-a', summary: 'exit code 2' },
        },
      },
      result('a', 1),
    ];
    await mount({ focusTaskId: 'job-a' });
    expect(openedTask()).toBe('job-a');
    expect(text()).toContain('构建');
    expect(text()).toContain('失败');
    expect(text()).toContain('2');
  });

  it('只剩聊天启动回执时也能定位到命令详情且不显示空白工作流', async () => {
    h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
    h.readTail.mockResolvedValueOnce({
      ok: true,
      text: 'receipt output line\n',
      size: 20,
      ageMs: 1_000,
      truncated: false,
    });
    await mount({ focusTaskId: 'job-a' });
    expect(openedTask()).toBe('job-a');
    expect(h.readTail).toHaveBeenCalledWith(sid, 'job-a');
    expect(text()).toContain('构建');
    expect(text()).toContain('run-a');
    expect(text()).toContain('receipt output line');
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toContain('暂无进度');
    expect(text()).not.toContain('run-b');
  });

  it('独立窗口消息晚于 focusTaskId 到达时仍会升级为命令详情', async () => {
    h.rows = [launch('a', '构建', 0), result('a', 1)];
    h.readTail.mockResolvedValueOnce({
      ok: true,
      text: 'delayed output line\n',
      size: 20,
      ageMs: 1_000,
      truncated: false,
    });
    type MessagesResult = Awaited<ReturnType<typeof listMessagesFor>>;
    let releaseMessages: (rows: MessagesResult) => void = () => {};
    vi.mocked(listMessagesFor).mockImplementationOnce(
      () => new Promise<MessagesResult>((resolve) => { releaseMessages = resolve; }),
    );
    await mount({ focusTaskId: 'job-a' });
    await act(async () => {
      releaseMessages(structuredClone(h.rows) as MessagesResult);
    });
    await flush();
    expect(openedTask()).toBe('job-a');
    expect(h.readTail).toHaveBeenCalledWith(sid, 'job-a');
    expect(text()).toContain('构建');
    expect(text()).toContain('run-a');
    expect(text()).toContain('delayed output line');
  });

  it('两条启动共用回执编号时不跳到任何一条命令', async () => {
    h.rows = [
      launch('a', '构建', 0),
      result('a', 1, 'Command running in background with ID: job-dup. Output is being written to: /tmp/job-dup.output'),
      launch('b', '测试', 2),
      result('b', 3, 'Command running in background with ID: job-dup. Output is being written to: /tmp/job-dup.output'),
    ];
    await mount({ focusTaskId: 'job-dup' });
    expect(openedTask()).toBeUndefined();
  });

  it.each([
    [
      '运行中任务更新',
      async () => {
        h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
        await emit('b', 'completed');
        await emit('a', 'running');
      },
      'job-a',
    ],
    [
      '已完成任务更新',
      async () => {
        h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
        await emit('b', 'completed');
        await emit('a', 'completed');
      },
      'job-a',
    ],
    [
      '失败任务更新',
      async () => {
        h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
        await emit('b', 'completed');
        await emit('a', 'failed');
      },
      'job-a',
    ],
    [
      '已停止任务更新',
      async () => {
        h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
        await emit('b', 'completed');
        await emit('a', 'stopped');
      },
      'job-a',
    ],
    [
      '无启动消息的已结束孤立任务更新',
      async () => {
        h.rows = [];
        await emit('a', 'completed', {
          parentToolUseId: undefined,
          title: '构建',
          description: 'run-a',
        });
      },
      'job-a',
    ],
    [
      '历史回放持久化 backgroundBashResult',
      async () => {
        h.rows = [
          {
            ...launch('a', '构建', 0),
            agentMeta: {
              agentTaskStatus: 'failed',
              backgroundBashResult: { taskId: 'job-a', summary: 'exit code 2' },
            },
          },
          result('a', 1),
          launch('b', '测试', 2),
          result('b', 3),
        ];
      },
      'job-a',
    ],
    [
      '仅聊天记录唯一启动回执',
      async () => {
        h.rows = [launch('a', '构建', 0), result('a', 1), launch('b', '测试', 2), result('b', 3)];
      },
      'job-a',
    ],
  ] as const)(
    '卡片判断能定位时右侧栏都能打开到同一条命令：%s',
    async (_label, setup, expectedDetailId) => {
      await setup();
      makerChatStore.ensureInitialMessages(sid);
      await flush();
      const snapshot = makerChatStore.getSnapshot(sid);
      expect(
        canLocateBashTaskInSession({
          taskId: 'job-a',
          messages: snapshot.messages,
          taskUpdates: snapshot.taskUpdates,
          isSessionStreaming: snapshot.isStreaming,
        }),
      ).toBe(true);
      await mount({ focusTaskId: 'job-a' });
      expect(openedTask()).toBe(expectedDetailId);
      expect(text()).toContain('构建');
      expect(text()).toContain('run-a');
      expect(text()).not.toContain('暂无进度');
      expect(text()).not.toContain('run-b');
    },
  );

  it('独立窗口历史未包含命令时仍按命令详情读取输出且不伪造完成状态', async () => {
    h.rows = [];
    h.readTail.mockResolvedValueOnce({
      ok: true,
      text: 'detached output line\n',
      size: 21,
      ageMs: 2_000,
      truncated: false,
    });
    await mount({
      focusTaskId: 'job-detached',
      focusTaskKind: 'bash',
      focusTaskTitle: '构建项目',
      focusTaskCommand: 'pnpm build',
    });
    expect(openedTask()).toBe('job-detached');
    expect(h.readTail).toHaveBeenCalledWith(sid, 'job-detached');
    expect(text()).toContain('构建项目');
    expect(text()).toContain('pnpm build');
    expect(text()).toContain('detached output line');
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toContain('已完成');
    expect(text()).not.toContain('最终结果');
    expect(text()).not.toContain('暂无进度');
    expect(screen.queryByRole('button', { name: '停止' })).toBeNull();
  });

  it('独立窗口占位命令输出不可读时展示现有不可用提示', async () => {
    h.rows = [];
    h.readTail.mockResolvedValueOnce({ ok: false, reason: 'not_found' });
    await mount({
      focusTaskId: 'job-missing-log',
      focusTaskKind: 'bash',
      focusTaskTitle: '构建项目',
      focusTaskCommand: 'pnpm build',
    });
    expect(openedTask()).toBe('job-missing-log');
    expect(h.readTail).toHaveBeenCalledWith(sid, 'job-missing-log');
    expect(text()).toContain('暂时看不到输出');
    expect(text()).toContain(UNCONFIRMED);
    expect(text()).not.toContain('已完成');
  });

  it('独立窗口占位命令在真实命令稍后到达时切换为真实项且列表不重复', async () => {
    h.rows = [];
    await mount({
      focusTaskId: 'job-a',
      focusTaskKind: 'bash',
      focusTaskTitle: '构建',
      focusTaskCommand: 'run-a',
    });
    expect(openedTask()).toBe('job-a');
    expect(text()).toContain(UNCONFIRMED);

    await emit('a', 'running', { title: '构建', description: 'run-a' });
    expect(openedTask()).toBe('job-a');
    expect(text()).toContain('运行中');
    expect(text()).not.toContain(UNCONFIRMED);
    expect(screen.getByRole('button', { name: '停止' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '返回' }));
    await flush();
    expect(document.querySelectorAll('[data-background-task-row]')).toHaveLength(1);
    expect(row('job-a').textContent).toContain('构建');
  });

  it('未带 focusTaskKind 时历史为空仍沿用工作流兜底行为', async () => {
    const getWorkflowProgress = vi.fn<
      (sessionId: string, taskId: string) => Promise<null>
    >(async () => null);
    (
      window as unknown as {
        electronAPI: {
          maker: {
            getPendingInteractions: () => Promise<unknown[]>;
            getWorkflowProgress: (sessionId: string, taskId: string) => Promise<null>;
          };
          deviceLink: Record<string, unknown>;
          localDb: Record<string, unknown>;
        };
      }
    ).electronAPI.maker.getWorkflowProgress = getWorkflowProgress;
    h.rows = [];
    await mount({ focusTaskId: 'wf-legacy' });
    expect(openedTask()).toBeUndefined();
    expect(getWorkflowProgress).toHaveBeenCalledWith(sid, 'wf-legacy');
    expect(text()).toContain('暂无进度');
  });
});

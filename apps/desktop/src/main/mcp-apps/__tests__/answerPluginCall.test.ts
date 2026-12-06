/*
 * 测试价值
 * - 生产入口与可观察结果：createAnswerPluginCall().call —— 组件按钮点击后执行端返回给查看端的
 *   结果，以及是否真的执行了插件工具。
 * - 依据：插件安全 §3「对话组件按钮」：只调用 Agent 可见的工具、先过任务权限、SSH 远程任务拒绝、
 *   插件撤权或换版本后不得执行；协议记录 plugin-answer-component-call.md。
 * - 覆盖缺口：新增执行端，原有交互页面测试不经过这条入口。
 * - 最小失败输入：remoteHostId 会话、模型不可见的工具、权限拒绝、授权后插件版本变化、畸形参数。
 * - tier：unit（端口全部为内存替身，无 Electron / 数据库）。
 */
import { describe, expect, it, vi } from 'vitest';
import { createAnswerPluginCall } from '../answerPluginCall.js';

type Session = { remoteHostId?: string | null; workingDir?: string | null; clearedAt?: unknown };

function setup(options: { session?: Session; resolve?: () => unknown; deny?: boolean } = {}) {
  const owner = {};
  const session: Session = options.session ?? { workingDir: '/work', clearedAt: null };
  const target = { ok: true, instance: 'procurement@1', revision: 'r1', ghostId: 'procurement', name: '采购', tool: { name: 'submit_request', description: 'Submit', parameters: { type: 'object' } } };
  const resolveTool = vi.fn(options.resolve ?? (() => target));
  const authorize = vi.fn(async (_input: unknown) => { if (options.deny) throw new Error('MCP_APP_TOOL_DENIED'); });
  const run = vi.fn(async (grant: { audience?: string; assertCurrent(): Promise<void> }) => {
    await grant.assertCurrent();
    return { content: [{ type: 'text' as const, text: JSON.stringify({ id: 'PR-1026', steps: [] }) }] };
  });
  const calls = createAnswerPluginCall<Session>({
    assertSession: async () => ({ owner, session }),
    resolveTool: resolveTool as never,
    authorize,
    run: run as never,
  });
  return { calls, resolveTool, authorize, run, target };
}
const request = { plugin: 'procurement', tool: 'submit_request', args: { department: 'Design', items: [{ name: 'Monitor', quantity: 3 }] } };

describe('answer-component plugin calls', () => {
  it('runs an Agent-visible tool only after the task permission check and returns the plugin JSON', async () => {
    const { calls, authorize, run } = setup();
    await expect(calls.call('renderer:1', 's1', request)).resolves.toEqual({ ok: true, result: { id: 'PR-1026', steps: [] } });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(authorize.mock.calls[0][0]).toMatchObject({
      sessionId: 's1',
      pluginCall: { ghost_id: 'procurement', tool: 'submit_request', args: request.args },
      tool: { name: 'submit_request', title: '采购 · submit_request' },
    });
    expect(run.mock.calls[0][0]).toMatchObject({ instance: 'procurement@1', revision: 'r1', sessionId: 's1', audience: 'model' });
    expect(authorize.mock.invocationCallOrder[0]).toBeLessThan(run.mock.invocationCallOrder[0]);
  });

  it('shows the plugin error message when the tool fails', async () => {
    const { calls, run } = setup();
    run.mockResolvedValueOnce({ isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, errorCode: 'OVER_BUDGET', message: '运营部本月剩余可用 21200 元' }) }] } as never);
    await expect(calls.call('renderer:1', 's1', request)).resolves.toEqual({ ok: false, message: '运营部本月剩余可用 21200 元' });
  });

  it.each([
    ['an SSH remote task', { session: { remoteHostId: 'ssh-1', workingDir: '/remote' } }, 'ANSWER_CALL_REMOTE_UNSUPPORTED'],
  ])('refuses %s before resolving or running anything', async (_label, options, code) => {
    const { calls, resolveTool, authorize, run } = setup(options);
    await expect(calls.call('renderer:1', 's1', request)).rejects.toThrow(code);
    expect(resolveTool).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('does not ask for permission or run a tool the Agent cannot call', async () => {
    const { calls, authorize, run } = setup({ resolve: () => ({ ok: false, errorCode: 'TOOL_NOT_FOUND', message: 'No tool save_record' }) });
    await expect(calls.call('renderer:1', 's1', request)).resolves.toEqual({ ok: false, message: 'No tool save_record' });
    expect(authorize).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('never runs when the user or reviewer denies the call', async () => {
    const { calls, run } = setup({ deny: true });
    await expect(calls.call('renderer:1', 's1', request)).resolves.toEqual({ ok: false, message: '' });
    expect(run).not.toHaveBeenCalled();
  });

  it('stops a call whose plugin changed version while the confirmation was open', async () => {
    let revision = 'r1';
    const { calls, authorize } = setup({ resolve: () => ({ ok: true, instance: 'procurement@1', revision, ghostId: 'procurement', tool: { name: 'submit_request' } }) });
    authorize.mockImplementationOnce(async () => { revision = 'r2'; });
    await expect(calls.call('renderer:1', 's1', request)).rejects.toThrow('ANSWER_CALL_CHANGED');
  });

  it.each([
    ['a tool name that is not an identifier', { ...request, tool: 'rm -rf' }],
    ['arguments that are not an object', { ...request, args: [1, 2] }],
    ['oversized arguments', { ...request, args: { text: 'x'.repeat(70_000) } }],
  ])('rejects %s', async (_label, raw) => {
    const { calls, run } = setup();
    await expect(calls.call('renderer:1', 's1', raw)).rejects.toThrow('ANSWER_CALL_INVALID_REQUEST');
    expect(run).not.toHaveBeenCalled();
  });
});

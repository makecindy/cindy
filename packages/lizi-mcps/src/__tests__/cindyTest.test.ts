import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer, type XdtHelperMcpSessionCtx } from '../lizi_xdtHelperMcpServer.js';
import type { LiziMcpSessionContext } from '../types.js';

const local: XdtHelperMcpSessionCtx = { agentKind: 'codex', workingDir: 'E:/project', sessionId: 'task', sessionInstanceId: 'instance' };
const input = { target: 'window', windowTitle: 'Demo', count: 5, goal: '完成第一关' };
const item = { name: '第一关', folder: '教程', input };

it('新建和修改均传递完整规则，缺项、空白、超长和未知字段在保存前拦截', async () => {
  const cindyTest = vi.fn(async () => ({ cases: [] }));
  const server = createXdtHelperMcpServer({ cindyTest }, local);
  const rules = { actWhen: '看到开始按钮时点击一次', stopWhen: '遇到付费提示', passWhen: '出现通关画面' };
  try {
    for (const change of [{ ...item, input: { ...input, rules } },
      { ...item, id: 'case', input: { ...input, rules: { ...rules, passWhen: '证'.repeat(800) } } }]) {
      const reply = await server.hostTools.call('save_test_case', change);
      expect(reply.isError).not.toBe(true);
      expect(cindyTest).toHaveBeenLastCalledWith(expect.anything(), { op: 'save', ...change }, undefined);
    }
    for (const invalid of [{ actWhen: '点击' }, { ...rules, extra: '无效' },
      ...Object.keys(rules).flatMap(key => ['  ', '字'.repeat(801)].map(value => ({ ...rules, [key]: value })))]) {
      const reply = await server.hostTools.call('save_test_case', { ...item, input: { ...input, rules: invalid } });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply.content)).toContain('INVALID_ARGS');
    }
    expect(cindyTest).toHaveBeenCalledTimes(2);
  } finally { await server.close(); }
});

it('手柄用例必须绑定窗口并设置完整规则', async () => {
  const cindyTest = vi.fn(async () => ({ cases: [] }));
  const server = createXdtHelperMcpServer({ cindyTest }, local);
  const rules = { actWhen: '前方可通行', stopWhen: '弹窗或遮挡', passWhen: '进入店内' };
  try {
    const save = (value: Record<string, unknown>) => server.hostTools.call('save_test_case', { ...item, input: value });
    const gamepad = { ...input, rules, control: 'gamepad' };
    expect((await save(gamepad)).isError).not.toBe(true);
    expect(cindyTest).toHaveBeenLastCalledWith(expect.anything(), { op: 'save', ...item, input: gamepad }, undefined);
    const tracked = { ...gamepad, tracking: true };
    expect((await save(tracked)).isError).not.toBe(true);
    expect(cindyTest).toHaveBeenLastCalledWith(expect.anything(), { op: 'save', ...item, input: tracked }, undefined);
    for (const change of [{ control: 'any' }, { rules: undefined }, { target: 'game', windowTitle: undefined },
      { tracking: true, control: undefined }, { tracking: false }, { tracking: 'yes' }]) {
      expect((await save({ ...gamepad, ...change })).isError).toBe(true);
    }
    expect(cindyTest).toHaveBeenCalledTimes(2);
  } finally { await server.close(); }
});

it('通过对话发现、查询、创建、修改、运行和删除测试用例', async () => {
  const cindyTest = vi.fn(async () => ({ cases: [] }));
  const server = createXdtHelperMcpServer({ cindyTest }, local);
  const client = new Client({ name: 'cindy-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const query = await client.callTool({ name: 'list_tools', arguments: { query: '黑盒测试' } });
    expect(JSON.stringify(query.content)).toContain('automations.cindy-test');
    const commands = [
      ['list_test_cases', {}, 'library'], ['list_test_targets', { target: 'android' }, 'targets'],
      ['save_test_case', item, 'save'], ['save_test_case', { ...item, id: 'case' }, 'save'],
      ['run_test_case', { id: 'case' }, 'runCase'], ['delete_test_case', { id: 'case' }, 'delete'],
    ] as const;
    for (const [name, args, op] of commands) {
      const reply = await client.callTool({ name: 'call_tool', arguments: { name, args } });
      expect(reply.isError).not.toBe(true);
      expect(cindyTest).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'task' }), { op, ...args }, expect.anything());
    }
  } finally {
    await client.close();
    await server.close();
  }
});

it('仅本次运行传递明确开启的前台和单模型选项，拒绝输入或模型覆盖', async () => {
  const cindyTest = vi.fn(async (_context: LiziMcpSessionContext, _payload: unknown) => ({ ok: true }));
  const server = createXdtHelperMcpServer({ cindyTest }, local);
  try {
    const run = (args: Record<string, unknown>) => server.hostTools.call('run_test_case', { id: 'case', ...args });
    for (const flags of [{ foreground: true }, { executionOnly: true }, { foreground: true, executionOnly: true }, {}]) {
      expect((await run(flags)).isError).not.toBe(true);
      expect(cindyTest.mock.calls.at(-1)?.[1]).toStrictEqual({ op: 'runCase', id: 'case', ...flags });
    }
    for (const invalid of [{ foreground: false }, { foreground: 'true' }, { executionOnly: false },
      { executionOnly: 1 }, { execution: { model: 'other' } }, { model: 'other' }, { x: 5, y: 6 },
      { pid: 42 }, { window_id: 9 }, { holdMs: 180 }, { foreground: { holdMs: 180 } }]) {
      const reply = await run(invalid);
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply.content)).toContain('INVALID_ARGS');
    }
    expect(cindyTest).toHaveBeenCalledTimes(4);
  } finally { await server.close(); }
});

it('拒绝未批准操作、外部调用和不匹配的输入', async () => {
  const context = { ...local };
  const cindyTest = vi.fn();
  const server = createXdtHelperMcpServer({
    cindyTest, authorizeCall: async (call) => call.tool === 'delete_test_case'
      ? { ok: false, errorCode: 'PERMISSION_DENIED', message: 'denied' } : { ok: true },
  }, { ...local, getSessionContext: () => context });
  try {
    const run = server.hostTools.call;
    expect((await run('delete_test_case', { id: 'case' })).isError).toBe(true);
    for (const value of [{ ...input, count: 0 }, { ...input, target: 'android' }, { ...input, model: 'override' },
      { target: 'site', url: 'file:///path', goal: 'do', count: 3 }]) {
      expect((await run('save_test_case', { ...item, input: value })).isError).toBe(true);
    }
    context.remoteHostId = 'ssh';
    expect((await run('list_test_cases', {})).isError).toBe(true);
    context.remoteHostId = undefined;
    context.sessionInstanceId = undefined;
    expect((await run('run_test_case', { id: 'case' })).isError).toBe(true);
    expect(cindyTest).not.toHaveBeenCalled();
  } finally { await server.close(); }
});

it('只返回受控错误，保留可操作的处理提示', async () => {
  const cindyTest = vi.fn();
  const server = createXdtHelperMcpServer({ cindyTest }, local);
  try {
    for (const code of ['MODELS_REQUIRED', 'WINDOW_NOT_FOUND', 'WINDOW_AMBIGUOUS', 'BUSY', 'private']) {
      cindyTest.mockRejectedValueOnce(new Error(code));
      const reply = await server.hostTools.call('run_test_case', { id: 'case' });
      expect(reply.isError).toBe(true);
      expect(JSON.stringify(reply.content)).toContain(code === 'private' ? 'CINDY_TEST_FAILED' : code);
      expect(JSON.stringify(reply.content)).not.toContain('private');
    }
  } finally { await server.close(); }
});

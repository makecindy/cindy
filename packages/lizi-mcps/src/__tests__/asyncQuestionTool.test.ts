import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer, type XdtHelperMcpDeps } from '../lizi_xdtHelperMcpServer.js';
import type { LiziMcpSessionContext } from '../types.js';

const parse = (result: unknown) => JSON.parse((result as { content: Array<{ text: string }> }).content[0].text);

async function connect(deps: XdtHelperMcpDeps, factoryKind: 'claude-code' | 'codex' | 'pi', getContext: () => LiziMcpSessionContext | undefined) {
  const server = createXdtHelperMcpServer(deps, { agentKind: factoryKind, workingDir: '', getSessionContext: getContext });
  const client = new Client({ name: 'async-question-test', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, close: async () => { await client.close(); await server.close(); } };
}

const questions = [{ question: 'Which scope?', options: [{ label: 'Personal' }, { label: 'Both' }] }];

describe.each(['claude-code', 'pi'] as const)('%s independent async question', (agentKind) => {
  it('discovers and calls the same tool with request-time identity and a pending-only receipt', async () => {
    let context: LiziMcpSessionContext | undefined = {
      agentKind, workingDir: '/repo', sessionId: 'task-1', sessionInstanceId: 'instance-1',
      mcpCallerKind: 'root', mcpCallerAttested: true, remoteHostId: 'ssh-host',
    };
    const receipt = { request_id: 'question-1', questions: [{ request_id: 'question-1', question: 'Which scope?' }], pending_count: 1 };
    const ask = vi.fn(() => receipt);
    const { client, close } = await connect({ askUserQuestionAsync: ask }, agentKind, () => context);
    const call = (args: Record<string, unknown>) => client.callTool({ name: 'ask_user_question_async', arguments: args });
    try {
      const prefix = await client.listTools();
      expect(prefix.tools.some((tool) => tool.name === 'ask_owner')).toBe(false);
      expect(prefix.tools.some((tool) => tool.name === 'ask_user_question_async')).toBe(true);
      const bypass = await client.callTool({ name: 'call_tool', arguments: { name: 'ask_user_question_async', args: { questions } } });
      expect(bypass.isError).toBe(true);
      expect(parse(await call({ questions }))).toEqual({ ok: true, ...receipt, status: 'pending' });
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'task-1', remoteHostId: 'ssh-host' }), questions);
      context = { ...context!, sessionId: 'task-2', sessionInstanceId: 'instance-2' };
      const freeform = [{ question: 'What is the context?' }];
      await call({ questions: freeform });
      expect(ask).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: 'task-2' }), freeform);
      context = undefined;
      expect(parse(await call({ questions })).errorCode).toBe('NO_SESSION_CONTEXT');
      expect(ask).toHaveBeenCalledTimes(2);
      for (const [mcpCallerKind, mcpCallerAttested] of [
        ['descendant', true], ['unknown', true], [undefined, true],
        ['root', false], ['root', undefined], [undefined, undefined],
      ] as const) {
        context = { agentKind, workingDir: '/repo', sessionId: 'task-2', sessionInstanceId: 'instance-2',
          mcpCallerKind, mcpCallerAttested };
        expect(parse(await call({ questions })).errorCode).toBe('ROOT_REQUIRED');
        expect(ask).toHaveBeenCalledTimes(2);
      }
      expect((await call({ questions, mcpCallerKind: 'root', mcpCallerAttested: true })).isError).toBe(true);
      context = { ...context!, mcpCallerKind: 'root', mcpCallerAttested: true };
      expect(parse(await call({ questions: [...questions, ...questions] })).status).toBe('pending');
      expect((await call({ questions, sessionId: 'spoofed' })).isError).toBe(true);
      expect((await call({})).isError).toBe(true);
      expect(ask).toHaveBeenCalledTimes(3);
      ask.mockImplementationOnce(() => { throw new Error('stale instance'); });
      expect(parse(await call({ questions })).errorCode).toBe('QUESTION_UNAVAILABLE');
      expect(await client.listTools()).toEqual(prefix);
    } finally { await close(); }
  });
});

it.each(['codex', 'claude-code'] as const)('keeps one choice entry per harness with a %s factory', async (factoryKind) => {
  let context: LiziMcpSessionContext = {
    agentKind: 'claude-code', workingDir: '/repo', sessionId: 'task', sessionInstanceId: 'instance',
    mcpCallerKind: 'root', mcpCallerAttested: true,
  };
  const ask = vi.fn(() => ({ request_id: 'question', questions: [{ request_id: 'question', question: 'Which scope?' }], pending_count: 1 }));
  const { client, close } = await connect({ askUserQuestionAsync: ask, manageUserQuestions: () => ({ questions: [] }) }, factoryKind, () => context);
  try {
    const claudePrefix = await client.listTools();
    for (const agentKind of ['codex', 'pi', 'unknown', 'claude-code', 'codex']) {
      context = { ...context, agentKind };
      const supported = agentKind === 'claude-code' || agentKind === 'pi';
      const { tools } = await client.listTools();
      const asyncQuestion = tools.find((t) => t.name === 'ask_user_question_async');
      const discoveryDescription = tools.find((t) => t.name === 'list_tools')?.description;
      expect(discoveryDescription?.includes('call manage_user_questions directly')).toBe(agentKind === 'codex');
      expect(asyncQuestion !== undefined).toBe(supported);
      expect(asyncQuestion?._meta?.['anthropic/alwaysLoad']).toBe(agentKind === 'claude-code' ? true : undefined);
      expect(tools.filter((t) => t._meta?.['anthropic/alwaysLoad'] === true).map((t) => t.name))
        .toEqual(agentKind === 'claude-code' ? ['ask_user_question_async'] : []);
      ask.mockClear();
      const result = await client.callTool({ name: 'ask_user_question_async', arguments: { questions } });
      expect(result.isError === true).toBe(!supported);
      expect(ask).toHaveBeenCalledTimes(supported ? 1 : 0);
      const alias = await client.callTool({ name: 'call_tool', arguments: { name: 'ask_user_question_async', args: { questions } } });
      expect(alias.isError).toBe(true);
    }
    context = { ...context, agentKind: 'claude-code' };
    expect(await client.listTools()).toEqual(claudePrefix);
  } finally { await close(); }
});
it.each(['codex', 'claude-code', 'pi'] as const)('%s discovers and calls scoped question management', async (agentKind) => {
  let context: LiziMcpSessionContext = { agentKind, workingDir: '/repo', sessionId: 'task',
    sessionInstanceId: 'instance', mcpCallerKind: 'root', mcpCallerAttested: true };
  const manage = vi.fn(() => ({ questions: [{ request_id: 'q1', question: 'Useful?', status: 'pending' as const }] }));
  const { client, close } = await connect({ manageUserQuestions: manage }, agentKind, () => context);
  const call = async (args: Record<string, unknown>) => parse(await client.callTool({ name: 'manage_user_questions', arguments: args }));
  try {
    const prefix = await client.listTools();
    expect(prefix.tools.some((t) => t.name === 'manage_user_questions')).toBe(true);
    expect(await call({ action: 'list' })).toMatchObject({ ok: true, questions: [{ request_id: 'q1' }] });
    await call({ action: 'withdraw', request_ids: ['q1'], reason: '已确认' });
    expect(manage).toHaveBeenLastCalledWith(context, { action: 'withdraw', request_ids: ['q1'], reason: '已确认' });
    expect(await call({ action: 'withdraw', request_ids: ['q1'] })).toMatchObject({ errorCode: 'INVALID_ARGS' });
    expect(await call({ action: 'withdraw', reason: '已确认' })).toMatchObject({ errorCode: 'INVALID_ARGS' });
    const tooLong = await client.callTool({ name: 'manage_user_questions',
      arguments: { action: 'withdraw', request_ids: ['q1'], reason: '长'.repeat(201) } });
    expect(tooLong.isError).toBe(true);
    expect(await call({ action: 'list', request_ids: ['q1'] })).toMatchObject({ errorCode: 'INVALID_ARGS' });
    const alias = await client.callTool({ name: 'call_tool', arguments: { name: 'manage_user_questions', args: { action: 'list' } } });
    expect(alias.isError).toBe(true);
    for (const mcpCallerKind of ['descendant', 'unknown', undefined] as const) {
      context = { ...context, mcpCallerKind };
      expect(await call({ action: 'withdraw', request_ids: ['q1'], reason: '已确认' })).toMatchObject({ errorCode: 'ROOT_REQUIRED' });
    }
    expect(manage).toHaveBeenCalledTimes(2);
    context = { ...context, mcpCallerKind: 'root' };
    manage.mockImplementationOnce(() => { throw new Error('stale instance'); });
    expect(await call({ action: 'list' })).toMatchObject({ errorCode: 'QUESTION_UNAVAILABLE' });
    expect(await client.listTools()).toEqual(prefix);
  } finally { await close(); }
});

it.each(['claude-code', 'pi'] as const)('blocks stale %s question calls until the same instance is released', async agentKind => {
  let context: LiziMcpSessionContext = {
    agentKind, workingDir: '/repo', sessionId: 'task', sessionInstanceId: 'instance',
    mcpCallerKind: 'root', mcpCallerAttested: true, vendorOptions: { orcaRole: null, orcaRemoteWorker: true },
  };
  const ask = vi.fn(() => ({ request_id: 'question', questions: [], pending_count: 1 }));
  const manage = vi.fn(() => ({ questions: [] }));
  const { client, close } = await connect({ askUserQuestionAsync: ask, manageUserQuestions: manage }, agentKind, () => context);
  const calls = [
    { name: 'ask_user_question_async', arguments: { questions } },
    { name: 'manage_user_questions', arguments: { action: 'list' } },
  ];
  try {
    const workerTools = (await client.listTools()).tools.map(tool => tool.name);
    for (const call of calls) {
      expect(workerTools.includes(call.name)).toBe(agentKind === 'pi');
      const response = await client.callTool(call);
      expect(response.isError).toBe(true);
      expect(parse(response)).toMatchObject({ errorCode: 'ORCA_WORKER_USER_QUESTION_NOT_ALLOWED',
        data: { hint: expect.stringContaining('send_to_lead') } });
      const gateway = await client.callTool({ name: 'call_tool', arguments: { name: call.name, args: call.arguments } });
      expect(gateway.isError).toBe(true);
      expect(parse(gateway).errorCode).toBe('ORCA_WORKER_USER_QUESTION_NOT_ALLOWED');
    }
    expect(ask).not.toHaveBeenCalled();
    expect(manage).not.toHaveBeenCalled();
    context = { ...context, vendorOptions: { orcaRemoteWorker: false } };
    const releasedTools = (await client.listTools()).tools.map(tool => tool.name);
    for (const call of calls) {
      expect(releasedTools).toContain(call.name);
      expect(parse(await client.callTool(call))).toMatchObject({ ok: true });
    }
    expect(ask).toHaveBeenCalledOnce();
    expect(manage).toHaveBeenCalledOnce();
  } finally {
    await close();
  }
});

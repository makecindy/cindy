import { describe, expect, it, vi } from 'vitest';
import type { AcpLineTransport } from './line-transport.js';
import {
  AcpNativeSessionUnsupportedError,
  attachAcpNativeSession,
  listAcpNativeSessions,
} from './native-sessions.js';
import { asRecord, type AcpRecord } from './protocol.js';
import { AcpAuthRequiredError, openAcpSession } from './session.js';

const clientInfo = { name: 'test', version: '0.0.0' };
const sourcePlugin = { pluginId: 'sample-plugin', name: 'Sample Engine' };
const chunk = (sessionUpdate: string, value: string, messageId?: string) =>
  ({ sessionUpdate, content: { type: 'text', text: value }, ...(messageId ? { messageId } : {}) });

type Reply = (params: AcpRecord, update: (update: AcpRecord, sessionId?: string) => void) => unknown;

function engine(agentCapabilities: AcpRecord, replies: Record<string, Reply> = {}) {
  const lines = new Set<(line: string) => void>();
  const calls: Array<{ method: string; params: AcpRecord }> = [];
  const close = vi.fn(async () => {});
  const send = (message: AcpRecord) => { for (const line of [...lines]) line(JSON.stringify({ jsonrpc: '2.0', ...message })); };
  const transport: AcpLineTransport = {
    write(line) {
      const { id, method, params } = JSON.parse(line) as { id?: number; method?: string; params?: AcpRecord };
      if (id === undefined || !method) return;
      calls.push({ method, params: params ?? {} });
      const reply = method === 'initialize'
        ? () => ({ protocolVersion: 1, agentCapabilities, authMethods: [{ id: 'login', name: 'Login' }] })
        : replies[method];
      queueMicrotask(() => {
        try {
          if (!reply) throw Object.assign(new Error('Method not found'), { code: -32601 });
          const result = reply(params ?? {}, (update, sessionId = 'native-1') =>
            send({ method: 'session/update', params: { sessionId, update } }));
          if (result !== undefined) send({ id, result });
        } catch (error) {
          send({ id, error: { code: (error as { code?: number }).code ?? -32603, message: (error as Error).message } });
        }
      });
    },
    onLine(listener) { lines.add(listener); return () => lines.delete(listener); },
    onClose: () => () => {},
    close,
  };
  return { transport, close, calls, methods: () => calls.map((call) => call.method) };
}

const listing = { sessionCapabilities: { list: {} }, loadSession: true };
const attach = (transport: AcpLineTransport) =>
  attachAcpNativeSession({ transport, clientInfo, sessionId: 'native-1', cwd: '/work/app', sourcePlugin });

describe('listing sessions an ACP engine already has', () => {
  it('does not call session/list unless the engine declares it', async () => {
    const agent = engine({ loadSession: true });
    expect(await listAcpNativeSessions({ transport: agent.transport, clientInfo }))
      .toEqual({ supported: false, access: 'load', sessions: [], truncated: false });
    expect(agent.methods()).toEqual(['initialize']);
    expect(agent.close).toHaveBeenCalledOnce();
  });

  it('follows opaque cursors, keeps the folder filter and drops unusable entries', async () => {
    const agent = engine({ sessionCapabilities: { list: {}, resume: {} } }, {
      'session/list': ({ cursor }) => cursor === undefined
        ? { sessions: [
            { sessionId: 'a', cwd: '/work/app', title: ' First ', updatedAt: '2026-01-02T03:04:05Z' },
            { sessionId: 'no-folder' },
          ], nextCursor: 'page 2' }
        : { sessions: [{ sessionId: 'b', cwd: '/work/app', updatedAt: 'not a date' }] },
    });
    expect(await listAcpNativeSessions({ transport: agent.transport, clientInfo, cwd: '/work/app/' })).toEqual({
      supported: true, access: 'resume', truncated: false,
      sessions: [
        { sessionId: 'a', cwd: '/work/app', title: 'First', updatedAt: Date.parse('2026-01-02T03:04:05Z') },
        { sessionId: 'b', cwd: '/work/app' },
      ],
    });
    expect(agent.calls.slice(1).map((call) => call.params)).toEqual([
      { cwd: '/work/app' }, { cwd: '/work/app', cursor: 'page 2' },
    ]);
  });

  it.each([
    { name: 'a later page fails', later: () => { throw new Error('boom'); } },
    { name: 'the engine repeats a cursor', later: () => ({ sessions: [], nextCursor: 'again' }) },
  ])('keeps what it has and marks the list incomplete when $name', async ({ later }) => {
    const agent = engine(listing, {
      'session/list': ({ cursor }) => cursor === undefined
        ? { sessions: [{ sessionId: 'a', cwd: '/work' }], nextCursor: 'again' } : later(),
    });
    const result = await listAcpNativeSessions({ transport: agent.transport, clientInfo });
    expect(result).toMatchObject({ truncated: true, sessions: [{ sessionId: 'a' }] });
    expect(agent.methods().filter((method) => method === 'session/list')).toHaveLength(2);
  });

  it('says the list is incomplete when one page alone exceeds what is kept', async () => {
    const sessions = Array.from({ length: 2_001 }, (_, index) => ({ sessionId: `s${index}`, cwd: '/work' }));
    const agent = engine(listing, { 'session/list': () => ({ sessions }) });
    const result = await listAcpNativeSessions({ transport: agent.transport, clientInfo });
    expect(result.truncated).toBe(true);
    expect(result.sessions).toHaveLength(2_000);
  });

  it('reports a sign-in requirement and a silent engine, and always stops the process', async () => {
    const signedOut = engine(listing, { 'session/list': () => { throw Object.assign(new Error('login'), { code: -32000 }); } });
    await expect(listAcpNativeSessions({ transport: signedOut.transport, clientInfo })).rejects.toBeInstanceOf(AcpAuthRequiredError);
    const silent = engine(listing, { 'session/list': () => undefined });
    await expect(listAcpNativeSessions({ transport: silent.transport, clientInfo, pageTimeoutMs: 5 }))
      .rejects.toThrow('did not answer');
    expect(signedOut.close).toHaveBeenCalledOnce();
    expect(silent.close).toHaveBeenCalledOnce();
  });
});

describe('attaching to a session an ACP engine already has', () => {
  it('loads instead of resuming and returns the replay once, in order', async () => {
    const agent = engine({ loadSession: true, sessionCapabilities: { resume: {}, close: {} } }, {
      'session/load': (_params, update) => {
        update(chunk('user_message_chunk', 'first ', 'u1'));
        update({ sessionUpdate: 'usage_update', used: 1, size: 2 });
        update(chunk('user_message_chunk', 'question', 'u1'));
        update(chunk('agent_thought_chunk', 'hmm'));
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' });
        update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawInput: { path: 'a.ts' },
          content: [{ type: 'content', content: { type: 'text', text: 'file body' } }] });
        update(chunk('agent_message_chunk', 'from a child'), 'child');
        update(chunk('agent_message_chunk', 'first '));
        update(chunk('agent_message_chunk', 'answer'));
        update({ sessionUpdate: 'session_info_update', title: 'Named by the engine' });
        update(chunk('user_message_chunk', 'second question', 'u2'));
        update(chunk('agent_message_chunk', 'second answer'));
        return {};
      },
    });
    const result = await attach(agent.transport);
    expect(result).toMatchObject({ method: 'session/load', title: 'Named by the engine' });
    expect(result.history.map((message) => [message.role, 'text' in message ? message.text : asRecord(message.content).input])).toEqual([
      ['user', 'first question'], ['thinking', 'hmm'], ['tool_use', { path: 'a.ts' }], ['tool_result', 'file body'],
      ['assistant', 'first answer'], ['user', 'second question'], ['assistant', 'second answer'],
    ]);
    expect(result.history[0]).toMatchObject({ sourcePlugin });
    expect(agent.calls.slice(1)).toEqual([
      { method: 'session/load', params: { sessionId: 'native-1', cwd: '/work/app', mcpServers: [] } },
    ]);
    expect(agent.close).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'waits longer for a one-time replay when later restores can resume', sessionCapabilities: { resume: {} }, waits: true },
    { name: 'gives up as early as a later restore would when it must load every time', sessionCapabilities: {}, waits: false },
  ])('$name', async ({ sessionCapabilities, waits }) => {
    vi.useFakeTimers();
    try {
      let settled = false;
      const agent = engine({ loadSession: true, sessionCapabilities }, { 'session/load': () => undefined });
      const attached = attach(agent.transport).catch(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(61_000);
      expect(settled).toBe(!waits);
      await vi.advanceTimersByTimeAsync(60_000);
      await attached;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resumes when that is all the engine offers and reports no history', async () => {
    const agent = engine({ sessionCapabilities: { resume: {} } }, { 'session/resume': () => ({}) });
    expect(await attach(agent.transport)).toEqual({ method: 'session/resume', history: [] });
  });

  it('never starts a new session when the engine cannot continue one or refuses to', async () => {
    const listOnly = engine({ sessionCapabilities: { list: {} } });
    await expect(attach(listOnly.transport)).rejects.toBeInstanceOf(AcpNativeSessionUnsupportedError);
    const refusing = engine({ loadSession: true, sessionCapabilities: { resume: {} } }, {
      'session/load': () => { throw Object.assign(new Error('session is gone'), { code: -32002 }); },
    });
    await expect(attach(refusing.transport)).rejects.toThrow('session is gone');
    expect(listOnly.methods()).toEqual(['initialize']);
    expect(refusing.methods()).toEqual(['initialize', 'session/load']);
    expect(refusing.close).toHaveBeenCalledOnce();
  });

  it('leaves an ordinary restore silent even when the engine only supports session/load', async () => {
    const agent = engine({ loadSession: true }, {
      'session/load': (_params, update) => {
        update(chunk('user_message_chunk', 'old question', 'u1'));
        update(chunk('agent_message_chunk', 'old answer'));
        return {};
      },
    });
    const session = await openAcpSession({ transport: agent.transport, clientInfo, cwd: '/work/app', resumeSessionId: 'native-1' });
    const events: string[] = [];
    const reading = (async () => { for await (const event of session.events()) events.push(event.type); })();
    await session.close();
    await reading;
    expect(session.resumeOutcome).toBe('loaded');
    expect(events).not.toContain('user_message');
    expect(events).not.toContain('text');
  });

  it('keeps each tool_use and tool_result occurrence intact when session/load reuses a toolCallId across turns', async () => {
    const agent = engine({ loadSession: true, sessionCapabilities: { resume: {} } }, {
      'session/load': (_params, update) => {
        update(chunk('user_message_chunk', 'first question', 'u1'));
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' });
        update({
          sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawInput: { path: 'a.ts' },
          content: [{ type: 'content', content: { type: 'text', text: 'first body' } }],
        });
        update(chunk('agent_message_chunk', 'first answer'));
        update(chunk('user_message_chunk', 'second question', 'u2'));
        update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read', kind: 'read', status: 'pending' });
        update({
          sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', rawInput: { path: 'b.ts' },
          content: [{ type: 'content', content: { type: 'text', text: 'second body' } }],
        });
        update(chunk('agent_message_chunk', 'second answer'));
        return {};
      },
    });
    const result = await attach(agent.transport);
    expect(result.history.map((message) => [
      message.role,
      'text' in message ? message.text : asRecord(message.content).input,
    ])).toEqual([
      ['user', 'first question'],
      ['tool_use', { path: 'a.ts' }],
      ['tool_result', 'first body'],
      ['assistant', 'first answer'],
      ['user', 'second question'],
      ['tool_use', { path: 'b.ts' }],
      ['tool_result', 'second body'],
      ['assistant', 'second answer'],
    ]);
  });
});

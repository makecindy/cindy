// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import type { HostConnectionState } from '@cindy/maker-shared/host-event-stream';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '../../contexts/dataOwnerGeneration';
import { sessionCreateIntent } from '../sessionCreateIntent';
import { useMakerSession } from '../useMakerSession';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

it('experimental create fixes the id before dispatch and reuses it after partial success and remount', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const opts = { agentKind: 'pi' as const, model: 'm', workingDir: '~/registered-project/' };
  const rows = new Set<string>();
  const live = new Set<string>();
  const attempts: string[] = [];
  const subscribe = () => () => {};
  const resolveWorkspaceKind = vi.fn().mockResolvedValueOnce('dialogue').mockResolvedValue('project');
  const createSession = vi.fn(async (input: typeof opts & { id: string; workspaceKind?: string }) => {
    expect(input.id).toEqual(expect.any(String));
    attempts.push(input.id);
    rows.add(input.id);
    if (attempts.length === 1) throw new Error('engine could not start');
    live.add(input.id);
    if (attempts.length === 2) throw new Error('response lost');
    return { sessionId: input.id, agentKind: input.agentKind, workDir: input.workingDir, capabilities: {} };
  });
  vi.stubGlobal('electronAPI', { hostClientMode: true, hostConnection: { onStateChanged(cb: (s: unknown) => void) { cb({ status: 'connected', instanceId: 'fixture' }); return () => {}; } }, maker: {
    resolveWorkspaceKind, createSession, onEvent: subscribe, onInteractionRequest: subscribe, onStatusChanged: subscribe,
  } });
  setDataOwnerGeneration('a', 1);
  let view = renderHook(useMakerSession);
  await act(async () => {
    const both = await Promise.allSettled([view.result.current.createSession(opts), view.result.current.createSession(opts)]);
    expect(both.map(r => r.status)).toEqual(['rejected', 'rejected']);
  });
  expect(createSession).toHaveBeenCalledTimes(1);
  view.unmount();
  view = renderHook(useMakerSession);
  await act(async () => { await expect(view.result.current.createSession(opts)).rejects.toThrow('response lost'); });
  await act(async () => { await view.result.current.createSession(opts); });
  expect(createSession.mock.calls.map(([call]) => call.workspaceKind)).toEqual(['dialogue', 'dialogue', 'dialogue']);
  expect(resolveWorkspaceKind).toHaveBeenCalledExactlyOnceWith(opts.workingDir);
  expect(rows.size).toBe(1);
  expect(live.size).toBe(1);
  expect(view.result.current.session?.sessionId).toBe(attempts[0]);
  createSession.mockRejectedValueOnce(new Error('hold'));
  await act(async () => { await expect(view.result.current.createSession(opts)).rejects.toThrow('hold'); });
  const previous = createSession.mock.calls.at(-1)?.[0].id;
  setDataOwnerGeneration('a', 3);
  await act(async () => { await view.result.current.createSession(opts); });
  expect(attempts.at(-1)).not.toBe(previous);
  expect(createSession.mock.calls.at(-1)?.[0].workspaceKind).toBe('project');
});

it('delivers each dispatched Host creation when different directories overlap in one scope', async () => {
  const create = sessionCreateIntent<string>({
    storage: sessionStorage,
    scope: () => 'scope-a',
    newId: vi.fn().mockReturnValueOnce('task-a').mockReturnValueOnce('task-b'),
    workspaceKind: async () => 'project',
    digest: async value => value,
  });
  const firstDispatched = Promise.withResolvers<void>();
  const secondDispatched = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<void>();
  const secondReply = Promise.withResolvers<void>();
  const rows = new Set<string>();
  const sendFirst = vi.fn(async (id: string) => {
    rows.add(id);
    firstDispatched.resolve();
    await firstReply.promise;
    return id;
  });
  const sendSecond = vi.fn(async (id: string) => {
    rows.add(id);
    secondDispatched.resolve();
    await secondReply.promise;
    return id;
  });
  const first = create({ workingDir: '/first' }, sendFirst);
  await firstDispatched.promise;
  const second = create({ workingDir: '/second' }, sendSecond);
  await secondDispatched.promise;
  const savedSecond = sessionStorage.getItem('maker.experimental.pending-create');
  expect(JSON.parse(savedSecond!).id).toBe('task-b');
  firstReply.resolve();
  const firstResult = await first.then(id => id, error => error);
  expect(sessionStorage.getItem('maker.experimental.pending-create')).toBe(savedSecond);
  expect(create({ workingDir: '/second' }, sendSecond)).toBe(second);
  secondReply.resolve();
  await expect(second).resolves.toBe('task-b');
  expect(firstResult).toBe('task-a');
  expect([...rows]).toEqual(['task-a', 'task-b']);
  expect(sendFirst).toHaveBeenCalledTimes(1);
  expect(sendSecond).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem('maker.experimental.pending-create')).toBeNull();
});

it('rejects a dispatched Host creation response when the scope changes', async () => {
  let scope = 'scope-a';
  const create = sessionCreateIntent<string>({
    storage: sessionStorage,
    scope: () => scope,
    newId: () => 'task-a',
    workspaceKind: async () => 'project',
    digest: async value => value,
  });
  const dispatched = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const result = create({ workingDir: '/first' }, async id => {
    dispatched.resolve();
    await reply.promise;
    return id;
  });
  const rejected = expect(result).rejects.toThrow('[OWNER_CHANGED]');
  await dispatched.promise;
  scope = 'scope-b';
  reply.resolve();
  await rejected;
});

function controlledHostCreate() {
  vi.stubGlobal('crypto', webcrypto);
  const subscribe = () => () => {};
  const send = vi.fn().mockResolvedValue({ accepted: true });
  let notifyConnection: (state: HostConnectionState) => void = () => {};
  const respond = ['/project-a', '/project-b'].map(() => ({
    entered: Promise.withResolvers<string>(),
    reply: Promise.withResolvers<void>(),
  }));
  let dispatch = 0;
  const createSession = vi.fn(async (input: { id: string; workingDir: string }) => {
    const { entered, reply } = respond[dispatch++];
    entered.resolve(input.id);
    await reply.promise;
    return { sessionId: input.id, workDir: input.workingDir, agentKind: 'pi', capabilities: {} };
  });
  const connectionState = (status: HostConnectionState['status'], connection: number) =>
    notifyConnection({ status, instanceId: 'fixture', connection, recovery: 0 });
  vi.stubGlobal('electronAPI', { hostClientMode: true, hostConnection: {
    onStateChanged(callback: typeof notifyConnection) {
      notifyConnection = callback;
      connectionState('connected', 1);
      return subscribe();
    },
  }, maker: { send, createSession, resolveWorkspaceKind: async () => 'project',
    onEvent: subscribe, onStatusChanged: subscribe, onInteractionRequest: subscribe }, });
  setDataOwnerGeneration('scope-a', 10);
  const view = renderHook(useMakerSession);
  const start = (workingDir: string) => {
    const result = Promise.withResolvers<Awaited<ReturnType<typeof view.result.current.createSession>>>();
    act(() => {
      void view.result.current.createSession({ agentKind: 'pi', workingDir, model: 'fixture' }).then(result.resolve, result.reject);
    });
    return result.promise;
  };
  return { view, send, createSession, respond, connectionState, start };
}

it('keeps the newest displayed task as the send target even when the older creation succeeds last', async () => {
  const { view, send, respond, start } = controlledHostCreate();
  const [first, second] = respond;
  const olderResult = start('/project-a').then(result => ({ result }), error => ({ error }));
  const olderId = await first.entered.promise;
  const newerResult = start('/project-b');
  const newerId = await second.entered.promise;
  await act(async () => { second.reply.resolve(); await newerResult; });
  expect(view.result.current.session?.sessionId).toBe(newerId);
  await act(async () => { first.reply.resolve(); await olderResult; });
  await act(async () => { await view.result.current.send('input for the newer project'); });
  expect(send).toHaveBeenCalledExactlyOnceWith(newerId, { type: 'user', content: 'input for the newer project' });
  expect(await olderResult).toMatchObject({ result: { sessionId: olderId } });
});

it.each(['attachment', 'owner'] as const)('rejects an old creation after %s returns to the original scope and reuses its intent', async boundary => {
  const { view, createSession, respond, start, connectionState } = controlledHostCreate();
  const [first, retry] = respond;
  const expired = start('/project-a').then(result => ({ result }), error => ({ error }));
  const taskId = await first.entered.promise;
  const storageKey = 'maker.experimental.pending-create';
  const saved = sessionStorage.getItem(storageKey);
  if (boundary === 'attachment') {
    connectionState('disconnected', 1);
    connectionState('connected', 2);
  } else {
    setDataOwnerGeneration(null);
    setDataOwnerGeneration('scope-a', 10);
  }
  const next = start('/project-a');
  expect(await retry.entered.promise).toBe(taskId);
  await act(async () => { first.reply.resolve(); await expired; });
  expect(await expired).toMatchObject({ error: new Error('[OWNER_CHANGED] Task creation scope changed') });
  expect(view.result.current.session).toBeNull();
  expect(sessionStorage.getItem(storageKey)).toBe(saved);
  await act(async () => { retry.reply.resolve(); await next; });
  expect(createSession).toHaveBeenCalledTimes(2);
  expect(view.result.current.session?.sessionId).toBe(taskId);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

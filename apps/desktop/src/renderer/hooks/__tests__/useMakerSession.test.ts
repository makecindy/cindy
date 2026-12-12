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
  const savedIntents = () => JSON.parse(sessionStorage.getItem('maker.experimental.pending-create')!);
  expect(savedIntents().map((entry: { id: string }) => entry.id)).toEqual(['task-a', 'task-b']);
  const savedSecond = savedIntents()[1];
  firstReply.resolve();
  const firstResult = await first.then(id => id, error => error);
  expect(savedIntents()).toEqual([savedSecond]);
  expect(create({ workingDir: '/second' }, sendSecond)).toBe(second);
  secondReply.resolve();
  await expect(second).resolves.toBe('task-b');
  expect(firstResult).toBe('task-a');
  expect([...rows]).toEqual(['task-a', 'task-b']);
  expect(sendFirst).toHaveBeenCalledTimes(1);
  expect(sendSecond).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem('maker.experimental.pending-create')).toBeNull();
});

it('reuses a dispatched creation after another directory starts', async () => {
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
  const sendFirst = vi.fn(async (id: string) => {
    firstDispatched.resolve();
    await firstReply.promise;
    return id;
  });
  const sendSecond = vi.fn(async (id: string) => {
    secondDispatched.resolve();
    await secondReply.promise;
    return id;
  });
  const first = create({ workingDir: '/first' }, sendFirst);
  await firstDispatched.promise;
  const second = create({ workingDir: '/second' }, sendSecond);
  await secondDispatched.promise;
  const repeatedFirst = create({ workingDir: '/first' }, sendFirst);
  firstReply.resolve();
  secondReply.resolve();
  await Promise.allSettled([first, second, repeatedFirst]);
  expect(repeatedFirst).toBe(first);
  expect(sendFirst).toHaveBeenCalledExactlyOnceWith('task-a', expect.any(Number), 'project');
  expect(sendSecond).toHaveBeenCalledExactlyOnceWith('task-b', expect.any(Number), 'project');
});

it('reuses all fields from the old single-entry format', async () => {
  const params = { workingDir: '/legacy' };
  const newId = vi.fn(() => 'unexpected');
  const workspaceKind = vi.fn(async () => 'project' as const);
  const create = sessionCreateIntent<string>({
    storage: sessionStorage, scope: () => 'scope-a', newId, workspaceKind, digest: async value => value,
  });
  const key = 'maker.experimental.pending-create';
  sessionStorage.setItem(key, JSON.stringify({
    scope: 'scope-a', digest: JSON.stringify(Object.entries(params)),
    id: 'legacy-id', startedAt: 123, workspaceKind: 'dialogue',
  }));
  const send = vi.fn(async (id: string) => id);
  await expect(create(params, send)).resolves.toBe('legacy-id');
  expect(send).toHaveBeenCalledExactlyOnceWith('legacy-id', 123, 'dialogue');
  expect(newId).not.toHaveBeenCalled();
  expect(workspaceKind).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('evicts by first dispatch and keeps the replacement when an evicted reply arrives', async () => {
  let nextId = 0;
  const create = sessionCreateIntent<string>({
    storage: sessionStorage, scope: () => 'scope-a', newId: () => String(++nextId),
    workspaceKind: async () => 'project', digest: async value => value,
  });
  const dispatched = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const oldest = { workingDir: '/project-0' };
  const inFlight = create(oldest, async id => {
    dispatched.resolve();
    await reply.promise;
    return id;
  });
  const loseReply = vi.fn(async () => { throw new Error('lost reply'); });
  await dispatched.promise;
  for (let index = 1; index <= 8; index++) {
    await expect(create({ workingDir: '/project-' + index }, loseReply)).rejects.toThrow('lost reply');
    if (index === 1) expect(create(oldest, loseReply)).toBe(inFlight);
  }
  const key = 'maker.experimental.pending-create';
  const savedIds = () => JSON.parse(sessionStorage.getItem(key)!).map((entry: { id: string }) => entry.id);
  expect(savedIds()).toEqual(['2', '3', '4', '5', '6', '7', '8', '9']);
  expect(Object.hasOwn(JSON.parse(sessionStorage.getItem(key)!), 'scope')).toBe(false);
  await expect(create(oldest, loseReply)).rejects.toThrow('lost reply');
  reply.resolve();
  await expect(inFlight).resolves.toBe('1');
  expect(savedIds()).toEqual(['3', '4', '5', '6', '7', '8', '9', '10']);
  await expect(create(oldest, async id => id)).resolves.toBe('10');
  expect(savedIds()).toEqual(['3', '4', '5', '6', '7', '8', '9']);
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
  const respond = Array.from({ length: 3 }, () => ({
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

it.each(['pending', 'confirmed'] as const)('reuses A across reconnection when B was %s', async secondState => {
  const { view, createSession, respond, connectionState, start } = controlledHostCreate();
  const [first, second, retry] = respond;
  const original = start('/project-a').catch(error => error);
  const firstId = await first.entered.promise;
  const other = start('/project-b').catch(error => error);
  const secondId = await second.entered.promise;
  if (secondState === 'confirmed') {
    await act(async () => { second.reply.resolve(); });
    expect(await other).toMatchObject({ sessionId: secondId });
  }
  connectionState('disconnected', 1);
  connectionState('connected', 2);
  await act(async () => { first.reply.resolve(); second.reply.resolve(); });
  expect(await original).toEqual(new Error('[OWNER_CHANGED] Task creation scope changed'));
  if (secondState === 'pending') expect(await other).toEqual(new Error('[OWNER_CHANGED] Task creation scope changed'));
  const retried = start('/project-a');
  expect(await retry.entered.promise).toBe(firstId);
  await act(async () => { retry.reply.resolve(); });
  expect(await retried).toMatchObject({ sessionId: firstId });
  expect(createSession.mock.calls[2][0]).toEqual(createSession.mock.calls[0][0]);
  expect(view.result.current.session?.sessionId).toBe(firstId);
});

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

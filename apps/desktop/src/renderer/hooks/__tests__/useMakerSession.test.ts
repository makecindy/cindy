// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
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

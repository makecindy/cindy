// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '../../contexts/dataOwnerGeneration';
import { useMakerSession } from '../useMakerSession';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

it('experimental create fixes the id before dispatch and reuses it after partial success and remount', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const opts = { agentKind: 'pi' as const, model: 'm', workingDir: '/project' };
  const rows = new Set<string>();
  const live = new Set<string>();
  const attempts: string[] = [];
  const subscribe = () => () => {};
  const list = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([{ path: '/project', exists: true }]);
  const createSession = vi.fn(async (input: typeof opts & { id: string; workspaceKind?: string }) => {
    expect(input.id).toEqual(expect.any(String));
    attempts.push(input.id);
    rows.add(input.id);
    if (attempts.length === 1) throw new Error('engine could not start');
    live.add(input.id);
    if (attempts.length === 2) throw new Error('response lost');
    return { sessionId: input.id, agentKind: input.agentKind, workDir: input.workingDir, capabilities: {} };
  });
  vi.stubGlobal('electronAPI', { hostClientMode: true, platform: 'darwin', localDb: { recentWorkdirs: { list } },
    sidebarSettings: { loadSnapshot: () => ({ hiddenProjectKeys: [] }) }, hostConnection: { onStateChanged(cb: (s: unknown) => void) { cb({ status: 'connected', instanceId: 'fixture' }); return () => {}; } }, maker: {
    createSession, onEvent: subscribe, onInteractionRequest: subscribe, onStatusChanged: subscribe,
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
  expect(list).toHaveBeenCalledTimes(1);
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

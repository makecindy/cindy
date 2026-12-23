// @vitest-environment jsdom
import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { EventEmitter, once } from 'node:events';
import { transferableAbortController } from 'node:util';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../../../shared/windowSlashCommands';
import { observeHostMigration, readHostMigration } from '../../../../main/localDb/hostMigrationProgress';
import { registerMigrationWindow } from '../../../../main/localDb/migrationWindow';
import { SplashScreen } from '../SplashScreen';
import { LocalDbGate } from '../../auth/LocalDbGate';
import { startBackup } from './hostMigrationFixture';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
const exposed = vi.hoisted(() => new Map<string, unknown>());
vi.mock('electron', async importOriginal => ({
  ...await importOriginal<object>(),
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { exposed.set(name, api); } },
  ipcRenderer: { ...ipc, sendSync: () => ({}), send: vi.fn() },
}));
const progressFields = { phase: 'backing-up', copiedBytes: 0, totalBytes: 33554432, completedMigrations: 0,
  totalMigrations: 1, startedAt: 1, updatedAt: 2 };
const t = (key: string) => key;
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
const authContext = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => authContext.read() }));
vi.mock('@/contexts/AppShellCoverContext', () => ({ useAppShellCover: () => ({
  coverHeld: false, localDbGateStatus: 'ready', reportLocalDbGate() {},
}) }));
vi.mock('@/contexts/EnvCheckContext', () => ({ useEnvCheck: () => ({}) }));
vi.mock('@/contexts/LoginHandoffContext', () => ({ useLoginHandoff: () => ({
  reportSplashExited() {}, reportSplashExitCompleted() {},
}) }));
vi.mock('@/hooks/useSplash', async original => ({ ...await original<object>(), useSplash: () => ({
  phase: 'splash_done', downloadInfo: { progress: 0 },
}) }));
const nativeAbortController = transferableAbortController();
beforeEach(() => {
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('cold main Splash reads the paused real backup before database installation and exits only after release', async context => {
  const { config, home, status, release } = await startBackup(context);
  expect(status.installed).toBe(false);
  expect(status.state.phase).toBe('backing-up');
  expect(status.state.progress).toBeGreaterThan(0);
  const transport = new EventEmitter();
  ipc.on.mockImplementation((key, f) => transport.on(key, f));
  ipc.removeListener.mockImplementation((key, f) => transport.off(key, f));
  const frame = { send: (key: string, ...args: unknown[]) => transport.emit(key, {}, ...args) };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
  const handlers = new Map<string, Parameters<IpcMain['handle']>[1]>();
  ipc.invoke.mockImplementation((key, ...args) => Promise.resolve(handlers.get(key)?.(event, ...args)));
  const electron = await import('electron');
  const profile = vi.spyOn(electron.app, 'getPath').mockReturnValue(home);
  context.onTestFinished(() => { profile.mockRestore(); });
  const dirs = await import('../../../../main/userDataPath');
  dirs.configureUserDataDir(home);
  dirs.configureAppDataDir(home);
  const { delegatedHostAuth, readDelegatedMigrationScope, refreshDelegatedMigrationAuth } = await import('../../../../main/delegatedHostAuth');
  const { createHostClient } = await import('../../../../main/host-delegation');
  authContext.read.mockImplementation(() => ({ dataOwnerId: delegatedHostAuth.state?.dataOwnerId,
    dataOwnerGeneration: delegatedHostAuth.state?.ownerGeneration }));
  expect(delegatedHostAuth.state).toBeNull();
  context.onTestFinished(() => { delegatedHostAuth.state = null; });
  let attachment = new AbortController();
  let attached: ReturnType<typeof createHostClient> | undefined;
  registerMigrationWindow({ handle: (k, v) => { handlers.set(k, v); } },
    { ...config, attachmentSignal: () => attachment.signal },
    () => ({ webContents: sender } as unknown as BrowserWindow), readDelegatedMigrationScope, () => {});
  await expect(handlers.get(route.desktopChannel)!({ ...event, senderFrame: {} } as IpcMainInvokeEvent))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  process.argv.push(HOST_CLIENT_MODE_ARGUMENT);
  try { await import('../../../../preload/preload'); } finally { process.argv.pop(); }
  expect(exposed.get('electronAPI')).toBeDefined();
  vi.stubGlobal('electronAPI', exposed.get('electronAPI'));

  const headers = { authorization: 'Bearer ' + config.token, 'x-cindy-host-instance': config.instanceId,
    [route.challenge]: crypto.randomUUID() };
  const abandoned = await fetch(config.baseUrl + route.bind, { method: 'POST', headers }).then(r => r.json());
  expect(abandoned.challenge).toBe(headers[route.challenge]);
  expect((await fetch(config.baseUrl + route.bind, { method: 'POST',
    headers: { ...headers, 'x-cindy-host-instance': 'different' } })).status).toBe(403);
  for (const extra of [{}, headers]) {
    for (const pathname of ['/api/sessions/get', '/api/auth/state', '/events']) {
      const res = await fetch(config.baseUrl + pathname, { method: pathname === '/events' ? 'GET' : 'POST',
        headers: { ...extra, [route.header]: abandoned.handle } });
      expect(res.status).toBe(403);
    }
  }
  const closed = new AbortController();
  await expect(readHostMigration(config, closed.signal, scope => {
    expect(readDelegatedMigrationScope(scope)).toBe(true);
    closed.abort();
    return true;
  }, () => { throw new Error('Closed Desktop received a frame'); })).rejects.toThrow();
  const apiOnlyClient = createHostClient({ ...config, instanceId: undefined });
  const refresh = () => refreshDelegatedMigrationAuth(apiOnlyClient, () => attached, attachment.signal);
  const earlyRefresh = refresh();
  const { instanceId } = await apiOnlyClient.request('/control/attachment') as { instanceId: string };
  expect(instanceId).toBe(config.instanceId);
  attached = createHostClient({ ...config, instanceId });
  delegatedHostAuth.state = await earlyRefresh;
  expect(readDelegatedMigrationScope(abandoned, instanceId)).toBe(false);
  delegatedHostAuth.state = null;
  const replacedRefresh = refresh();
  attached = createHostClient({ ...config, instanceId });
  delegatedHostAuth.state = await replacedRefresh;
  expect(readDelegatedMigrationScope(abandoned, instanceId)).toBe(false);
  delegatedHostAuth.state = null;
  delegatedHostAuth.state = await refresh();
  expect(await window.electronAPI.localDb.migration.getStartupProgress()).toEqual(status.state);
  const expiredAt = performance.now() + 5000;
  const clock = vi.spyOn(performance, 'now').mockReturnValue(expiredAt);
  try { await expect(window.electronAPI.localDb.migration.getStartupProgress()).resolves.toEqual(status.state); } finally { clock.mockRestore(); }
  delegatedHostAuth.state = null;
  render(h(MemoryRouter, {}, h(LocalDbGate), h(SplashScreen)));
  await screen.findByText('splash.databaseMigration.phase.backingUp · ' + status.state.progress + '%');
  expect(screen.getByTestId('splash-root').classList.contains('opacity-100')).toBe(true);
  expect(screen.getByTestId('database-migration-progress-fill').style.width).toBe(status.state.progress + '%');
  const opening = await refresh();
  expect(opening).toMatchObject({ ok: true, isAuthenticated: false, owner: null, dataOwnerId: null,
    realm: abandoned.realm, ownerGeneration: abandoned.generation });
  act(() => { delegatedHostAuth.state = opening; });
  expect(await window.electronAPI.localDb.migration.getStartupProgress()).toEqual(status.state);
  expect(screen.getByTestId('database-migration-progress-fill')).toBeTruthy();
  expect(readDelegatedMigrationScope(abandoned, 'other-instance')).toBe(false);
  expect(readDelegatedMigrationScope({ ...abandoned, generation: abandoned.generation + 1 }, config.instanceId)).toBe(false);
  for (const change of [() => { delegatedHostAuth.state = { ...opening }; }, () => {
    delegatedHostAuth.state = { ...opening, isAuthenticated: true, dataOwnerId: 'other-owner' };
  }, async () => {
    const realFetch = globalThis.fetch;
    const disconnect = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const response = await realFetch(url, init);
      if (String(url).endsWith(route.path) && init?.method === 'POST') { attachment.abort(); attachment = new AbortController(); }
      return response;
    });
    try { await expect(window.electronAPI.localDb.migration.getStartupProgress()).rejects.toThrow(); } finally { disconnect.mockRestore(); }
    await expect(window.electronAPI.localDb.migration.getStartupProgress()).rejects.toThrow();
  }]) {
    const before = attachment;
    await act(change);
    await waitFor(() => expect(screen.queryByTestId('splash-panel')).toBeNull(), { timeout: 750 });
    cleanup();
    delegatedHostAuth.state = attachment === before ? opening : await refresh();
    await expect(window.electronAPI.localDb.migration.getStartupProgress()).resolves.toEqual(status.state);
    render(h(MemoryRouter, {}, h(LocalDbGate), h(SplashScreen)));
    await screen.findByText('splash.databaseMigration.phase.backingUp · ' + status.state.progress + '%');
  }
  expect(screen.getByTestId('database-migration-progress-fill').style.width).toBe(status.state.progress + '%');
  expect(screen.getByTestId('splash-panel')).toBeTruthy();
  cleanup();
  const mirror = { dataOwnerId: abandoned.owner, ownerGeneration: abandoned.generation,
    realm: abandoned.realm, isAuthenticated: true } as NonNullable<typeof delegatedHostAuth.state>;
  act(() => { delegatedHostAuth.state = mirror; });
  render(h(MemoryRouter, {}, h(LocalDbGate), h(SplashScreen)));
  await screen.findByText('splash.databaseMigration.phase.backingUp · ' + status.state.progress + '%');
  expect(screen.getByTestId('database-migration-progress-fill')).toBeTruthy();
  expect(readDelegatedMigrationScope({ ...abandoned, owner: 'other-owner' }, config.instanceId)).toBe(false);
  act(() => { delegatedHostAuth.state = { ...mirror, realm: 'different' }; });
  await waitFor(() => expect(screen.queryByTestId('splash-panel')).toBeNull());
  cleanup();
  delegatedHostAuth.state = null;
  expect(await readHostMigration({ ...config, instanceId: undefined, confirmedInstance: () => config.instanceId },
    new AbortController().signal, readDelegatedMigrationScope)).toEqual(status.state);
  render(h(MemoryRouter, {}, h(LocalDbGate), h(SplashScreen)));
  await screen.findByText('splash.databaseMigration.phase.backingUp · ' + status.state.progress + '%');
  await act(async () => { release(); });
  await waitFor(() => expect(screen.queryByTestId('splash-panel')).toBeNull(), { timeout: 25000 });
  expect((await fetch(config.baseUrl + route.path, { headers: { ...headers, [route.header]: abandoned.handle } })).status).toBe(403);
}, 120000);

it('drops a queued old progress or finish after the receiving Splash changes subscription', async () => {
  const { setDataOwnerGeneration } = await import('@/contexts/dataOwnerGeneration');
  const subscriptions: Array<Parameters<import('../../../../shared/localDbMigration').ObserveHostMigration>[0]> = [];
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { platform: 'darwin', localDb: {
    migration: { observeHost: (f: typeof subscriptions[number]) => { subscriptions.push(f); return () => {}; } },
  } } });
  const frame = (n: number, seq: number) => ({ seq, done: false, progress: { phase: 'migrating' as const,
    totalBytes: 33554432, copiedBytes: 0, totalMigrations: 1, completedMigrations: 0, startedAt: 1, updatedAt: 1, progress: n } });
  render(h(SplashScreen));
  const original = subscriptions[0];
  act(() => { original(frame(31, 2)); setDataOwnerGeneration('other'); setDataOwnerGeneration(null); });
  const current = subscriptions.at(-1)!;
  act(() => current(frame(63, 3)));
  act(() => { original(frame(31, 6)); original({ seq: 7, done: true, progress: null }); current(frame(35, 2)); });
  expect(screen.getByTestId('database-migration-progress-fill').style.width).toBe('63%');
  act(() => { current({ seq: 4, done: true, progress: null }); current(frame(74, 5)); });
  expect(screen.queryByTestId('splash-panel')).toBeNull();
});

it.each([false, 'false', 503, 'detach'])('releases failed streams and bind errors (fixture=%j)', async done => {
  let binds = 0;
  let open = 0;
  let lifetime = new AbortController();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith(route.bind)) {
      if (++binds > 5) return new Response(null, { status: 204 });
      if (done === 'detach') { lifetime.abort(); lifetime = new AbortController(); }
      if (done === 503) {
        open++;
        return new Response(new ReadableStream({ cancel() { open--; } }), { status: 503 });
      }
      return Response.json({ handle: 'fixture', owner: 'alice', realm: 'global', generation: 1,
        challenge: new Headers(init?.headers).get(route.challenge) });
    }
    return new Response('data: ' + JSON.stringify({ seq: 1, progress: null, done }) + '\n\n');
  });
  const send = vi.fn();
  await observeHostMigration({ baseUrl: 'http://127.0.0.1', token: 'fixture', confirmedInstance: () => 'pinned', attachmentSignal: () => lifetime.signal },
    new AbortController().signal, () => true, send);
  expect(binds).toBe(5);
  expect(open).toBe(0);
  expect(send.mock.lastCall?.[0]).toMatchObject({ unavailable: true, done: false });
});

it('API-only delegation distinguishes missing instance or unsupported Host from a settled opener', async () => {
  const config = { baseUrl: 'http://127.0.0.1', token: 'fixture' };
  const send = vi.fn();
  const transport = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
  const observe = (instanceId?: string) => observeHostMigration({ ...config, instanceId },
    new AbortController().signal, () => true, send);
  await observe();
  expect(send.mock.lastCall?.[0]).toMatchObject({ unavailable: true, done: false });
  expect(transport).not.toHaveBeenCalled();
  await observe('pinned');
  expect(send.mock.lastCall?.[0]).toMatchObject({ unavailable: true, done: false });
  transport.mockResolvedValue(new Response(null, { status: 204 }));
  await observe('pinned');
  expect(send.mock.lastCall?.[0]).toMatchObject({ done: true });
});

it.each(['bind', 'snapshot', 'stream', 'reattach'])('refetches from the new attachment after late %s delivery', async point => {
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const stall = () => { paused.resolve(); return resume.promise; };
  let instance = 'H0';
  let lifetime = new AbortController();
  const bindings: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const headers = new Headers(init?.headers);
    const id = headers.get('x-cindy-host-instance')!;
    if (String(url).endsWith(route.bind)) {
      bindings.push(id);
      if (bindings.length === 1 && (point === 'bind' || point === 'reattach')) { await stall(); return new Response(null, { status: 204 }); }
      return Response.json({ handle: id, owner: 'alice', generation: 1, realm: 'global', challenge: headers.get(route.challenge) });
    }
    const frame = { done: false, seq: 1, progress: { ...progressFields, progress: bindings.length === 1 ? 11 : 72 } };
    if (point === 'snapshot') {
      const response = Response.json(frame);
      if (id === 'H0') response.json = async () => { await stall(); return frame; };
      return response;
    }
    const terminal = 'data: {"seq":2,"done":true,"progress":null}\n\n';
    return new Response(new ReadableStream({ async pull(controller) {
      if (bindings.length === 1) await stall();
      for (const progress of [{}, { ...frame.progress, phase: 'downloading' },
        ...[NaN, -1, 101].map(progress => ({ ...progressFields, progress }))]) {
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({ seq: 0, done: false, progress }) + '\n\n'));
      }
      controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n' + terminal));
      controller.close();
    } }, { highWaterMark: 0 }));
  });
  const signal = new AbortController().signal;
  const config = { baseUrl: 'http://127.0.0.1', token: 'fixture', confirmedInstance: () => instance,
    attachmentSignal: () => lifetime.signal };
  const delivered: string[] = [];
  const run = point === 'snapshot' ? readHostMigration(config, signal, () => true)
    : observeHostMigration(config, signal, () => true, f => {
      if (f.done || f.progress) delivered.push(f.done ? 'done' : String(f.progress!.progress));
    });
  await paused.promise;
  instance = point === 'reattach' ? 'H0' : 'H1';
  if (point === 'reattach') { lifetime.abort(); lifetime = new AbortController(); }
  resume.resolve();
  const result = await run;
  expect(bindings).toEqual(['H0', instance]);
  if (point === 'snapshot') expect(result).toMatchObject({ progress: 72 });
  else expect(delivered).toEqual(['72', 'done']);
});

it('resumes the same window and snapshot after a 3.2s attachment gap', async () => {
  const confirmations = new EventEmitter();
  const first = Promise.withResolvers<void>();
  let confirmed = true;
  let lifetime = new AbortController();
  const config = { baseUrl: 'http://127.0.0.1', token: 'fixture', confirmedInstance: () => confirmed ? 'H0' : undefined,
    attachmentSignal: () => lifetime.signal, waitForAttachment: (signal: AbortSignal) => once(confirmations, 'ready', { signal }) };
  let binds = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith(route.bind)) {
      binds++;
      return Response.json({ handle: 'job', owner: 'alice', realm: 'global', generation: 1, challenge: new Headers(init?.headers).get(route.challenge) });
    }
    const frame = { seq: 1, done: false, progress: { ...progressFields, progress: binds === 1 ? 41 : 72 } };
    if (init?.method === 'POST') return Response.json(frame);
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
      if (binds === 1) init!.signal!.addEventListener('abort', () => controller.error(new Error('detached')), { once: true });
      else { controller.enqueue(new TextEncoder().encode('data: {"seq":2,"done":true,"progress":null}\n\n')); controller.close(); }
    } }));
  });
  const frames: unknown[] = [];
  const stream = observeHostMigration(config, AbortSignal.timeout(10000), () => true, f => {
    if (f.progress || f.done || f.unavailable) frames.push(f.progress?.progress ?? (f.done ? 'done' : 'unavailable'));
    if (f.progress?.progress === 41) first.resolve();
  });
  await first.promise;
  confirmed = false; lifetime.abort(); lifetime = new AbortController();
  const snapshot = readHostMigration(config, AbortSignal.timeout(5000), () => true).catch(error => error);
  // real-wait: cross the original observer’s 2.5s native retry budget before confirming the attachment.
  await new Promise(resolve => setTimeout(resolve, 3200));
  expect(binds).toBe(1);
  confirmed = true; confirmations.emit('ready');
  await stream;
  expect(frames).toEqual([41, 72, 'done']);
  expect(await snapshot).toMatchObject({ progress: 72 });
  expect(binds).toBe(3);
}, 15000);

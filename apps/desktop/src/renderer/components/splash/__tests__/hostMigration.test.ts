// @vitest-environment jsdom
import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../../../shared/windowSlashCommands';
import { observeHostMigration, readHostMigration } from '../../../../main/localDb/hostMigrationProgress';
import { registerMigrationWindow } from '../../../../main/localDb/migrationWindow';
import { SplashScreen } from '../SplashScreen';
import { LocalDbGate } from '../../auth/LocalDbGate';
import { startBackup } from './hostMigrationFixture';

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn(), on: vi.fn(), removeListener: vi.fn() }));
vi.mock('electron', async importOriginal => ({
  ...await importOriginal<object>(), contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: { ...ipc, sendSync: () => ({}), send: vi.fn() },
}));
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
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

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
  const { delegatedHostAuth, readDelegatedMigrationScope } = await import('../../../../main/delegatedHostAuth');
  authContext.read.mockImplementation(() => ({ dataOwnerId: delegatedHostAuth.state?.dataOwnerId,
    dataOwnerGeneration: delegatedHostAuth.state?.ownerGeneration }));
  expect(delegatedHostAuth.state).toBeNull();
  registerMigrationWindow({ handle: (k, v) => { handlers.set(k, v); } }, config,
    () => ({ webContents: sender } as unknown as BrowserWindow), readDelegatedMigrationScope, () => {});
  await expect(handlers.get(route.desktopChannel)!({ ...event, senderFrame: {} } as IpcMainInvokeEvent))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  process.argv.push(HOST_CLIENT_MODE_ARGUMENT);
  try { await import('../../../../preload/preload'); } finally { process.argv.pop(); }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value:
    ipc.expose.mock.calls.find(([name]) => name === 'electronAPI')![1] });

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
  expect(await window.electronAPI.localDb.migration.getStartupProgress()).toEqual(status.state);
  render(h(MemoryRouter, {}, h(LocalDbGate), h(SplashScreen)));
  await screen.findByText('splash.databaseMigration.phase.backingUp · ' + status.state.progress + '%');
  expect(screen.getByTestId('splash-root').classList.contains('opacity-100')).toBe(true);
  expect(screen.getByTestId('database-migration-progress-fill').style.width).toBe(status.state.progress + '%');
  expect(delegatedHostAuth.state).toBeNull();
  const mirror = { dataOwnerId: abandoned.owner, ownerGeneration: abandoned.generation,
    realm: abandoned.realm, isAuthenticated: true } as NonNullable<typeof delegatedHostAuth.state>;
  act(() => { delegatedHostAuth.state = mirror; });
  expect(screen.getByTestId('database-migration-progress-fill')).toBeTruthy();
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

it.each([false, 'false'])('ends repeated EOF with unavailable (wire done=%j)', async done => {
  let binds = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).endsWith(route.bind)) {
      if (++binds > 5) return new Response(null, { status: 204 });
      return Response.json({ handle: 'fixture', owner: 'alice', realm: 'global', generation: 1,
        challenge: new Headers(init?.headers).get(route.challenge) });
    }
    return new Response('data: ' + JSON.stringify({ seq: 1, progress: null, done }) + '\n\n');
  });
  const send = vi.fn();
  await observeHostMigration({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'pinned' },
    new AbortController().signal, () => true, send);
  expect(binds).toBe(5);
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
    const frame = { done: false, seq: 1, progress: { progress: bindings.length === 1 ? 11 : 72 } };
    if (point === 'snapshot') {
      const response = Response.json(frame);
      if (id === 'H0') response.json = async () => { await stall(); return frame; };
      return response;
    }
    const terminal = 'data: {"seq":2,"done":true,"progress":null}\n\n';
    return new Response(new ReadableStream({ async pull(controller) {
      if (bindings.length === 1) await stall();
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

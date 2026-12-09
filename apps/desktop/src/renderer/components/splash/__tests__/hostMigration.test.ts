// @vitest-environment jsdom
import { createElement as h } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { HOST_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import { HOST_CLIENT_MODE_ARGUMENT } from '../../../../shared/windowSlashCommands';
import { readHostMigration } from '../../../../main/localDb/hostMigrationProgress';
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
afterEach(cleanup);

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

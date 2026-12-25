import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import type { McpAuthLogin } from '@cindy/maker-core';

const PHONE = 'phone-device';
const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, input: unknown) => unknown>(),
  openExternal: vi.fn(async (_url: string) => {}),
  settings: { remoteControlEnabled: true, revokedControllers: [] as string[], remoteControlRevocationVersion: 0 },
  dir: '',
}));
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: (channel: string, run: (event: unknown, input: unknown) => unknown) => { h.handlers.set(channel, run); } },
  shell: { openExternal: h.openExternal },
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner', getActiveDataOwnerPushStamp: () => ({}), isAppSessionBoundaryPending: () => false,
  onAppSessionCommitted: () => () => {}, ownerScopedUserDataPath: () => h.dir,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));
vi.mock('../../localDb/sessionRuntimeCleanup.js', () => ({ onSessionRuntimeTerminated: () => () => {} }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ tapWindowBroadcast: () => {} }));
vi.mock('../../device-link/settings-store.desktop.js', () => ({ readDeviceLinkSettings: () => h.settings }));
vi.mock('../../remote-ssh/ssh-host-prefs-store.js', () => ({ getSshHostDisplayName: () => null }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: () => {} }));

import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { noteControllerAccessAllowed, noteControllerAccessDenied, syncRemoteControlAccessGeneration } from '../../device-link/remoteControlAccess';
import { getEngineMcpAuth, registerEngineMcpAuthIpc } from '../ipc';

h.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-mcp-auth-ipc-'));
registerEngineMcpAuthIpc();
let task = 0;

beforeEach(() => {
  vi.stubEnv('DISPLAY', ':0');
  h.openExternal.mockClear();
  h.settings = { remoteControlEnabled: true, revokedControllers: [], remoteControlRevocationVersion: 0 };
  noteControllerAccessAllowed(PHONE);
  syncRemoteControlAccessGeneration();
});
afterAll(() => {
  vi.unstubAllEnvs();
  getEngineMcpAuth().dispose();
  fs.rmSync(h.dir, { recursive: true, force: true });
});

async function startFromPhone() {
  let answer!: (login: McpAuthLogin) => void;
  const sessionId = `task-${++task}`;
  const service = getEngineMcpAuth();
  service.openRuntime({
    sessionId, engine: 'codex', workingDir: h.dir, processKey: {},
    resolveConnection: async () => ({ configHome: sessionId, url: 'https://service.example/mcp', isolated: false }),
    startLogin: () => new Promise(resolve => { answer = resolve; }),
  }).report('docs', 'expired');
  const own = () => service.handleList().notices.find(notice => notice.sessionIds.includes(sessionId));
  await vi.waitFor(() => expect(own()).toBeDefined());
  const pending = runDeviceLinkInvokeContext({ controllerDeviceId: PHONE, channel: 'engine-mcp-auth:login' },
    () => h.handlers.get('engine-mcp-auth:login')!({}, { id: own()!.id, sessionId })) as Promise<{ status: string }>;
  await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
  return {
    own,
    finish: () => {
      answer({ authorizationUrl: 'https://login.example/authorize', completed: new Promise(() => {}) });
      return pending;
    },
  };
}

it.each([
  ['the phone was removed', () => {
    h.settings = { ...h.settings, revokedControllers: [PHONE] };
    noteControllerAccessDenied(PHONE);
  }],
  ['the phone was removed and added again', () => {
    noteControllerAccessDenied(PHONE);
    noteControllerAccessAllowed(PHONE);
  }],
  ['remote control was turned off', () => { h.settings = { ...h.settings, remoteControlEnabled: false }; }],
])('does not open the login page when %s before the address arrived', async (_label, change) => {
  const login = await startFromPhone();
  change();
  await expect(login.finish()).resolves.toEqual({ status: 'unavailable' });
  expect(h.openExternal).not.toHaveBeenCalled();
  expect(login.own()).toMatchObject({ state: 'needs-login', action: 'login' });
});

it('still opens the login page after the phone reconnects with its access unchanged', async () => {
  const login = await startFromPhone();
  noteControllerAccessAllowed(PHONE);
  syncRemoteControlAccessGeneration();
  await expect(login.finish()).resolves.toEqual({ status: 'opened' });
  expect(h.openExternal).toHaveBeenCalledExactlyOnceWith('https://login.example/authorize');
});

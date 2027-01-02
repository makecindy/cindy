import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, value?: unknown) => unknown>(),
  userData: '',
  app: { isPackaged: true, relaunch: vi.fn(), quit: vi.fn(), getPath: (name: string) => (name === 'userData' ? mocks.userData : '') },
  installed: vi.fn(),
  trusted: vi.fn(),
  retiring: vi.fn(() => false),
  postponed: vi.fn(() => false),
  postponedReason: vi.fn((): 'check' | 'busy' | 'unsent' | undefined => undefined),
}));
vi.mock('electron', () => ({ app: mocks.app, ipcMain: { handle: (name: string, run: () => unknown) => { mocks.handlers.set(name, run); } } }));
vi.mock('../hostHandoverSwitchCore.js', async () => {
  const actual = await vi.importActual<typeof import('../hostHandoverSwitchCore.js')>('../hostHandoverSwitchCore.js');
  return { ...actual, installedHandoverSwitch: mocks.installed };
});
vi.mock('../profileHandoverLauncher.js', () => ({
  hasManagedRetirement: mocks.retiring,
  managedSwitchPostponed: mocks.postponed,
  managedSwitchPostponedReason: mocks.postponedReason,
}));
vi.mock('../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: mocks.trusted }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() }), getLogLevel: () => 'info' }));

import { createHandoverSwitch } from '../hostHandoverSwitchCore.js';
import { registerHandoverSwitchIpc, reopenAfterFailedSwitch } from '../hostHandoverSwitchIpc.js';
import { inspectUpdateChannelSettings } from '../updateChannelStore.js';

let open: boolean;
let beta: boolean;
let chosen: boolean;
let started: boolean;
let failed: boolean;
let outsideApplications: boolean;
const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'handover-switch-ipc-'));
  tempDirs.push(dir);
  return dir;
};
const current = (offered = true) => ({
  offered,
  open: () => open,
  beta: () => beta,
  chosen: () => chosen,
  started: () => started,
  outsideApplications: () => outsideApplications,
  withdrawn: () => false,
  failed: () => failed,
  abandon: vi.fn(),
  choose: vi.fn((next: boolean) => { open = next; chosen = next; }),
});
const call = (name: string, value?: unknown) => mocks.handlers.get(`update-host-switch-${name}`)!({}, value);

beforeEach(() => {
  open = chosen = started = failed = outsideApplications = false;
  beta = true;
  mocks.userData = '';
  mocks.handlers.clear();
  mocks.app.isPackaged = true;
  vi.clearAllMocks();
  mocks.trusted.mockImplementation(() => {});
  mocks.retiring.mockReturnValue(false);
  mocks.postponed.mockReturnValue(false);
  mocks.postponedReason.mockReturnValue(undefined);
});
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('is offered only by a packaged app that carries a Host, runs on its own and may still switch', () => {
  mocks.installed.mockReturnValue(current());
  expect(registerHandoverSwitchIpc(false)).toBe(false);
  mocks.app.isPackaged = false;
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  mocks.app.isPackaged = true;
  mocks.installed.mockReturnValue(current(false));
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  mocks.installed.mockReturnValue(undefined);
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
  mocks.installed.mockReturnValue(current());
  expect(registerHandoverSwitchIpc(true)).toBe(true);
});

it('reads and saves the choice, and restarts only when asked', () => {
  const choice = current();
  mocks.installed.mockReturnValue(choice);
  registerHandoverSwitchIpc(true);
  expect(call('get')).toEqual({ enabled: false, failed: false, postponed: false });
  failed = true;
  expect(call('get')).toEqual({ enabled: false, failed: true, postponed: false });
  failed = false;
  expect(call('set', true)).toEqual({ enabled: true, failed: false, postponed: false });
  expect(mocks.app.relaunch).not.toHaveBeenCalled();
  call('relaunch');
  expect(mocks.app.relaunch).toHaveBeenCalledExactlyOnceWith({ args: process.argv.slice(1) });
  expect(mocks.app.quit).toHaveBeenCalledOnce();
  for (const invalid of [undefined, null, 'true', 1, {}]) expect(() => call('set', invalid)).toThrow('INVALID_PARAMS');
  expect(choice.choose).toHaveBeenCalledOnce();
  choice.choose.mockImplementation(() => { throw new Error('/private/path is read-only'); });
  expect(() => call('set', false)).toThrow(/^(?!.*private).*INTERNAL/);
});

it('tells that the switch waits for the next start only while it is on', () => {
  mocks.installed.mockReturnValue(current());
  registerHandoverSwitchIpc(true);
  mocks.postponed.mockReturnValue(true);
  mocks.postponedReason.mockReturnValue('check');
  open = true;
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: true, postponedReason: 'check' });
  mocks.postponedReason.mockReturnValue('unsent');
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: true, postponedReason: 'unsent' });
  mocks.postponedReason.mockReturnValue('busy');
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: true, postponedReason: 'busy' });
  expect(call('set', false)).toEqual({ enabled: false, failed: false, postponed: false });
});

it('reports not-in-applications ahead of other postpone reasons while enabled and not yet started', () => {
  mocks.installed.mockReturnValue(current());
  registerHandoverSwitchIpc(true);
  outsideApplications = true;
  expect(call('get')).toEqual({ enabled: false, failed: false, postponed: false });
  expect(call('set', true)).toEqual({ enabled: true, failed: false, postponed: true, postponedReason: 'not-in-applications' });
  mocks.postponed.mockReturnValue(true);
  mocks.postponedReason.mockReturnValue('busy');
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: true, postponedReason: 'not-in-applications' });
  started = true;
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: true, postponedReason: 'busy' });
  started = false;
  expect(call('set', false)).toEqual({ enabled: false, failed: false, postponed: false });
});

it('answers only the app window', () => {
  const choice = current();
  mocks.installed.mockReturnValue(choice);
  registerHandoverSwitchIpc(true);
  mocks.trusted.mockImplementation(() => { throw new Error('[PERMISSION_DENIED]'); });
  for (const [name, value] of [['get', undefined], ['set', true], ['relaunch', undefined]] as const) {
    expect(() => call(name, value)).toThrow('PERMISSION_DENIED');
  }
  expect(choice.choose).not.toHaveBeenCalled();
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it.each([['off', 1], ['unsaved', 0], ['refused', 0]] as const)('reopens Cindy after a switch that could not begin only when the switch is off again (%s)', (outcome, times) => {
  const choice = current();
  choice.abandon.mockReturnValue(outcome);
  mocks.installed.mockReturnValue(choice);
  reopenAfterFailedSwitch();
  expect(mocks.app.relaunch).toHaveBeenCalledTimes(times);
  expect(mocks.app.quit).not.toHaveBeenCalled();
});

it('hides the switch and registers no IPC channels when beta updates are off and the switch was never used', () => {
  beta = false;
  open = true;
  mocks.installed.mockReturnValue(current());
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
});

it('shows the switch on the next launch after beta updates are enabled, without registering mid-session', () => {
  const appData = makeTempDir();
  let enableBeta = false;
  const firstLaunch = createHandoverSwitch({ packaged: 'off', appData, region: 'global', argv: [], started: () => false, beta: () => enableBeta });
  mocks.installed.mockReturnValue(firstLaunch);
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
  enableBeta = true;
  expect(mocks.handlers.size).toBe(0);
  const nextLaunch = createHandoverSwitch({ packaged: 'off', appData, region: 'global', argv: [], started: () => false, beta: () => enableBeta });
  mocks.installed.mockReturnValue(nextLaunch);
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  expect([...mocks.handlers.keys()].sort()).toEqual([
    'update-host-switch-get',
    'update-host-switch-relaunch',
    'update-host-switch-set',
  ]);
});

it.each([
  ['user enabled the switch', () => { chosen = true; }],
  ['handover already started', () => { started = true; }],
  ['previous switch failed', () => { failed = true; }],
  ['managed retirement is active', () => { mocks.retiring.mockReturnValue(true); }],
  ['switch is waiting for the next start', () => { mocks.postponed.mockReturnValue(true); }],
])('still offers the switch without beta updates when %s', (_, activate) => {
  beta = false;
  mocks.installed.mockReturnValue(current());
  activate();
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  expect(mocks.handlers.size).toBe(3);
});

it('keeps a damaged update-channel-settings.json intact on disk and treats it as beta off while keeping Rule 2 fallbacks working', () => {
  const appData = makeTempDir();
  const userData = makeTempDir();
  mocks.userData = userData;
  const settingsFile = join(userData, 'update-channel-settings.json');
  writeFileSync(settingsFile, '{broken-json', 'utf8');
  const readBeta = () => {
    const inspected = inspectUpdateChannelSettings();
    return inspected.status === 'ready' && inspected.value.enableBeta === true;
  };
  const first = createHandoverSwitch({ packaged: 'on', appData, region: 'global', argv: [], started: () => false, beta: readBeta });
  mocks.installed.mockReturnValue(first);
  expect(first.open()).toBe(false);
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
  expect(existsSync(settingsFile)).toBe(true);
  expect(readFileSync(settingsFile, 'utf8')).toBe('{broken-json');
  first.choose(true);
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  expect(mocks.handlers.size).toBe(3);
  expect(readFileSync(settingsFile, 'utf8')).toBe('{broken-json');
});

it('keeps a packaged default-on switch shown as enabled when beta is turned off after retirement is scheduled, and stops switching once turned off', () => {
  const appData = makeTempDir();
  const userData = makeTempDir();
  mocks.userData = userData;
  const settingsFile = join(userData, 'update-channel-settings.json');
  writeFileSync(settingsFile, JSON.stringify({ enableBeta: true }), 'utf8');
  const readBeta = () => {
    const inspected = inspectUpdateChannelSettings();
    return inspected.status === 'ready' && inspected.value.enableBeta === true;
  };
  const choice = createHandoverSwitch({ packaged: 'on', appData, region: 'global', argv: [], started: () => false, beta: readBeta });
  mocks.installed.mockReturnValue(choice);
  expect(choice.open()).toBe(true);
  mocks.retiring.mockReturnValue(true);
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  writeFileSync(settingsFile, JSON.stringify({ enableBeta: false }), 'utf8');
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: false });
  expect(call('set', false)).toEqual({ enabled: false, failed: false, postponed: false });
  expect(choice.withdrawn()).toBe(true);
  expect(choice.open()).toBe(false);
});

it('hides and does not switch a packaged default-on app on relaunch after turning beta off when no switch was scheduled', () => {
  const appData = makeTempDir();
  const userData = makeTempDir();
  mocks.userData = userData;
  const settingsFile = join(userData, 'update-channel-settings.json');
  writeFileSync(settingsFile, JSON.stringify({ enableBeta: true }), 'utf8');
  const readBeta = () => {
    const inspected = inspectUpdateChannelSettings();
    return inspected.status === 'ready' && inspected.value.enableBeta === true;
  };
  const first = createHandoverSwitch({ packaged: 'on', appData, region: 'global', argv: [], started: () => false, beta: readBeta });
  mocks.installed.mockReturnValue(first);
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  writeFileSync(settingsFile, JSON.stringify({ enableBeta: false }), 'utf8');
  mocks.handlers.clear();
  const next = createHandoverSwitch({ packaged: 'on', appData, region: 'global', argv: [], started: () => false, beta: readBeta });
  mocks.installed.mockReturnValue(next);
  expect(next.open()).toBe(false);
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
});

it('never offers the switch when the package disabled it even if beta updates and user choice are on', () => {
  chosen = true;
  mocks.installed.mockReturnValue(current(false));
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
});

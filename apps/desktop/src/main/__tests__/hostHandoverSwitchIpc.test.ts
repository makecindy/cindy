import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, value?: unknown) => unknown>(),
  app: { isPackaged: true, relaunch: vi.fn(), quit: vi.fn() },
  installed: vi.fn(),
  trusted: vi.fn(),
  retiring: vi.fn(() => false),
  postponed: vi.fn(() => false),
  updateChannel: vi.fn(() => ({ enableBeta: true, orgDefaultEnableBeta: false })),
}));
vi.mock('electron', () => ({ app: mocks.app, ipcMain: { handle: (name: string, run: () => unknown) => { mocks.handlers.set(name, run); } } }));
vi.mock('../hostHandoverSwitchCore.js', () => ({ HANDOVER_SWITCH_REQUIRES_BETA: true, installedHandoverSwitch: mocks.installed }));
vi.mock('../profileHandoverLauncher.js', () => ({ hasManagedRetirement: mocks.retiring, managedSwitchPostponed: mocks.postponed }));
vi.mock('../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: mocks.trusted }));
vi.mock('../updateChannelStore.js', () => ({ readUpdateChannelSettings: mocks.updateChannel }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));

import { registerHandoverSwitchIpc, reopenAfterFailedSwitch } from '../hostHandoverSwitchIpc.js';

let open: boolean;
let chosen: boolean;
let started: boolean;
let failed: boolean;
const current = (offered = true) => ({
  offered,
  open: () => open,
  chosen: () => chosen,
  started: () => started,
  withdrawn: () => false,
  failed: () => failed,
  abandon: vi.fn(),
  choose: vi.fn((next: boolean) => { open = next; chosen = next; }),
});
const call = (name: string, value?: unknown) => mocks.handlers.get(`update-host-switch-${name}`)!({}, value);

beforeEach(() => {
  open = chosen = started = failed = false;
  mocks.handlers.clear();
  mocks.app.isPackaged = true;
  vi.clearAllMocks();
  mocks.trusted.mockImplementation(() => {});
  mocks.retiring.mockReturnValue(false);
  mocks.postponed.mockReturnValue(false);
  mocks.updateChannel.mockReturnValue({ enableBeta: true, orgDefaultEnableBeta: false });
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
  open = true;
  expect(call('get')).toEqual({ enabled: true, failed: false, postponed: true });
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
  mocks.updateChannel.mockReturnValue({ enableBeta: false, orgDefaultEnableBeta: false });
  open = true;
  mocks.installed.mockReturnValue(current());
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
});

it('shows the switch on the next launch after beta updates are enabled, without registering mid-session', () => {
  mocks.updateChannel.mockReturnValue({ enableBeta: false, orgDefaultEnableBeta: false });
  mocks.installed.mockReturnValue(current());
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
  mocks.updateChannel.mockReturnValue({ enableBeta: true, orgDefaultEnableBeta: false });
  expect(mocks.handlers.size).toBe(0);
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
  mocks.updateChannel.mockReturnValue({ enableBeta: false, orgDefaultEnableBeta: false });
  mocks.installed.mockReturnValue(current());
  activate();
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  expect(mocks.handlers.size).toBe(3);
});

it('treats unreadable update channel settings as beta off while keeping Rule 2 fallbacks working', () => {
  mocks.updateChannel.mockImplementation(() => { throw new Error('corrupt settings'); });
  mocks.installed.mockReturnValue(current());
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
  chosen = true;
  expect(registerHandoverSwitchIpc(true)).toBe(true);
  expect(mocks.handlers.size).toBe(3);
});

it('never offers the switch when the package disabled it even if beta updates and user choice are on', () => {
  chosen = true;
  mocks.installed.mockReturnValue(current(false));
  expect(registerHandoverSwitchIpc(true)).toBe(false);
  expect(mocks.handlers.size).toBe(0);
});

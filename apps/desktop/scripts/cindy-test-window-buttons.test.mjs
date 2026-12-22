// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { registerCindyTest } from '../src/main/cindy-test/index';
import { CINDY_TEST_LOCAL } from '../src/shared/cindyTest';
import { encodeCatalogModelPin } from '../src/shared/catalogModelPin';
import { setDataOwnerGeneration } from '../src/renderer/contexts/dataOwnerGeneration';
import { ConfirmDialogProvider } from '../src/renderer/components/ui/confirm-dialog-provider';
import CindyTestPane from '../src/renderer/features/scheduler/components/CindyTestPane';

const ports = vi.hoisted(() => ({
  expose: vi.fn(), handle: vi.fn(), invoke: vi.fn(), trust: vi.fn(), openPath: vi.fn(),
  driver: vi.fn(), vision: vi.fn(), catalog: vi.fn(), root: '', refetch: vi.fn(),
}));
vi.mock('electron', () => ({
  app: {}, ipcMain: { handle: ports.handle }, shell: { openPath: ports.openPath },
  ipcRenderer: { invoke: ports.invoke, sendSync: () => ({}), on: vi.fn(), send: vi.fn(), removeListener: vi.fn() },
  contextBridge: { exposeInMainWorld: ports.expose }, webUtils: { getPathForFile: vi.fn() },
}));
vi.mock('../src/main/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../src/main/lifecycle', () => ({ onQuit: vi.fn() }));
vi.mock('../src/main/security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: ports.trust }));
vi.mock('../src/main/appSessionState', () => ({
  getDataOwnerLifetime: () => 1, isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: vi.fn(), ownerScopedUserDataPath: (...parts) => join(ports.root, ...parts),
}));
vi.mock('../src/main/device-link/providerShareGuest', () => ({
  findReceivedShare: id => id === 'qa' && { providerId: 'openai', hostOnline: true, status: 'active' },
}));
vi.mock('../src/main/remote-agent/controller/deviceCatalog.desktop', () => ({ readRemoteVisibleProviders: ports.catalog }));
vi.mock('../src/main/cindy-test/liveVision', () => ({ listLiveVisionModels: () => [] }));
vi.mock('../src/main/cindy-test/vision', () => ({ createSharedVisionRun: ports.vision }));
vi.mock('../src/main/cindy-test/windowFrames', () => ({ createWindowSampler: vi.fn() }));
vi.mock('../src/main/mcp-integrations/computer.desktop', () => ({ openCindyTestDriver: ports.driver }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key, data) => key === 'scheduler.cindyTest.metrics'
    ? [key, data.clicks, data.seconds, data.latency].join(' ') : key }),
}));
vi.mock('@/components/new-chat/ModelRouteSelector', () => ({ ModelRouteSelector: () => null }));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({ refetch: ports.refetch }) }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: [] }) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex'] }));

const decision = { agentKind: 'codex', providerId: 'planning', model: 'planner' };
const execution = { agentKind: 'codex', providerId: 'openai', model: 'gpt-6.3-astra', agentDeviceId: 'share:qa' };
const terra = { ...execution, model: 'gpt-6.1-terra' };
const report = 'c04c4db6-a42d-49fb-835d-9da5ca5f7cb6';
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const testTarget = vi.fn();
const waitForForeground = vi.fn();
const key = name => 'scheduler.cindyTest.' + name;
const press = async text => {
  const button = await screen.findByText(text);
  await act(async () => { fireEvent.click(button); });
};
const click = name => press(key(name));
const driver = { call: vi.fn(), close: vi.fn(async () => {}) };
const sender = new EventEmitter();
let api, caseId;

beforeAll(async () => {
  await import('../src/preload/preload');
  api = ports.expose.mock.calls.find(([name]) => name === 'electronAPI')[1].cindyTest;
});

beforeEach(async () => {
  vi.clearAllMocks();
  ports.root = mkdtempSync(join(tmpdir(), 'cindy-window-buttons-'));
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  setDataOwnerGeneration('test');
  vi.stubGlobal('electronAPI', { cindyTest: api });
  ports.catalog.mockResolvedValue({ stale: false, views: [{
    id: execution.providerId, connected: true, agents: ['codex'], routing: { codex: {} },
    models: { codex: [execution, terra].map(item => ({ id: item.model, efforts: [] })) },
  }] });
  ports.driver.mockResolvedValue(driver);
  ports.vision.mockReturnValue({ close: async () => {} });
  testTarget.mockResolvedValue({
    ok: true, reason: 'Announcement closed', durationMs: 3200, p95Ms: 42,
    report: '/reports/' + report + '/index.html', steps: [{ x: 1, y: 2, ms: 42 }],
  });
  registerCindyTest(async () => ({
    listTargets: async () => [{ title: 'Game', id: '9-8-7' }], waitForForeground, testTarget,
  }));
  const [channel, handle] = ports.handle.mock.calls[0];
  expect(channel).toBe(CINDY_TEST_LOCAL);
  ports.invoke.mockImplementation(async (name, ...args) => {
    expect(name).toBe(channel);
    return handle({ sender }, ...args);
  });
  await api.defaults({ decision, execution });
  const library = await api.save({
    name: 'Announcements', folder: 'Game',
    input: { target: 'window', windowTitle: 'Game', count: 3, goal: 'Click announcement and close it' },
  });
  caseId = library.cases[0].id;
  render(createElement(ConfirmDialogProvider, null, createElement(CindyTestPane)));
  await waitFor(() => expect(ports.catalog).toHaveBeenCalledTimes(1), { timeout: 5000 });
  await screen.findByText('Announcements');
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  Object.defineProperty(process, 'platform', platform);
  rmSync(ports.root, { recursive: true, force: true });
});

it('submits the foreground Terra choice through preload and the registered handler, then restores background defaults', async () => {
  const gate = Promise.withResolvers();
  waitForForeground.mockReturnValueOnce(gate.promise);
  await click('start');
  await click('foregroundOnce');
  await click('sharedTerraOnce');
  await click('runForeground');
  await waitFor(() => expect(waitForForeground).toHaveBeenCalledWith('9-8-7', expect.any(AbortSignal)));
  expect(ports.invoke).toHaveBeenCalledWith(CINDY_TEST_LOCAL, 'runCase', {
    id: caseId, foreground: true, executionOnly: true, terraFor: encodeCatalogModelPin(execution),
  });
  expect(screen.getByRole('status').textContent).toContain('Announcements');
  expect((await api.status()).running).toBe(true);
  expect(ports.driver).not.toHaveBeenCalled();
  await act(async () => { gate.resolve(); });
  await screen.findByText('Announcement closed');
  expect(screen.getByText(key('metrics') + ' 1 3.20 42')).toBeTruthy();
  expect(ports.vision.mock.lastCall[0]).toEqual(terra);
  expect(ports.vision.mock.lastCall[3]).toBe(true);
  expect(ports.driver.mock.lastCall[3]).toBe('foreground');
  expect(testTarget.mock.lastCall[0]).toMatchObject({ id: '9-8-7', execution: terra });
  expect(testTarget.mock.lastCall[0].decision).toBeUndefined();
  expect(testTarget.mock.lastCall[2]).toMatchObject({ foreground: { holdMs: 180 }, cua: driver.call });
  expect((await api.library()).defaults).toEqual({ decision, execution });
  await click('report');
  await waitFor(() => expect(ports.openPath).toHaveBeenCalledWith(join(ports.root, 'cindy-test', 'reports', report, 'index.html')));
  await click('start');
  await click('runBackground');
  await waitFor(() => expect(testTarget).toHaveBeenCalledTimes(2));
  await screen.findByText('Announcement closed');
  expect(ports.invoke).toHaveBeenCalledWith(CINDY_TEST_LOCAL, 'runCase', { id: caseId, executionOnly: true });
  expect(waitForForeground).toHaveBeenCalledTimes(1);
  expect(ports.driver.mock.lastCall[3]).toBe('background');
  expect(testTarget.mock.lastCall[0]).toMatchObject({ id: '9-8-7', execution });
  expect(testTarget.mock.lastCall[0].decision).toBeUndefined();
  expect(testTarget.mock.lastCall[2].foreground).toBeUndefined();
  expect(driver.close).toHaveBeenCalledTimes(2);
  expect(sender.listenerCount('destroyed')).toBe(0);
  expect(await api.status()).toMatchObject({ running: false, result: { ok: true, report } });
  expect(ports.trust).toHaveBeenCalledTimes(ports.invoke.mock.calls.length);
});

it('dismisses the confirmation without starting or changing the model pair', async () => {
  await click('start');
  await click('foregroundOnce');
  await click('sharedTerraOnce');
  await press('scheduler.confirm.delete.cancel');
  await waitFor(() => expect(screen.queryByText(key('runForeground'))).toBeNull());
  expect(ports.invoke.mock.calls.some(([, action]) => action === 'runCase')).toBe(false);
  expect((await api.library()).defaults).toEqual({ decision, execution });
  expect(waitForForeground).not.toHaveBeenCalled();
  expect(ports.driver).not.toHaveBeenCalled();
  expect(testTarget).not.toHaveBeenCalled();
});

it('cancels a pending foreground wait before the driver can receive input', async () => {
  waitForForeground.mockImplementationOnce((_, signal) =>
    new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })));
  await click('start');
  await click('foregroundOnce');
  await click('runForeground');
  await waitFor(() => expect(waitForForeground).toHaveBeenCalledTimes(1));
  await press('settings.providers.custom.test.stop');
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect(ports.invoke).toHaveBeenCalledWith(CINDY_TEST_LOCAL, 'stop');
  expect(waitForForeground.mock.lastCall[1].aborted).toBe(true);
  expect(ports.driver).not.toHaveBeenCalled();
  expect(testTarget).not.toHaveBeenCalled();
  expect(sender.listenerCount('destroyed')).toBe(0);
  expect(await api.status()).toMatchObject({ running: false, result: undefined });
  expect(screen.queryByText(key('report'))).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByText(key('start')).closest('button').disabled).toBe(false);
});

it('keeps a genuine foreground acquisition failure visible when nobody cancelled', async () => {
  waitForForeground.mockRejectedValueOnce(Error('WINDOW_LOST'));
  await click('start');
  await click('foregroundOnce');
  await click('runForeground');
  expect((await screen.findByRole('alert')).textContent).toBe(key('failed'));
  expect(ports.driver).not.toHaveBeenCalled();
  expect(testTarget).not.toHaveBeenCalled();
  expect((await api.status()).running).toBe(false);
});

it('stops locally during the final capability check without dispatching a late click', async () => {
  const gate = Promise.withResolvers();
  await click('start');
  await click('foregroundOnce');
  ports.invoke.mockReturnValueOnce(gate.promise);
  await click('runForeground');
  expect(ports.invoke).toHaveBeenLastCalledWith(CINDY_TEST_LOCAL, 'status');
  await press('settings.providers.custom.test.stop');
  await act(async () => { gate.resolve({ running: false, windowRunOptions: true }); });
  expect(ports.invoke.mock.calls.some(([, action]) => action === 'runCase' || action === 'stop')).toBe(false);
  expect(ports.driver).not.toHaveBeenCalled();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps a rejected stop visible and allows a new stop request on the same run', async () => {
  waitForForeground.mockImplementationOnce((_, signal) =>
    new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })));
  await click('start');
  await click('foregroundOnce');
  await click('runForeground');
  await waitFor(() => expect(waitForForeground).toHaveBeenCalledTimes(1));
  ports.invoke.mockRejectedValueOnce(Error('IPC_UNAVAILABLE'));
  await press('settings.providers.custom.test.stop');
  expect((await screen.findByRole('alert')).textContent).toBe(key('failed'));
  expect((await api.status()).running).toBe(true);
  await press('settings.providers.custom.test.stop');
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
  expect((await api.status()).running).toBe(false);
  expect(ports.driver).not.toHaveBeenCalled();
});

it('presents the background failure without switching to foreground or starting a second run', async () => {
  const reason = 'No visible response to the background click';
  testTarget.mockResolvedValueOnce({
    ok: false, reason, steps: [], durationMs: 1200, p95Ms: 0, suggestForeground: true,
    report: '/reports/' + report + '/index.html',
  });
  await click('start');
  await click('runBackground');
  await screen.findByText(reason);
  expect(screen.getByText(key('tryForeground'))).toBeTruthy();
  expect(screen.getByText(key('metrics') + ' 0 1.20 0')).toBeTruthy();
  expect(screen.getByText(key('report'))).toBeTruthy();
  expect(ports.driver).toHaveBeenCalledTimes(1);
  expect(ports.driver.mock.lastCall[3]).toBe('background');
  expect(testTarget).toHaveBeenCalledTimes(1);
  expect(waitForForeground).not.toHaveBeenCalled();
  expect((await api.status()).result).toMatchObject({ ok: false, reason, report, suggestForeground: true });
});

it('does not suggest switching to the foreground after a foreground run', async () => {
  const reason = 'Foreground action failed';
  testTarget.mockResolvedValueOnce({
    ok: false, reason, steps: [], durationMs: 1200, p95Ms: 0, suggestForeground: true,
    report: '/reports/' + report + '/index.html',
  });
  await click('start');
  await click('foregroundOnce');
  await click('runForeground');
  await screen.findByText(reason);
  expect(screen.queryByText(key('tryForeground'))).toBeNull();
  expect((await api.status()).result).not.toHaveProperty('suggestForeground');
});

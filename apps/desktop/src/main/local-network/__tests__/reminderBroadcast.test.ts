import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => {
  const platform = process.platform;
  Object.defineProperty(process, 'platform', { configurable: true, value: 'darwin' });
  return { platform, send: vi.fn() };
});
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: harness.send } }] },
  ipcMain: { handle: vi.fn() },
  shell: {},
}));
vi.mock('../access', async (original) => ({
  ...(await original<object>()),
  readMacLanGateway: async () => '192.0.2.1',
  connectProbe: async () => 'hostUnreachable' as const,
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));

const MINUTE = 60_000;
const shownReasons = () => harness.send.mock.calls.map(([, state]) => state.reminder?.reason ?? null);
let network: typeof import('../index');

beforeAll(async () => {
  network = await import('../index');
});
beforeEach(() => {
  vi.useFakeTimers();
});
afterAll(() => {
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', { configurable: true, value: harness.platform });
});

it('notifies the window when remote control is switched off and restarts the timer when switched on again', async () => {
  network.noteLocalNetworkControlEnabled();
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(shownReasons()).toEqual(['controlEnabled']);

  network.noteLocalNetworkControlDisabled();
  expect(shownReasons()).toEqual(['controlEnabled', null]);

  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  network.noteLocalNetworkControlEnabled();
  await vi.advanceTimersByTimeAsync(9 * MINUTE);
  expect(shownReasons()).toEqual(['controlEnabled', null, 'controlEnabled']);

  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(shownReasons()).toEqual(['controlEnabled', null, 'controlEnabled', null]);
});

it('keeps a reminder raised for relayed devices when remote control is switched off', async () => {
  network.noteLocalNetworkControlEnabled();
  network.noteLocalNetworkRelayOnlyPeers(['studio']);
  await vi.advanceTimersByTimeAsync(MINUTE);
  harness.send.mockClear();

  network.noteLocalNetworkControlDisabled();

  expect(shownReasons()).toEqual(['relayOnly']);
});

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { AgentIslandService } from '../../agent-island/service';
import { getAgentIslandCompletionToken } from '../../agent-island/state.js';
import { initAppBadgeService } from '../../appBadgeService';
import { runInvoke } from '../dispatch.desktop';
import { installInvokeCapture } from '../invoke-registry';
import { forwardRemoteReadReceipt, setRemoteCompletionDismisser } from '../remoteReadConfirmation.js';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  app: {
    getAppPath: () => '/tmp/xdt-maker-test/app',
    getPath: () => '/tmp/xdt-maker-test',
    getVersion: () => '0.0.0-test',
    setBadgeCount: vi.fn(),
  },
  BrowserWindow: { getAllWindows: () => [] },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
vi.mock('../settings-store.desktop', () => ({
  readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
}));
vi.mock('../../appSessionState.js', async (original) => ({
  ...(await original<typeof import('../../appSessionState.js')>()),
  getActiveAppSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
  activeOwnerScopeKey: () => 'owner-a:1',
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const channel = 'notification:clear-session-attention';
let executor: AgentIslandService;
const dismiss = vi.fn();
const complete = () => {
  const meta = { sessionId: 's1', agentKind: 'codex' as const };
  executor.handleAgentEvent(meta, { type: 'status', source: 'codex', data: { isRunning: true, status: 'Running' } });
  executor.handleAgentEvent(meta, { type: 'done', source: 'codex', data: {} });
  return getAgentIslandCompletionToken(executor['state'], 's1')!;
};
const overWire = async (args: unknown) => {
  const payload = JSON.parse(JSON.stringify(await runInvoke('controller-1', { channel, args: args as unknown[] })));
  expect(payload.ok).toBe(true);
  return payload.result as unknown;
};
const read = (completionToken: string) => forwardRemoteReadReceipt({
  deviceId: 'executor-1',
  args: ['s1', 'passive', completionToken, { reportCleared: true }],
  assertTrusted: () => {},
  isForeground: () => true,
  forward: overWire,
});

describe('remote read receipt through the device-link dispatcher', () => {
  beforeAll(() => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    executor = new AgentIslandService({
      getMainWindow: () => null,
      nativeHost: { failed: false, headless: true, publish: () => true, suspend: () => undefined },
    });
    executor.setEnabled(false);
    installInvokeCapture();
    initAppBadgeService({
      getWindow: () => null,
      onSessionAttentionCleared: (...cleared) => executor.handleSessionAttentionCleared(...cleared),
      onSessionManualUnreadMarked: (sessionId, onMarked) => executor.handleManualUnreadMarked(sessionId, onMarked),
    });
    setRemoteCompletionDismisser(dismiss);
  });
  afterAll(() => { Object.defineProperty(process, 'platform', platform); });

  it('withdraws only after the executor cleared that batch, and keeps the legacy reply otherwise', async () => {
    const first = complete();
    const second = complete();
    expect(second).not.toBe(first);
    await expect(read(first)).resolves.toEqual({ cleared: false });
    expect(dismiss).not.toHaveBeenCalled();
    await expect(read(second)).resolves.toEqual({ cleared: true });
    expect(dismiss).toHaveBeenCalledExactlyOnceWith('s1', 'executor-1', second, { ownerScopeKey: 'owner-a:1' });
    await expect(read(second)).resolves.toEqual({ cleared: false });

    complete();
    const marked = await runInvoke('controller-1', { channel: 'notification:mark-session-unread', args: ['s1'] });
    expect(marked.ok).toBe(true);
    await expect(read(second)).resolves.toEqual({ cleared: false });
    expect(executor.getSessionActivitySnapshot('s1')?.attention).toBe(true);

    const legacy = complete();
    await expect(overWire(['s1', 'passive', legacy])).resolves.toBeUndefined();
    expect(executor.getSessionActivitySnapshot('s1')?.attention).not.toBe(true);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});

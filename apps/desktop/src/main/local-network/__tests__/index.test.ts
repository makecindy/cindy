import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LocalNetworkConnectOutcome } from '../access';

const originalPlatform = process.platform;

const h = vi.hoisted(() => {
  const prevPlatform = process.platform;
  if (prevPlatform !== 'darwin') {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
  }
  const handlers = new Map<string, (event: unknown, options?: unknown) => unknown>();
  const lanGateway = vi.fn<() => Promise<string | null>>(async () => '192.168.68.1');
  const connectProbe = vi.fn<(host: string, port: number, timeoutMs: number) => Promise<LocalNetworkConnectOutcome>>(
    async () => 'refused',
  );
  const openExternal = vi.fn(async () => undefined);
  const send = vi.fn();
  const fakeWindow = {
    isDestroyed: () => false,
    isFocused: () => true,
    focus: vi.fn(),
    webContents: { send },
  };
  return { handlers, lanGateway, connectProbe, openExternal, send, fakeWindow };
});

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [h.fakeWindow],
    fromWebContents: () => h.fakeWindow,
  },
  ipcMain: {
    handle: (channel: string, fn: (event: unknown, options?: unknown) => unknown) => {
      h.handlers.set(channel, fn);
    },
  },
  shell: {
    openExternal: h.openExternal,
  },
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../security/trustedAppRenderer', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../access', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../access')>();
  return {
    ...actual,
    readMacLanGateway: () => h.lanGateway(),
    connectProbe: (host: string, port: number, timeoutMs: number) => h.connectProbe(host, port, timeoutMs),
  };
});

import { LOCAL_NETWORK_LOCAL } from '../../../shared/localNetwork';
import {
  noteLocalNetworkControlEnabled,
  onLocalNetworkGranted,
  registerLocalNetworkIpc,
} from '../index';

const fakeEvent = { sender: h.fakeWindow.webContents };

function invokeStatus(options?: unknown) {
  return h.handlers.get(LOCAL_NETWORK_LOCAL.STATUS)!(fakeEvent, options);
}

function invokeRequest(options?: unknown) {
  return h.handlers.get(LOCAL_NETWORK_LOCAL.REQUEST)!(fakeEvent, options);
}

describe('local network grant reconnect coordinator', () => {
  let isOwner = true;
  const clientNotifyNetworkChanged = vi.fn();
  const agentNetNetworkChanged = vi.fn();
  let offGranted: (() => void) | null = null;

  beforeAll(() => {
    registerLocalNetworkIpc();
    offGranted = onLocalNetworkGranted(() => {
      if (!isOwner) return;
      clientNotifyNetworkChanged();
      agentNetNetworkChanged();
    });
  });

  afterAll(() => {
    offGranted?.();
    offGranted = null;
    if (process.platform !== originalPlatform) {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  beforeEach(() => {
    vi.useFakeTimers();
    isOwner = true;
    h.lanGateway.mockReset();
    h.lanGateway.mockResolvedValue('192.168.68.1');
    h.connectProbe.mockReset();
    h.connectProbe.mockResolvedValue('refused');
    h.openExternal.mockClear();
    h.send.mockClear();
    clientNotifyNetworkChanged.mockClear();
    agentNetNetworkChanged.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('ignores cold unknown->granted and granted->unknown->granted, then fires once per denied->unknown->granted round even under concurrent reads', async () => {
    h.lanGateway.mockResolvedValueOnce(null);
    expect(await invokeStatus()).toMatchObject({ access: 'unknown' });

    await vi.advanceTimersByTimeAsync(1_500);
    h.lanGateway.mockResolvedValueOnce('192.168.68.1');
    h.connectProbe.mockResolvedValueOnce('refused');
    expect(await invokeStatus()).toMatchObject({ access: 'granted' });
    expect(clientNotifyNetworkChanged).not.toHaveBeenCalled();
    expect(agentNetNetworkChanged).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_500);
    h.lanGateway.mockResolvedValueOnce(null);
    expect(await invokeStatus()).toMatchObject({ access: 'unknown' });

    await vi.advanceTimersByTimeAsync(1_500);
    h.lanGateway.mockResolvedValueOnce('192.168.68.1');
    h.connectProbe.mockResolvedValueOnce('refused');
    expect(await invokeStatus()).toMatchObject({ access: 'granted' });
    expect(clientNotifyNetworkChanged).not.toHaveBeenCalled();
    expect(agentNetNetworkChanged).not.toHaveBeenCalled();

    for (let round = 1; round <= 2; round += 1) {
      await vi.advanceTimersByTimeAsync(1_500);
      h.lanGateway.mockResolvedValueOnce('192.168.68.1');
      h.connectProbe.mockResolvedValueOnce('hostUnreachable');
      expect(await invokeStatus()).toMatchObject({ access: 'denied' });

      await vi.advanceTimersByTimeAsync(1_500);
      h.lanGateway.mockResolvedValueOnce(null);
      expect(await invokeStatus()).toMatchObject({ access: 'unknown' });

      await vi.advanceTimersByTimeAsync(1_500);
      let releaseConnect!: (outcome: LocalNetworkConnectOutcome) => void;
      const connectCallsBefore = h.connectProbe.mock.calls.length;
      h.lanGateway.mockResolvedValue('192.168.68.1');
      h.connectProbe.mockImplementationOnce(
        () => new Promise<LocalNetworkConnectOutcome>((resolve) => { releaseConnect = resolve; }),
      );
      const first = invokeStatus();
      const second = invokeStatus();
      await vi.waitFor(() => {
        expect(h.connectProbe.mock.calls.length).toBe(connectCallsBefore + 1);
      });
      releaseConnect('refused');
      const [firstState, secondState] = await Promise.all([first, second]);
      expect(firstState).toMatchObject({ access: 'granted' });
      expect(secondState).toMatchObject({ access: 'granted' });
      expect(h.connectProbe.mock.calls.length).toBe(connectCallsBefore + 1);
      expect(clientNotifyNetworkChanged).toHaveBeenCalledTimes(round);
      expect(agentNetNetworkChanged).toHaveBeenCalledTimes(round);
    }
  });

  it('keeps settings watch running across consecutive unknown gateway probes after denied, notifies once on granted, and stops polling', async () => {
    h.lanGateway.mockResolvedValue('192.168.68.1');
    h.connectProbe.mockResolvedValueOnce('hostUnreachable');
    const requestState = await invokeRequest({ openSettings: true });
    expect(requestState).toMatchObject({ access: 'denied' });
    expect(h.openExternal).toHaveBeenCalledOnce();

    h.lanGateway.mockClear();
    h.connectProbe.mockClear();
    h.lanGateway
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(null)
      .mockResolvedValue('192.168.68.1');
    h.connectProbe.mockResolvedValue('refused');

    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.lanGateway).toHaveBeenCalledTimes(1);
    expect(clientNotifyNetworkChanged).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.lanGateway).toHaveBeenCalledTimes(2);
    expect(clientNotifyNetworkChanged).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(h.lanGateway).toHaveBeenCalledTimes(3);
    expect(clientNotifyNetworkChanged).toHaveBeenCalledTimes(1);
    expect(agentNetNetworkChanged).toHaveBeenCalledTimes(1);

    h.lanGateway.mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.lanGateway).not.toHaveBeenCalled();
  });

  it('stops polling after 3 minutes of unknown, drops reconnect while ownership is lost without replaying on restore, and still triggers on a new denied->granted round', async () => {
    h.lanGateway.mockResolvedValue('192.168.68.1');
    h.connectProbe.mockResolvedValueOnce('hostUnreachable');
    expect(await invokeRequest({ openSettings: true })).toMatchObject({ access: 'denied' });

    h.lanGateway.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 4_000);
    const probesAtStop = h.lanGateway.mock.calls.length;
    expect(probesAtStop).toBeGreaterThan(10);

    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.lanGateway.mock.calls.length).toBe(probesAtStop);

    isOwner = false;
    h.lanGateway.mockResolvedValue('192.168.68.1');
    h.connectProbe.mockResolvedValue('refused');
    noteLocalNetworkControlEnabled();
    await vi.waitFor(() => {
      expect(h.connectProbe).toHaveBeenCalledTimes(2);
    });
    expect(clientNotifyNetworkChanged).not.toHaveBeenCalled();
    expect(agentNetNetworkChanged).not.toHaveBeenCalled();

    isOwner = true;
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await invokeStatus()).toMatchObject({ access: 'granted' });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(await invokeStatus()).toMatchObject({ access: 'granted' });
    expect(clientNotifyNetworkChanged).not.toHaveBeenCalled();
    expect(agentNetNetworkChanged).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_500);
    h.connectProbe.mockResolvedValueOnce('hostUnreachable');
    expect(await invokeStatus()).toMatchObject({ access: 'denied' });

    await vi.advanceTimersByTimeAsync(1_500);
    h.lanGateway.mockResolvedValueOnce(null);
    expect(await invokeStatus()).toMatchObject({ access: 'unknown' });

    await vi.advanceTimersByTimeAsync(1_500);
    h.lanGateway.mockResolvedValueOnce('192.168.68.1');
    h.connectProbe.mockResolvedValueOnce('refused');
    expect(await invokeStatus()).toMatchObject({ access: 'granted' });
    expect(clientNotifyNetworkChanged).toHaveBeenCalledTimes(1);
    expect(agentNetNetworkChanged).toHaveBeenCalledTimes(1);
  });
});

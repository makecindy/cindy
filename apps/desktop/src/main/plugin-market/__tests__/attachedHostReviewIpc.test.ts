import { EventEmitter } from 'node:events';
import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { registerHostIpcProxies } from '../../host-ipc-proxy.js';
import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveIcon: vi.fn(),
  service: {
    reviewTarget: vi.fn(),
    reviews: vi.fn(),
    myReview: vi.fn(),
  },
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../serverIconCacheHost.js', () => ({
  pluginMarketServerIconCache: { resolve: mocks.resolveIcon },
}));
vi.mock('../service.desktop.js', () => ({
  getPluginMarketService: () => mocks.service,
}));
vi.mock('../../security/trustedAppRenderer.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../security/trustedAppRenderer.js')>()),
  assertTrustedAppRendererEvent: mocks.assertTrustedAppRendererEvent,
}));

import { claimProxiedChannels } from '../../host-delegation.js';
import {
  HOST_SERVED_REVIEW_CHANNELS,
  registerPluginMarketIpc,
} from '../registerIpc.js';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
type FakeIpcMain = { handle(channel: string, handler: Handler): void; __originalHandle?: unknown };

function fakeIpcMain(): { handlers: Map<string, Handler> } {
  const handlers = new Map<string, Handler>();
  const target = ipcMain as unknown as FakeIpcMain;
  delete target.__originalHandle;
  target.handle = (channel: string, handler: Handler) => {
    if (handlers.has(channel)) throw new Error(`duplicate handler ${channel}`);
    handlers.set(channel, handler);
  };
  return { handlers };
}

describe('attached Host review IPC', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('refuses the review family without touching the local service', async () => {
    const { handlers } = fakeIpcMain();
    claimProxiedChannels(ipcMain, () => {}, []);
    registerPluginMarketIpc({ hostAttached: true });

    const event = { sender: { id: 1 } };
    for (const channel of HOST_SERVED_REVIEW_CHANNELS) {
      const handler = handlers.get(channel);
      expect(handler, channel).toBeTypeOf('function');
      await expect((async () => handler!(event, { instanceId: 'instance-a' }, null))()).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
        message: `[UNSUPPORTED_CAPABILITY] ${channel} is served by the attached Host`,
      });
    }
    expect(mocks.assertTrustedAppRendererEvent).toHaveBeenCalledTimes(3);
    expect(mocks.service.reviewTarget).not.toHaveBeenCalled();
    expect(mocks.service.reviews).not.toHaveBeenCalled();
    expect(mocks.service.myReview).not.toHaveBeenCalled();

    const channel = 'plugin-market:cached-server-icon';
    const request = { sha256: 'a'.repeat(64), variant: 'thumb', fetch: true };
    const embeddedHandler = handlers.get(channel)!;
    expect(() => embeddedHandler(event, request)).toThrow(/served by the attached Host/);
    const invoke = vi.fn().mockResolvedValue('icon-from-host');
    const admit = vi.fn();
    registerHostIpcProxies({
      ipcMain: { handle: ipcMain.handle.bind(ipcMain), removeHandler: key => { handlers.delete(key); } },
      proxy: { invoke, captureEvent: vi.fn(), invalidate: vi.fn() },
      entries: [findHostIpcEntry(channel)!],
      admit: { 'trusted-app-renderer': admit, 'trusted-main-shell-renderer': admit, 'trusted-main-window-main-frame': admit },
    });
    const renderer = { sender: new EventEmitter() };
    expect(await handlers.get(channel)!(renderer, request)).toBe('icon-from-host');
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockRejectedValueOnce(new Error('Host disconnected'));
    await expect(handlers.get(channel)!(renderer, request)).rejects.toThrow('Host disconnected');
    expect(mocks.resolveIcon).not.toHaveBeenCalled();
  });

});

import { ipcMain } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  service: {
    reviewTarget: vi.fn(),
    reviews: vi.fn(),
    myReview: vi.fn(),
  },
  assertTrustedAppRendererEvent: vi.fn(),
}));

vi.mock('../service.js', () => ({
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
  });

});

import { describe, expect, it, vi } from 'vitest';
import { createStandbyClipboard } from '../platform/standbyClipboard.js';
import { RemoteDesktopService } from '../remoteDesktopService.js';

function fixture(platform: 'win32' | 'darwin', probe: () => Promise<boolean>) {
  let now = 0;
  const input = vi.fn(async () => true);
  const counter = { read: vi.fn(async () => '42'), stop: vi.fn() };
  const transfer = vi.fn(async () => '{}');
  const clipboard = createStandbyClipboard(platform, 'fixture', input, transfer, counter, probe, vi.fn(), () => now);
  const service = new RemoteDesktopService({
    adapter: {
      platform,
      listDisplays: async () => [{ id: 'win', name: 'fixture', width: 320, height: 240 }],
      canControl: async () => true,
      clipboard,
    },
    getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
  });
  return {
    caps: () => service.handleRequest('viewer', { op: 'capabilities' }),
    later: (ms = 600_000) => { now += ms; },
    close: () => {
      service.dispose();
      expect(transfer).not.toHaveBeenCalled();
      expect(input).not.toHaveBeenCalled();
      expect(counter.read).not.toHaveBeenCalled();
    },
  };
}

describe.each(['win32', 'darwin'] as const)('%s clipboard capability recovery', platform => {
  it.each(['timeout', 'negative reply'])('recovers after a transient %s', async failure => {
    let healthy = false;
    const probe = vi.fn(async () => {
      if (healthy) return true;
      if (failure === 'timeout') throw Object.assign(new Error('fixture'), { killed: true });
      return false;
    });
    const h = fixture(platform, probe);
    try {
      expect(await h.caps()).not.toHaveProperty('clipboardSync');
      expect(probe).toHaveBeenCalledTimes(1);
      healthy = true;
      h.later(4_999);
      expect(await h.caps()).not.toHaveProperty('clipboardSync');
      expect(probe).toHaveBeenCalledTimes(1);
      h.later(1);
      const [next, concurrent] = await Promise.all([h.caps(), h.caps()]);
      expect(concurrent).toHaveProperty('clipboardSync', true);
      expect({ attempts: probe.mock.calls.length, enabled: Object.hasOwn(next as object, 'clipboardSync') })
        .toEqual({ attempts: 2, enabled: true });
    } finally {
      h.close();
    }
  });

  it('shares successful probes and continues to advertise support', async () => {
    const probe = vi.fn(async () => true);
    const h = fixture(platform, probe);
    try {
      const caps = await Promise.all([h.caps(), h.caps()]);
      for (const result of caps) expect(result).toHaveProperty('clipboardSync', true);
      expect(probe).toHaveBeenCalledTimes(1);
    } finally {
      h.close();
    }
  });

  it('does not advertise a helper that stays unavailable', async () => {
    const probe = vi.fn(async () => false);
    const h = fixture(platform, probe);
    try {
      expect(await h.caps()).not.toHaveProperty('clipboardSync');
      h.later();
      expect(await h.caps()).not.toHaveProperty('clipboardSync');
      expect(await h.caps()).not.toHaveProperty('clipboardSync');
      expect(probe).toHaveBeenCalledTimes(2);
    } finally {
      h.close();
    }
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => undefined,
    removeItem: async () => undefined,
    getAllKeys: async () => [],
    multiRemove: async () => undefined,
  },
}));

import {
  __testing,
  clearHomeSessionPrCache,
  guardPrReads,
  loadHomeSessionPr,
  prReadLinkGeneration,
  type HomeSessionPrInfo,
} from '@/session/homeSessionPrStore';

const REFS = 'git-context:pr-refs:list';
const STATUS = 'git-context:pr-status';

const ref = {
  id: 'pr-1',
  sessionId: 's-1',
  owner: 'o',
  repo: 'r',
  prNumber: 1,
  url: 'https://github.com/o/r/pull/1',
  firstSeenAt: 1,
  lastSeenAt: 1,
};

function refusal(channel: string): Error {
  return Object.assign(new Error(`channel '${channel}' not allowed remotely`), { code: 'CHANNEL_NOT_ALLOWED' });
}

afterEach(() => {
  __testing.reset();
});

describe('home row PR reads from a computer that does not offer them', () => {
  it('stops asking once refused and asks again on a new link or account', async () => {
    let generation = 'link-1';
    const remote = vi.fn(async (_deviceId: string, channel: string): Promise<never> => {
      throw refusal(channel);
    });
    const invoke = guardPrReads(remote as never, () => generation);
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('not allowed remotely');
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('not allowed remotely');
    expect(remote).toHaveBeenCalledTimes(1);

    generation = 'link-2';
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow();
    expect(remote).toHaveBeenCalledTimes(2);

    await clearHomeSessionPrCache();
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow();
    expect(remote).toHaveBeenCalledTimes(3);
  });

  it('keeps the last known status without asking again once the status read is refused', async () => {
    const remote = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === REFS) return [ref];
      throw refusal(channel);
    });
    const invoke = guardPrReads(remote as never, () => 'link-1');
    const known: HomeSessionPrInfo = {
      ref,
      status: { ...ref, ok: true, status: 'open', title: 'T', htmlUrl: ref.url, branch: 'b', unresolvedCount: 0 },
    };
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1', known)).resolves.toEqual(known);
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1', known)).resolves.toEqual(known);
    expect(remote.mock.calls.map(([, channel]) => channel)).toEqual([REFS, STATUS, REFS]);
  });

  it('keeps asking after passing failures', async () => {
    const remote = vi.fn(async (): Promise<never> => {
      throw new Error('[DEVICE_LINK_TIMEOUT] no result within 30000ms');
    });
    const invoke = guardPrReads(remote as never, () => 'link-1');
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('TIMEOUT');
    await expect(loadHomeSessionPr(invoke, 'headless', 's-1')).rejects.toThrow('TIMEOUT');
    expect(remote).toHaveBeenCalledTimes(2);
  });

  it('tells links apart by account, connection, peer link, Agent-Net session and presence', () => {
    const link = {
      connectionEpoch: 1,
      getConnectionEpoch: () => 2,
      getPeerLinkIdentity: () => ({ linkGeneration: 3, sessionGeneration: 9 }) as never,
      getDevicePresenceEpoch: () => 4,
    };
    const base = prReadLinkGeneration(link, '1', 'headless');
    expect(prReadLinkGeneration(link, '2', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getConnectionEpoch: () => 5 }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getPeerLinkIdentity: () => ({ linkGeneration: 6, sessionGeneration: 9 }) as never }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getPeerLinkIdentity: () => ({ linkGeneration: 3, sessionGeneration: 10 }) as never }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ ...link, getDevicePresenceEpoch: () => 7 }, '1', 'headless')).not.toBe(base);
    expect(prReadLinkGeneration({ connectionEpoch: 8 }, '1', 'headless')).toBe(JSON.stringify(['1', 8, 0, 0, 0]));
  });
});

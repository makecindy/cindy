import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRecapCache, digest, refreshLibrary } from '../recap/library';

const state = vi.hoisted(() => ({ generation: 1, route: 1, files: new Map<string, string>() }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ generation: state.generation }),
  isMobileAuthOwnerCurrent: (auth: { generation: number }) => auth.generation === state.generation,
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getSelfHostedRelayRouteGeneration: () => state.route,
}));
vi.mock('@/utils/gunzipOffThread', () => ({ gunzipBase64OffThread: async (s: string) => s }));
vi.mock('@cindy/device-link', () => ({ isScopedPeer: (id: string) => id === 'guest' }));
vi.mock('expo-file-system', () => {
  class File {
    constructor(
      _root: unknown,
      readonly name: string,
    ) {}
    get exists() {
      return state.files.has(this.name);
    }
    get size() {
      return state.files.get(this.name)?.length ?? 0;
    }
    async text() {
      return state.files.get(this.name);
    }
    delete() {
      state.files.delete(this.name);
    }
    write(value: string) {
      state.files.set(this.name, value);
    }
  }
  return {
    File,
    Paths: { cache: { list: () => [...state.files.keys()].map((name) => new File(null, name)) } },
  };
});
const owner = digest('a');
const active = { status: 'online', connectionEpoch: 1, availabilityVersion: 1 } as const;
const offline = { ...active, status: 'stopped' } as const;
const list = async () => ({
  devices: ['private-computer', 'guest', 'share:provider'].map((deviceId) => ({
    deviceId,
    platform: 'darwin',
    online: true,
    remoteControlEnabled: true,
    isSelf: false,
  })),
});
const reply = {
  format: 'usage-device-rows-v1',
  rowsGz: JSON.stringify({
    modelRows: [
      {
        day: '2026-01-02',
        model: 'gpt-5.4',
        agentKind: 'codex',
        inputTokens: 50,
        outputTokens: 1,
        cacheReadTokens: 12,
        cacheCreateTokens: 4,
      },
    ],
  }),
};

describe('phone recap cache', () => {
  beforeEach(() => {
    state.route = state.generation = 1;
    state.files.clear();
    clearRecapCache();
  });
  it('shares an in-flight read, excludes guest peers, and separates offline snapshots on logout', async () => {
    const reader = { list, request: vi.fn(async () => reply) };
    const start = () => refreshLibrary(owner, 1, 1, active, reader);
    const [a, b] = await Promise.all([start(), start()]);
    expect(a).toBe(b);
    expect(reader.request).toHaveBeenCalledTimes(1);
    expect(a.online).toEqual(['private-computer']);
    expect([...state.files.values()].join('')).not.toContain('private-computer');
    const saved = await refreshLibrary(owner, 1, 1, offline, reader);
    expect(saved.snapshots).toHaveLength(1);
    expect(saved.partial).toBe(true);
    expect((await refreshLibrary(digest('b'), 2, 1, offline, reader)).snapshots).toEqual([]);
    clearRecapCache();
    expect((await refreshLibrary(owner, 1, 1, offline, reader)).snapshots).toEqual([]);
  });
  it('can still read connections on an authorized computer when only usage synchronization fails', async () => {
    const roster = await list();
    const device = roster.devices[0];
    const result = await refreshLibrary(owner, 1, 1, active, {
      list: async () => ({ devices: [
        ...roster.devices,
        { ...device, deviceId: 'offline', online: false },
        { ...device, deviceId: 'disabled', remoteControlEnabled: false },
        { ...device, deviceId: 'phone', platform: 'ios' },
      ] }),
      request: async () => ({ oversize: true }),
    });
    expect(result).toEqual({ partial: true, snapshots: [], online: ['private-computer'] });
  });
  it.each(['route', 'generation'] as const)('rejects late responses after a %s change', async (key) => {
    await expect(
      refreshLibrary(owner, 1, 1, active, {
        list,
        request: async () => {
          state[key]++;
          return reply;
        },
      }),
    ).rejects.toThrow('Expired');
    expect(state.files.size).toBe(0);
  });
  it('supersedes a stale response when a computer reconnects', async () => {
    let finish!: (response: typeof reply) => void;
    const delayed = new Promise<typeof reply>((done) => {
      finish = done;
    });
    const request = vi.fn(() => delayed);
    const old = refreshLibrary(owner, 1, 1, active, { list, request });
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    const newer = await refreshLibrary(
      owner,
      1,
      1,
      { ...active, availabilityVersion: 2 },
      { list, request: async () => reply },
    );
    finish({ ...reply, rowsGz: '{"modelRows":[]}' });
    await expect(old).rejects.toThrow('Expired');
    const saved = await refreshLibrary(owner, 1, 1, offline, { list, request });
    expect(saved.snapshots).toEqual(newer.snapshots);
    expect(saved.snapshots[0].rows[0].tokens).toBe(67);
  });
});

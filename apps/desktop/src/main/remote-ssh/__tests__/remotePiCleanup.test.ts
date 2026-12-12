import { describe, expect, it, vi, beforeEach } from 'vitest';

const {
  mockPiManagerList,
  mockPiManagerKill,
  mockGetMakerIfReady,
} = vi.hoisted(() => ({
  mockPiManagerList: vi.fn(),
  mockPiManagerKill: vi.fn(),
  mockGetMakerIfReady: vi.fn(),
}));

vi.mock('../../maker-host/pi-manager-client.js', () => ({
  piManagerList: mockPiManagerList,
  piManagerKill: mockPiManagerKill,
}));

vi.mock('../../maker-host/index.js', () => ({
  getMakerIfReady: mockGetMakerIfReady,
}));

import { buildRemotePiQuickTestModelsJson, cleanupRemotePiDaemonsOnHost } from '../index.js';
import type { RemoteHost } from '@cindy/maker-remote-ssh';

function makeHost(id: string): RemoteHost {
  return { id } as unknown as RemoteHost;
}

function makeSession(sessionId: string, ageMs = 60_000, lastActivityMs = 2_000_000) {
  return {
    sessionId,
    ageMs,
    startedAt: Date.now(),
    pid: 1,
    sockPath: '/tmp/x',
    envHash: 'h',
    lastActivity: Date.now(),
    lastActivityMs,
    isAttached: false,
  };
}

describe('buildRemotePiQuickTestModelsJson', () => {
  it.each([
    ['https://gateway.example', 'https://gateway.example/v1'],
    ['https://gateway.example/v1/', 'https://gateway.example/v1'],
  ])('uses the XD Pi Responses API root for %s', (endpoint, expectedBaseUrl) => {
    expect(JSON.parse(buildRemotePiQuickTestModelsJson(endpoint))).toEqual({
      providers: {
        cindy: {
          baseUrl: expectedBaseUrl,
          api: 'openai-responses',
          apiKey: '$CINDY_PI_API_KEY',
          models: [{ id: 'dummy-quick', name: 'Quick Test' }],
        },
      },
    });
  });
});

describe('cleanupRemotePiDaemonsOnHost (real function)', () => {
  const host = makeHost('test-host');

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetMakerIfReady.mockReturnValue({ listActiveSessions: () => [] });
  });

  it('no-ops when list returns empty sessions', async () => {
    mockPiManagerList.mockResolvedValue({ sessions: [] });

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).not.toHaveBeenCalled();
    expect(mockPiManagerList).toHaveBeenCalled();
  });

  it('kills each stale session (older than 30s)', async () => {
    mockPiManagerList.mockResolvedValue({
      sessions: [
        makeSession('old-1', 60_000),
        makeSession('old-2', 120_000),
      ],
    });
    mockPiManagerKill.mockResolvedValue(undefined);

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).toHaveBeenCalledTimes(2);
    expect(mockPiManagerKill).toHaveBeenNthCalledWith(1, host, expect.anything(), 'old-1');
    expect(mockPiManagerKill).toHaveBeenNthCalledWith(2, host, expect.anything(), 'old-2');
  });

  it('skips young sessions (< 30s) — protects sessions still registering (round 12 MEDIUM-4)', async () => {
    mockPiManagerList.mockResolvedValue({
      sessions: [
        makeSession('young-1', 1_000),
        makeSession('old-1', 60_000),
      ],
    });
    mockPiManagerKill.mockResolvedValue(undefined);

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).toHaveBeenCalledTimes(1);
    expect(mockPiManagerKill).toHaveBeenCalledWith(host, expect.anything(), 'old-1');
  });

  it('skips sessions active in the local Maker (round 9 HIGH-3 — cross-host kill protection)', async () => {
    mockGetMakerIfReady.mockReturnValue({
      listActiveSessions: () => [{ id: 'active-1', agentKind: 'pi', remoteHostId: 'other-host' }],
    });
    mockPiManagerList.mockResolvedValue({
      sessions: [
        makeSession('active-1', 60_000),
        makeSession('orphan-1', 60_000),
      ],
    });
    mockPiManagerKill.mockResolvedValue(undefined);

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).toHaveBeenCalledTimes(1);
    expect(mockPiManagerKill).toHaveBeenCalledWith(host, expect.anything(), 'orphan-1');
  });

  it('continues to next session when individual kill fails (best-effort)', async () => {
    mockPiManagerList.mockResolvedValue({
      sessions: [
        makeSession('sess-ok-1', 60_000),
        makeSession('sess-fail', 60_000),
        makeSession('sess-ok-2', 60_000),
      ],
    });
    mockPiManagerKill
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('connection lost'))
      .mockResolvedValueOnce(undefined);

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).toHaveBeenCalledTimes(3);
  });

  it('catches list failure (best-effort, no throw)', async () => {
    mockPiManagerList.mockRejectedValue(new Error('daemon not running'));

    await expect(cleanupRemotePiDaemonsOnHost(host)).resolves.toBeUndefined();
    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });

  it('skips attached sessions (round 40-w2 HIGH — cross-window kill protection)', async () => {
    mockPiManagerList.mockResolvedValue({
      sessions: [
        makeSession('attached-other-window', 120_000),
        makeSession('detached-orphan', 120_000),
      ].map((s) => (s.sessionId === 'attached-other-window' ? { ...s, isAttached: true } : s)),
    });
    mockPiManagerKill.mockResolvedValue(undefined);

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).toHaveBeenCalledTimes(1);
    expect(mockPiManagerKill).toHaveBeenCalledWith(host, expect.anything(), 'detached-orphan');
  });

  it('skips session with missing ageMs (unknown age — defensive)', async () => {
    mockPiManagerList.mockResolvedValue({
      sessions: [
        { sessionId: 'no-started', pid: 1, sockPath: '/x', envHash: 'h', lastActivity: Date.now(), isAttached: false } as never,
      ],
    });
    mockPiManagerKill.mockResolvedValue(undefined);

    await cleanupRemotePiDaemonsOnHost(host);

    expect(mockPiManagerKill).not.toHaveBeenCalled();
  });
});

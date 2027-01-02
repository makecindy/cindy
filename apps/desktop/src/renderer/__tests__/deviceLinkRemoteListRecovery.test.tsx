// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ devices: [] as unknown[] }));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, deviceId: 'self', dataOwnerId: 'test-owner' }),
}));
vi.mock('@/hooks/useAgentCapabilities', () => ({
  getDeviceCapabilitiesGeneration: () => 0,
  getInterestedDeviceCapabilityTargets: () => [],
  prefetchDeviceCapabilities: vi.fn(),
  evictDeviceCapabilities: vi.fn(),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  getInterestedDeviceProviderTargets: () => [],
  prefetchDeviceProviders: vi.fn(),
  evictDeviceProviders: vi.fn(() => 1),
  isDeviceProvidersGenerationCurrent: vi.fn(() => true),
}));
vi.mock('@/hooks/useGitSafetySettings', () => ({
  prefetchDeviceGitSafetySettings: vi.fn(),
  evictDeviceGitSafetySettings: vi.fn(),
}));
vi.mock('@/features/device-link/mirrorCacheClient', () => ({
  cancelSessionListPersist: vi.fn(),
  clearCachedDevice: vi.fn(),
  clearMirrorCacheAccountState: vi.fn(),
  readCachedSessionList: vi.fn(async () => []),
  scheduleSessionListPersist: vi.fn(),
  sessionListOwnerTokensReady: () => true,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('@/features/bots/companionCloudStore', () => ({
  useCompanionCloud: () => ({ enabled: false, actors: [] }),
  companionCloudApi: () => null,
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', async (original) => ({
  ...(await original<object>()),
  useDeviceLinkDeviceList: () => h.devices,
}));

import {
  DeviceLinkError,
  REMOTE_RESOURCE_CHANGED_CHANNEL,
  REMOTE_RESOURCE_LIST_CHANNEL,
} from '@cindy/device-link';
import { BOT_GROUP_REMOTE_COLLECTION_ID } from '@cindy/maker-shared/botGroupChat';
import { PROJECT_ALIASES_GET_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useRemoteBotSync } from '@/features/bots/useRemoteBots';
import {
  __resetRemoteGroupAssistantSessionsForTests,
  useRemoteGroupAssistantSessionSync,
} from '@/features/bots/remoteGroupAssistantSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { useDeviceLinkRemoteProjects } from '@/features/device-link/useDeviceLinkRemoteProjects';
import { createResponsivenessTracker } from '../../main/device-link/responsivenessTracker';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const SESSIONS = 'local-db:sessions:list';
const TEAMMATES = 'teammates';
const GROUPS = BOT_GROUP_REMOTE_COLLECTION_ID;
type Answers = 'everything' | 'health checks only' | 'everything except teammate lists'
  | 'everything except teammates';

const peer = (deviceId: string) => ({
  deviceId, name: deviceId, platform: 'darwin', appVersion: null, lastSeenAt: null,
  online: true, remoteControlEnabled: true, busy: false, controlEnabled: true, isSelf: false,
});

vi.useFakeTimers();
beforeEach(() => {
  vi.useFakeTimers();
  setDataOwnerGeneration('test-owner', 1);
  __resetRemoteGroupAssistantSessionsForTests();
  h.devices = [peer('slow'), peer('healthy')];
});

const advance = async (ms: number) => {
  for (let elapsed = 0; elapsed < ms; elapsed += SECOND) {
    await act(async () => { await vi.advanceTimersByTimeAsync(SECOND); });
  }
};

function connect() {
  let answers: Answers = 'everything';
  let markedUnresponsive = 0;
  const sent: { deviceId: string; read: string; answered: boolean; at: number }[] = [];
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const emit = (name: string, event: unknown) => listeners.get(name)?.forEach(listener => listener(event));
  const send = (deviceId: string, channel: string, args: unknown[] = [], healthCheck = false) => {
    const collectionId = (args[0] as { collectionId?: string } | undefined)?.collectionId;
    const read = healthCheck ? 'health check' : collectionId ?? channel;
    const answered = deviceId === 'healthy' || answers === 'everything' || healthCheck
      || (answers === 'everything except teammate lists' && channel !== REMOTE_RESOURCE_LIST_CHANNEL)
      || (answers === 'everything except teammates' && read !== TEAMMATES);
    sent.push({ deviceId, read, answered, at: Date.now() });
    if (!answered) {
      return new Promise<unknown>((_, reject) => {
        setTimeout(() => reject(new DeviceLinkError('INVOKE_TIMEOUT', 'timeout')), 30 * SECOND);
      });
    }
    return Promise.resolve(
      channel === REMOTE_RESOURCE_LIST_CHANNEL ? { collectionId, items: [] }
        : channel === PROJECT_ALIASES_GET_CHANNEL ? { aliases: [], platform: 'darwin' }
          : channel === 'maker:schedule:list-sidebar-index-runs' ? { runs: [] } : [],
    );
  };
  const tracker = createResponsivenessTracker({
    isProbeEligible: () => true,
    probeInvoke: (deviceId, channel, args) => send(deviceId, channel, args, true),
    onUnresponsiveChanged: (deviceId, unresponsive, recovered) => {
      if (unresponsive) markedUnresponsive += 1;
      emit('onResponsivenessChanged', { deviceId, unresponsive, recovered });
    },
  });
  const guarded = async (deviceId: string, channel: string, args: unknown[] = []) => {
    try {
      return await tracker.guardInvoke(deviceId, channel, () => send(deviceId, channel, args));
    } catch (error) {
      throw new Error((error as DeviceLinkError).code === 'INVOKE_TIMEOUT'
        ? '[DEVICE_LINK_TIMEOUT] timeout' : '[DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open');
    }
  };
  const events = Object.fromEntries([
    'onResponsivenessChanged', 'onUntrustedTransportChanged', 'onPresenceChanged', 'onRemotePush',
    'onStatusChanged', 'onAccessRevoked', 'onControlTargetChanged', 'onPeerLinkReset',
    'onPeerLinkReopened', 'onDeviceDirectoryInvalidated', 'onOwnershipChanged',
  ].map(name => [name, (listener: (event: unknown) => void) => {
    const registered = listeners.get(name) ?? new Set();
    listeners.set(name, registered.add(listener));
    return () => { registered.delete(listener); };
  }]));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onWindowHiddenChange: () => () => {},
      deviceLink: {
        ...events,
        invoke: guarded,
        subscribe: (deviceId: string) => guarded(deviceId, 'subscribe'),
        unsubscribe: async () => {},
        getState: async () => ({ linkStatus: 'online', disabledControlDeviceIds: [] }),
        listDevices: async () => ({ devices: h.devices }),
      },
    },
  });
  const healthChecks = setInterval(() => tracker.probeTick(), 5 * SECOND);
  renderHook(() => {
    useDeviceLinkRemoteProjects(true, 'sidebar');
    useRemoteBotSync();
    useRemoteGroupAssistantSessionSync();
  });
  return {
    answer: (next: Answers) => { answers = next; },
    teammatesChanged: () => emit('onRemotePush', {
      deviceId: 'slow', channel: REMOTE_RESOURCE_CHANGED_CHANNEL, payload: { collectionId: TEAMMATES },
    }),
    count: (deviceId: string, read: string, since = 0) =>
      sent.filter(row => row.deviceId === deviceId && row.read === read && row.at >= since).length,
    answeredAfter: (read: string, since: number) => {
      const row = sent.find(item => item.deviceId === 'slow' && item.read === read && item.answered && item.at >= since);
      return row ? (row.at - since) / SECOND : Infinity;
    },
    markedUnresponsive: () => markedUnresponsive,
    close: () => clearInterval(healthChecks),
  };
}

it.each([0, 15, 30, 45, 60, 75, 90])(
  'reads every list again within three minutes after an hour of answering only health checks (+%i s)',
  async (offsetSeconds) => {
    const link = connect();
    try {
      link.answer('health checks only');
      await advance(HOUR + offsetSeconds * SECOND);
      expect(link.count('slow', TEAMMATES)).toBeLessThanOrEqual(4);
      expect(link.count('slow', GROUPS)).toBeLessThanOrEqual(4);
      link.answer('everything');
      const recoveredAt = Date.now();
      await advance(3 * MINUTE);
      for (const read of [SESSIONS, PROJECT_ALIASES_GET_CHANNEL, TEAMMATES, GROUPS]) {
        expect(link.answeredAfter(read, recoveredAt), read).toBeLessThanOrEqual(180);
      }
      const settled = [link.count('slow', TEAMMATES), link.count('slow', GROUPS)];
      await advance(10 * MINUTE);
      expect([link.count('slow', TEAMMATES), link.count('slow', GROUPS)]).toEqual(settled);
    } finally { link.close(); }
  },
);

it('reads the teammate lists again when only they had been failing', async () => {
  const link = connect();
  try {
    link.answer('everything except teammate lists');
    await advance(5 * MINUTE);
    link.answer('everything');
    const recoveredAt = Date.now();
    await advance(3 * MINUTE);
    expect(link.answeredAfter(TEAMMATES, recoveredAt)).toBeLessThanOrEqual(180);
    expect(link.answeredAfter(GROUPS, recoveredAt)).toBeLessThanOrEqual(180);
  } finally { link.close(); }
});

it.each([0, 10, 20, 30, 40, 50])(
  'reads the group list again while teammates keep changing and failing (+%i s)',
  async (offsetSeconds) => {
    const link = connect();
    try {
      link.answer('everything except teammate lists');
      await advance(5 * MINUTE + offsetSeconds * SECOND);
      link.answer('everything except teammates');
      const recoveredAt = Date.now();
      const groupReads = link.count('slow', GROUPS);
      const teammateReads = link.count('slow', TEAMMATES);
      for (let minute = 0; minute < 10; minute += 1) {
        link.teammatesChanged();
        await advance(MINUTE);
      }
      expect(link.count('slow', TEAMMATES) - teammateReads).toBeGreaterThanOrEqual(10);
      expect(link.count('slow', TEAMMATES) - teammateReads).toBeLessThanOrEqual(15);
      expect(link.answeredAfter(GROUPS, recoveredAt)).toBeLessThanOrEqual(180);
      expect(link.count('slow', GROUPS) - groupReads).toBe(1);
    } finally { link.close(); }
  },
);

it('keeps reads of lists that never answer sparse, without slowing down another computer', async () => {
  const link = connect();
  try {
    link.answer('everything except teammate lists');
    await advance(HOUR);
    const lastHalfHour = Date.now() - HOUR / 2;
    expect(link.count('slow', TEAMMATES, lastHalfHour)).toBeLessThanOrEqual(15);
    expect(link.count('slow', GROUPS, lastHalfHour)).toBeLessThanOrEqual(15);
    expect(link.markedUnresponsive()).toBeLessThanOrEqual(1);
    expect(link.count('slow', SESSIONS)).toBeGreaterThanOrEqual(55);
    expect(link.count('healthy', SESSIONS)).toBeGreaterThanOrEqual(55);
    expect(link.count('healthy', TEAMMATES)).toBe(1);
  } finally { link.close(); }
});

afterEach(() => {
  cleanup();
  remoteProjectsStore.clear();
  setDataOwnerGeneration(null);
  vi.useRealTimers();
});

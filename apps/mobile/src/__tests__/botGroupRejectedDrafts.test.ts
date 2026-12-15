// @vitest-environment jsdom
import { act, createElement as el } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const disk = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
    getAllKeys: vi.fn(async () => [...disk.keys()]),
  },
}));

import AsyncStorage from '@react-native-async-storage/async-storage';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { durableOutboxRecordKey } from '@/session/durableOutbox';
import {
  consumeBotGroupRejectedDraft,
  hydrateBotGroupRejectedDrafts,
  markBotGroupRejectedDraftNotified,
  peekBotGroupRejectedDraft,
  resetBotGroupRejectedDraftsForTest,
  saveBotGroupRejectedDraft,
  useBotGroupRejectedDraft,
  type BotGroupRejectedDraft,
} from '@/session/botGroupRejectedDrafts';
import {
  clearMobileBotGroupSlowmodeCooldown,
  nextMobileBotGroupSlowmodeSyncEpoch,
  recordMobileBotGroupSlowmodeLimit,
  useMobileBotGroupSlowmodeCooldown,
} from '@/session/botGroupSlowmode';

let host: HTMLDivElement;
let root: Root | undefined;

function sampleDraft(overrides: Partial<BotGroupRejectedDraft> = {}): BotGroupRejectedDraft {
  return {
    clientId: 'client-1',
    accountId: 'global:u1',
    roomId: 'room-1',
    reason: 'SLOWMODE_LIMITED',
    text: 'Draft message',
    attachments: [],
    createdAt: 1000,
    ...overrides,
  };
}

beforeEach(() => {
  disk.clear();
  resetBotGroupRejectedDraftsForTest();
  clearMobileBotGroupSlowmodeCooldown();
  host = document.createElement('div');
  document.body.appendChild(host);
});

afterEach(async () => {
  if (root) {
    await act(async () => { root?.unmount(); });
    root = undefined;
  }
  setMobileAuthOwner(null);
  host.remove();
  vi.useRealTimers();
});

describe('botGroupRejectedDrafts', () => {
  it('scopes drafts by account, room, and thread, persists across restart, deduplicates by clientId, and tracks notification', async () => {
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'c-main',
      accountId: 'global:u1',
      roomId: 'room-1',
      text: 'Main draft',
      title: 'Topic title',
      createdAt: 2000,
    }));
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'c-main',
      accountId: 'global:u1',
      roomId: 'room-1',
      text: 'Duplicate ignored',
      createdAt: 2500,
    }));
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'c-thread',
      accountId: 'global:u1',
      roomId: 'room-1',
      threadRootId: 'root-1',
      reason: 'TOPIC_LOCKED',
      text: 'Thread reply draft',
      createdAt: 1500,
    }));
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'c-other-account',
      accountId: 'global:u2',
      roomId: 'room-1',
      text: 'Other account draft',
      createdAt: 1000,
    }));

    expect(peekBotGroupRejectedDraft('global:u1', 'room-1')?.text).toBe('Main draft');
    expect(peekBotGroupRejectedDraft('global:u1', 'room-1', 'root-1')?.text).toBe('Thread reply draft');
    expect(peekBotGroupRejectedDraft('global:u1', 'room-1', 'root-2')).toBeNull();
    expect(peekBotGroupRejectedDraft('global:u2', 'room-1')?.text).toBe('Other account draft');

    await markBotGroupRejectedDraftNotified('global:u1', 'room-1', 'root-1', 'c-thread');

    resetBotGroupRejectedDraftsForTest();
    expect(peekBotGroupRejectedDraft('global:u1', 'room-1', 'root-1')).toBeNull();

    let observed: BotGroupRejectedDraft | null = null;
    function Harness({ accountId, roomId, threadRootId }: { accountId: string; roomId: string; threadRootId?: string }) {
      observed = useBotGroupRejectedDraft(accountId, roomId, threadRootId);
      return null;
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(el(Harness, { accountId: 'global:u1', roomId: 'room-1', threadRootId: 'root-1' }));
    });
    expect(observed).toMatchObject({
      clientId: 'c-thread',
      reason: 'TOPIC_LOCKED',
      text: 'Thread reply draft',
      notified: true,
    });

    await act(async () => {
      await consumeBotGroupRejectedDraft('global:u1', 'room-1', 'root-1', 'c-thread');
    });
    expect(observed).toBeNull();

    resetBotGroupRejectedDraftsForTest();
    await hydrateBotGroupRejectedDrafts('global:u1', 'room-1', 'root-1');
    expect(peekBotGroupRejectedDraft('global:u1', 'room-1', 'root-1')).toBeNull();
    await hydrateBotGroupRejectedDrafts('global:u2', 'room-1');
    expect(peekBotGroupRejectedDraft('global:u2', 'room-1')?.clientId).toBe('c-other-account');
  });

  it('aborts save without overwriting persisted drafts when AsyncStorage hydration fails', async () => {
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'existing-1',
      accountId: 'global:u1',
      roomId: 'room-err',
      text: 'Existing persisted draft',
      createdAt: 1000,
    }));
    resetBotGroupRejectedDraftsForTest();
    vi.mocked(AsyncStorage.getItem).mockRejectedValueOnce(new Error('STORAGE_READ_FAILED'));
    await expect(saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'new-2',
      accountId: 'global:u1',
      roomId: 'room-err',
      text: 'New draft',
      createdAt: 2000,
    }))).rejects.toThrow('STORAGE_READ_FAILED');
    await hydrateBotGroupRejectedDrafts('global:u1', 'room-err');
    expect(peekBotGroupRejectedDraft('global:u1', 'room-err')?.clientId).toBe('existing-1');
  });

  it('reconciles interrupted pendingOutboxRemoval withdrawals on startup against persisted outbox records', async () => {
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'still-in-outbox',
      accountId: 'global:u1',
      roomId: 'room-crash',
      text: 'Outbox still owns this',
      createdAt: 1000,
    }), { deferPublish: true });
    await saveBotGroupRejectedDraft(sampleDraft({
      clientId: 'already-removed',
      accountId: 'global:u1',
      roomId: 'room-crash',
      text: 'Outbox already deleted this',
      createdAt: 2000,
    }), { deferPublish: true });
    expect(peekBotGroupRejectedDraft('global:u1', 'room-crash')).toBeNull();

    disk.set(durableOutboxRecordKey('global:u1', '', 'room-crash', 'still-in-outbox'), JSON.stringify({ version: 1 }));

    resetBotGroupRejectedDraftsForTest();
    await hydrateBotGroupRejectedDrafts('global:u1', 'room-crash');

    expect(peekBotGroupRejectedDraft('global:u1', 'room-crash')).toMatchObject({
      clientId: 'already-removed',
      text: 'Outbox already deleted this',
    });
    expect(peekBotGroupRejectedDraft('global:u1', 'room-crash')?.pendingOutboxRemoval).toBeUndefined();
  });
});

describe('useMobileBotGroupSlowmodeCooldown', () => {
  it('clears server cooldown across account switches and across composer remounts when a newer verifiedEpoch arrives', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));
    setMobileAuthOwner('member-1');

    let state = { remainingMs: 0, remainingSeconds: 0, active: false };
    function Harness({ intervalSeconds, verifiedEpoch }: { intervalSeconds: number; verifiedEpoch?: number }) {
      state = useMobileBotGroupSlowmodeCooldown({
        groupId: 'room-remount',
        scope: 'message',
        intervalSeconds,
        verifiedEpoch,
      });
      return null;
    }

    const staleEpoch = nextMobileBotGroupSlowmodeSyncEpoch();
    recordMobileBotGroupSlowmodeLimit('room-remount', 'message', Date.now() + 3600_000);

    root = createRoot(host);
    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 30, verifiedEpoch: staleEpoch }));
    });
    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 0, verifiedEpoch: staleEpoch }));
    });
    expect(state.active).toBe(true);
    expect(state.remainingSeconds).toBe(3600);

    await act(async () => { root!.unmount(); });
    root = createRoot(host);
    const freshEpoch = nextMobileBotGroupSlowmodeSyncEpoch();
    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 0, verifiedEpoch: freshEpoch }));
    });
    expect(state.active).toBe(false);

    await act(async () => {
      recordMobileBotGroupSlowmodeLimit('room-remount', 'message', Date.now() + 3600_000);
      root!.render(el(Harness, { intervalSeconds: 0, verifiedEpoch: freshEpoch }));
    });
    expect(state.active).toBe(true);

    await act(async () => {
      setMobileAuthOwner('admin-2');
    });
    expect(state.active).toBe(false);
  });

  it('does not loop or wipe cooldown when two mounted subscribers observe 0 and 30 second intervals concurrently', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));

    let renders = 0;
    let staleState = { remainingMs: 0, remainingSeconds: 0, active: false };
    let freshState = { remainingMs: 0, remainingSeconds: 0, active: false };
    function DualHarness() {
      renders += 1;
      staleState = useMobileBotGroupSlowmodeCooldown({ groupId: 'room-dual', scope: 'message', intervalSeconds: 0 });
      freshState = useMobileBotGroupSlowmodeCooldown({ groupId: 'room-dual', scope: 'message', intervalSeconds: 30 });
      return null;
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(el(DualHarness));
    });
    await act(async () => {
      recordMobileBotGroupSlowmodeLimit('room-dual', 'message', Date.now() + 20_000);
    });
    expect(renders).toBeLessThan(10);
    expect(staleState.active).toBe(true);
    expect(freshState.active).toBe(true);
    expect(freshState.remainingSeconds).toBe(20);
  });

  it('preserves unexpired serverRetryAt while local interval is still 0, then clears when slowmode explicitly turns off', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-15T00:00:00Z'));

    let state = { remainingMs: 0, remainingSeconds: 0, active: false };
    function Harness({ intervalSeconds }: { intervalSeconds: number }) {
      state = useMobileBotGroupSlowmodeCooldown({
        groupId: 'room-slow',
        scope: 'message',
        intervalSeconds,
      });
      return null;
    }

    root = createRoot(host);
    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 0 }));
    });
    expect(state.active).toBe(false);

    await act(async () => {
      recordMobileBotGroupSlowmodeLimit('room-slow', 'message', Date.now() + 25_000);
    });
    expect(state.active).toBe(true);
    expect(state.remainingSeconds).toBe(25);

    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 30 }));
    });
    expect(state.active).toBe(true);
    expect(state.remainingSeconds).toBe(25);

    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 10 }));
    });
    expect(state.active).toBe(true);
    expect(state.remainingSeconds).toBeLessThanOrEqual(10);

    await act(async () => {
      root!.render(el(Harness, { intervalSeconds: 0 }));
    });
    expect(state.active).toBe(false);
    expect(state.remainingMs).toBe(0);
  });
});

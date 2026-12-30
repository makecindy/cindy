// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import {
  clearDraft,
  getDraft,
  saveDraft,
  setComposerDraftOwner,
  watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import {
  readPersistedRemoteComposerDrafts,
  writePersistedRemoteComposerDraft,
} from '@/lib/composerDraftPersistence';
import {
  composerDocumentToPlainText,
  plainTextToComposerDocument,
} from '@/lib/composerListDocument';
import { useComposerDraftHost } from '@/state/useComposerDraftHost';

const LEGACY_PEER = 'mac-studio';
const LEGACY_VERSION = '0.1.163';
const UPGRADED_VERSION = '0.1.170';
const DIRTY_DRAFTS = 10;

type PresenceListener = (snap: DeviceLinkPresenceSnapshot) => void;

describe('composer draft sync towards a peer that predates draft sync', () => {
  let ownerSeq = 0;
  let presenceListener: PresenceListener | null = null;
  let reopenListener: ((payload: { deviceId: string }) => void) | null = null;
  let statusListener: ((payload: { status: 'stopped' | 'connecting' | 'online' }) => void) | null = null;
  let remoteInvoke: ReturnType<typeof vi.fn>;
  let peerVersion = LEGACY_VERSION;
  let transientFailure = false;

  const ownerPrefix = (ownerId: string) => `owner:${encodeURIComponent(ownerId)}:`;
  const sessionKey = (index: number) => `legacy-session-${index}`;
  const draftText = (index: number) => `draft for legacy peer #${index}`;

  const presence = (overrides: Partial<DeviceLinkPresenceSnapshot> = {}): DeviceLinkPresenceSnapshot => ({
    deviceId: LEGACY_PEER,
    online: true,
    deviceName: 'Mac Studio',
    platform: 'darwin',
    appVersion: LEGACY_VERSION,
    lastSeenAt: 0,
    remoteControlEnabled: true,
    busy: false,
    ...overrides,
  });

  const mutateCalls = () =>
    remoteInvoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_MUTATE_CHANNEL);

  async function settle(): Promise<void> {
    for (let round = 0; round < 200; round += 1) await Promise.resolve();
  }

  async function startWithDirtyDrafts(): Promise<string> {
    ownerSeq += 1;
    const ownerId = `legacy-peer-owner-${ownerSeq}`;
    for (let index = 0; index < DIRTY_DRAFTS; index += 1) {
      writePersistedRemoteComposerDraft(`${ownerPrefix(ownerId)}${sessionKey(index)}`, {
        v: 1,
        deviceId: LEGACY_PEER,
        sessionKey: sessionKey(index),
        text: plainTextToComposerDocument(draftText(index)),
        updatedAt: Date.now() - index,
        revision: 0,
        dirtyText: true,
      });
    }
    setComposerDraftOwner(ownerId);
    renderHook(() => useComposerDraftHost());
    await settle();
    return ownerId;
  }

  async function emitPresence(overrides: Partial<DeviceLinkPresenceSnapshot> = {}): Promise<void> {
    presenceListener?.(presence(overrides));
    await settle();
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-09T09:07:00Z') });
    localStorage.clear();
    presenceListener = null;
    reopenListener = null;
    statusListener = null;
    peerVersion = LEGACY_VERSION;
    transientFailure = false;
    remoteInvoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (peerVersion === LEGACY_VERSION) {
        throw new Error(
          `Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`,
        );
      }
      if (transientFailure) throw new Error('[INVOKE_TIMEOUT] peer did not answer in time');
      if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
        const mutation = args[0] as Extract<ComposerDraftMutation, { sessionKey: string }>;
        const text = mutation.op === 'setText' ? mutation.text : '';
        return {
          applied: true,
          revision: 1,
          draft: {
            sessionKey: mutation.sessionKey,
            text,
            attachments: [],
            revision: 1,
            updatedAt: Date.now(),
          },
        };
      }
      const [requestedKey] = args as [string];
      return { sessionKey: requestedKey, revision: 1, draft: null };
    });
    vi.stubGlobal('electronAPI', {
      composerDraft: {
        get: vi.fn(),
        list: vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} })),
        mutate: vi.fn(async () => ({ applied: true, draft: null, revision: 1 })),
        onChanged: () => () => {},
      },
      deviceLink: {
        invoke: remoteInvoke,
        onRemotePush: () => () => {},
        onPresenceChanged: (listener: PresenceListener) => {
          presenceListener = listener;
          return () => {
            presenceListener = null;
          };
        },
        onPeerLinkReopened: (listener: typeof reopenListener) => {
          reopenListener = listener;
          return () => {
            reopenListener = null;
          };
        },
        onStatusChanged: (listener: typeof statusListener) => {
          statusListener = listener;
          return () => {
            statusListener = null;
          };
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    setComposerDraftOwner(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('probes a legacy peer once across routine presence refreshes and keeps every local draft', async () => {
    const ownerId = await startWithDirtyDrafts();

    await emitPresence();
    for (let refresh = 1; refresh < 10; refresh += 1) {
      await emitPresence({ busy: refresh % 2 === 1, lastSeenAt: refresh });
    }

    expect(mutateCalls()).toHaveLength(1);
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
    for (let index = 0; index < DIRTY_DRAFTS; index += 1) {
      expect(composerDocumentToPlainText(getDraft(sessionKey(index))?.text ?? null)).toBe(
        draftText(index),
      );
    }
    const persisted = readPersistedRemoteComposerDrafts(ownerPrefix(ownerId));
    expect(persisted).toHaveLength(DIRTY_DRAFTS);
    expect(persisted.every(({ snapshot }) => snapshot.dirtyText === true)).toBe(true);
  });

  it('keeps the verdict of an unchanged legacy peer across reconnects from either side', async () => {
    await startWithDirtyDrafts();
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    await emitPresence({ online: false });
    await emitPresence();
    statusListener?.({ status: 'connecting' });
    statusListener?.({ status: 'online' });
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });

  it('bounds legacy peer probes by the verdict TTL while the link reconnects every 70 seconds', async () => {
    await startWithDirtyDrafts();
    await emitPresence();
    const startedAt = Date.now();
    for (let reconnect = 1; reconnect <= 50; reconnect += 1) {
      vi.setSystemTime(startedAt + reconnect * 70_000);
      if (reconnect % 2 === 0) await emitPresence({ online: false });
      reopenListener?.({ deviceId: LEGACY_PEER });
      await settle();
      await emitPresence();
    }

    expect(remoteInvoke).toHaveBeenCalledTimes(4);
    for (let index = 0; index < DIRTY_DRAFTS; index += 1) {
      expect(composerDocumentToPlainText(getDraft(sessionKey(index))?.text ?? null)).toBe(draftText(index));
    }
  });

  it.each(['Encrypted transport required', 'Untrusted transport mode'])(
    'recovers on the next reconnect when a draft-capable peer refused over the link itself: %s',
    async (reason) => {
      peerVersion = UPGRADED_VERSION;
      remoteInvoke.mockRejectedValueOnce(new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] ${reason}`));
      await startWithDirtyDrafts();
      await emitPresence({ appVersion: UPGRADED_VERSION });
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      reopenListener?.({ deviceId: LEGACY_PEER });
      await settle();
      expect(mutateCalls()).toHaveLength(1 + DIRTY_DRAFTS);
    },
  );

  it('settles on one verdict when a refusal straddles a reconnect of the same legacy peer', async () => {
    let refuse!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await startWithDirtyDrafts();
    await emitPresence();
    reopenListener?.({ deviceId: LEGACY_PEER });
    refuse(new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${COMPOSER_DRAFT_MUTATE_CHANNEL}' not allowed remotely`));
    await settle();
    for (let reconnect = 0; reconnect < 5; reconnect += 1) {
      reopenListener?.({ deviceId: LEGACY_PEER });
      await settle();
    }

    expect(remoteInvoke).toHaveBeenCalledTimes(2);
  });

  it.each(['link reopens first', 'own relay was down'])(
    'resumes every dirty draft as soon as the upgraded version is known when %s',
    async (order) => {
      await startWithDirtyDrafts();
      await emitPresence();
      expect(remoteInvoke).toHaveBeenCalledTimes(1);

      peerVersion = UPGRADED_VERSION;
      if (order === 'link reopens first') {
        reopenListener?.({ deviceId: LEGACY_PEER });
        await settle();
      } else {
        statusListener?.({ status: 'connecting' });
        statusListener?.({ status: 'online' });
      }
      await emitPresence({ appVersion: UPGRADED_VERSION });

      const pushedTexts = mutateCalls().slice(1)
        .map(([, , args]) => (args as ComposerDraftMutation[])[0])
        .map((mutation) => (mutation.op === 'setText' ? mutation.text : ''));
      expect(pushedTexts.sort()).toEqual(
        Array.from({ length: DIRTY_DRAFTS }, (_, index) => draftText(index)).sort(),
      );
    },
  );

  it('delivers a clear made after the upgraded peer reopened its link but before its version is known', async () => {
    await startWithDirtyDrafts();
    await emitPresence();
    peerVersion = UPGRADED_VERSION;
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    clearDraft(sessionKey(3));
    await settle();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    await emitPresence({ appVersion: UPGRADED_VERSION });
    const mutations = mutateCalls().slice(1)
      .map(([, , args]) => (args as Array<Extract<ComposerDraftMutation, { sessionKey: string }>>)[0])
      .filter((mutation) => mutation.sessionKey === sessionKey(3));
    expect(mutations.map(({ op }) => op)).toEqual(['clear']);
  });

  it('drops clears kept across a reconnect once the same legacy peer refuses again', async () => {
    const ownerId = await startWithDirtyDrafts();
    await emitPresence();
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    for (let index = 0; index < DIRTY_DRAFTS; index += 1) clearDraft(sessionKey(index));
    await settle();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    for (let period = 0; period < 3; period += 1) {
      vi.setSystemTime(Date.now() + COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS);
      await emitPresence({ busy: period % 2 === 0 });
    }
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(readPersistedRemoteComposerDrafts(ownerPrefix(ownerId))).toHaveLength(0);
  });

  it('keeps other pending clears when one is refused over the link itself', async () => {
    peerVersion = UPGRADED_VERSION;
    transientFailure = true;
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: UPGRADED_VERSION });
    for (let index = 0; index < DIRTY_DRAFTS; index += 1) clearDraft(sessionKey(index));
    await settle();

    transientFailure = false;
    remoteInvoke.mockClear();
    remoteInvoke.mockRejectedValueOnce(
      new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required"),
    );
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    const cleared = mutateCalls().slice(1)
      .map(([, , args]) => (args as Array<Extract<ComposerDraftMutation, { sessionKey: string }>>)[0])
      .filter((mutation) => mutation.op === 'clear')
      .map((mutation) => mutation.sessionKey);
    expect(cleared).toHaveLength(DIRTY_DRAFTS - 1);
  });

  it('refreshes a watched draft after the TTL when a reconnect inside the TTL was suppressed', async () => {
    ownerSeq += 1;
    setComposerDraftOwner(`legacy-peer-owner-${ownerSeq}`);
    renderHook(() => useComposerDraftHost());
    await emitPresence();
    const stopWatching = watchRemoteComposerDraft(LEGACY_PEER, 'watched-session');
    await settle();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    peerVersion = UPGRADED_VERSION;
    reopenListener?.({ deviceId: LEGACY_PEER });
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS);
    await emitPresence({ busy: true });
    await emitPresence({ busy: false });
    expect(remoteInvoke).toHaveBeenCalledTimes(2);
    expect(remoteInvoke).toHaveBeenLastCalledWith(LEGACY_PEER, COMPOSER_DRAFT_GET_CHANNEL, ['watched-session']);
    stopWatching();
  });

  it('re-probes on reconnect while the peer version is still unknown', async () => {
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: undefined });
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    peerVersion = UPGRADED_VERSION;
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    expect(mutateCalls()).toHaveLength(1 + DIRTY_DRAFTS);
  });

  it('does not let a late refusal override a newer accepted draft call', async () => {
    await startWithDirtyDrafts();
    let refuse!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await emitPresence();

    peerVersion = UPGRADED_VERSION;
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('accepted first'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mutateCalls().length).toBeGreaterThan(1);
    refuse(new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${COMPOSER_DRAFT_MUTATE_CHANNEL}' not allowed remotely`));
    await settle();

    remoteInvoke.mockClear();
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('still syncing'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mutateCalls().length).toBeGreaterThan(0);
  });

  it('resumes syncing every dirty draft once the peer reports an upgraded version', async () => {
    await startWithDirtyDrafts();
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    peerVersion = UPGRADED_VERSION;
    await emitPresence({ appVersion: UPGRADED_VERSION });

    const pushedTexts = mutateCalls()
      .map(([, , args]) => (args as ComposerDraftMutation[])[0])
      .filter((mutation) => mutation.op === 'setText')
      .map((mutation) => (mutation.op === 'setText' ? mutation.text : ''));
    expect(new Set(pushedTexts)).toEqual(
      new Set(Array.from({ length: DIRTY_DRAFTS }, (_, index) => draftText(index))),
    );
    expect(
      remoteInvoke.mock.calls.filter(([, channel]) => channel === COMPOSER_DRAFT_GET_CHANNEL),
    ).toHaveLength(DIRTY_DRAFTS);
  });

  it('retries a supported peer backlog on routine presence after a transient failure, at most once per cooldown', async () => {
    peerVersion = UPGRADED_VERSION;
    transientFailure = true;
    await startWithDirtyDrafts();

    await emitPresence({ appVersion: UPGRADED_VERSION });
    const afterReconnect = remoteInvoke.mock.calls.length;
    expect(afterReconnect).toBeGreaterThan(0);

    await emitPresence({ appVersion: UPGRADED_VERSION, busy: true });
    const afterFirstRoutineRetry = remoteInvoke.mock.calls.length;
    expect(afterFirstRoutineRetry).toBeGreaterThan(afterReconnect);

    await emitPresence({ appVersion: UPGRADED_VERSION, busy: false });
    expect(remoteInvoke).toHaveBeenCalledTimes(afterFirstRoutineRetry);

    transientFailure = false;
    vi.setSystemTime(Date.now() + 30_000);
    remoteInvoke.mockClear();
    await emitPresence({ appVersion: UPGRADED_VERSION, busy: true });

    const recoveredTexts = mutateCalls()
      .map(([, , args]) => (args as ComposerDraftMutation[])[0])
      .map((mutation) => (mutation.op === 'setText' ? mutation.text : ''));
    expect(new Set(recoveredTexts)).toEqual(
      new Set(Array.from({ length: DIRTY_DRAFTS }, (_, index) => draftText(index))),
    );

    remoteInvoke.mockClear();
    vi.setSystemTime(Date.now() + 30_000);
    await emitPresence({ appVersion: UPGRADED_VERSION, busy: false });
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('keeps routine presence silent towards a legacy peer even after the retry cooldown', async () => {
    await startWithDirtyDrafts();
    await emitPresence();
    for (let refresh = 1; refresh <= 5; refresh += 1) {
      vi.setSystemTime(Date.now() + 30_000);
      await emitPresence({ busy: refresh % 2 === 1 });
    }
    expect(remoteInvoke).toHaveBeenCalledTimes(1);
  });
});

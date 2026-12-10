// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import { getDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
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
          `[DEVICE_LINK_CHANNEL_NOT_ALLOWED] blocked non-allowlisted channel: ${channel}`,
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

  it('re-probes a legacy peer only once per real reconnect instead of fanning out every draft', async () => {
    await startWithDirtyDrafts();
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    expect(remoteInvoke).toHaveBeenCalledTimes(2);

    await emitPresence({ online: false });
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(3);

    statusListener?.({ status: 'connecting' });
    statusListener?.({ status: 'online' });
    await emitPresence();
    expect(remoteInvoke).toHaveBeenCalledTimes(3);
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

// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  sharedTaskHostPeer,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import type { Session } from '@/lib/ccAgent.types';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import {
  clearDraft,
  flushComposerDraftPersistence,
  getDraft,
  resetComposerDraftSyncForTest,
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
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const SHARED_HOST_PEER = sharedTaskHostPeer('shared-task-guest-draft', 'host-mac');
const SHARED_SESSION = 'shared-task-session';
const SENT_SHARED_SESSION = 'shared-task-session-sent';
const OWN_PEER = 'own-mac-mini';
const OWN_SESSION = 'own-remote-session';

type PresenceListener = (snap: DeviceLinkPresenceSnapshot) => void;

describe('composer drafts in a shared task joined as a guest', () => {
  let ownerSeq = 0;
  let presenceListener: PresenceListener | null = null;
  let reopenListener: ((payload: { deviceId: string }) => void) | null = null;
  let remoteInvoke: ReturnType<typeof vi.fn>;
  let localMutate: ReturnType<typeof vi.fn>;
  let localDrafts: Map<string, ComposerDraftRecord>;
  let localClearedAt: Record<string, number>;
  let localRevision = 0;

  const ownerPrefix = (ownerId: string) => `owner:${encodeURIComponent(ownerId)}:`;
  const callsTo = (deviceId: string) => remoteInvoke.mock.calls.filter(([target]) => target === deviceId);
  const localOps = () => localMutate.mock.calls.map(([mutation]) => mutation as ComposerDraftMutation);

  async function settle(): Promise<void> {
    for (let round = 0; round < 200; round += 1) await Promise.resolve();
  }

  function nextOwner(): string {
    ownerSeq += 1;
    return `shared-task-guest-${ownerSeq}`;
  }

  async function signIn(ownerId: string): Promise<void> {
    setDataOwnerGeneration(ownerId, ownerSeq);
    setComposerDraftOwner(ownerId);
    renderHook(() => useComposerDraftHost());
    await settle();
  }

  async function bringPeersOnline(): Promise<void> {
    for (const deviceId of [SHARED_HOST_PEER, OWN_PEER]) {
      presenceListener?.({
        deviceId,
        online: true,
        deviceName: deviceId,
        platform: 'darwin',
        appVersion: '0.1.178',
        lastSeenAt: 0,
        remoteControlEnabled: true,
        busy: false,
      });
      reopenListener?.({ deviceId });
    }
    await settle();
  }

  function listSessions(): void {
    remoteProjectsStore.setDeviceSessions(SHARED_HOST_PEER, 'Shared with me', [{ id: SHARED_SESSION } as Session]);
    remoteProjectsStore.setDeviceSessions(OWN_PEER, 'Mac mini', [{ id: OWN_SESSION } as Session]);
  }

  async function type(sessionId: string, text: string): Promise<void> {
    saveDraft(sessionId, { text: plainTextToComposerDocument(text), attachments: [] });
    flushComposerDraftPersistence();
    await settle();
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-14T03:30:00Z') });
    localStorage.clear();
    presenceListener = null;
    reopenListener = null;
    localDrafts = new Map();
    localClearedAt = {};
    localRevision = 0;
    remoteInvoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
      if (deviceId === SHARED_HOST_PEER) throw new Error('[PERMISSION_DENIED] SharedTask task access denied');
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) {
        return { sessionKey: (args as [string])[0], revision: 1, draft: null };
      }
      const mutation = args[0] as Extract<ComposerDraftMutation, { sessionKey: string }>;
      return {
        applied: true,
        revision: 1,
        draft: {
          sessionKey: mutation.sessionKey,
          text: mutation.op === 'setText' ? mutation.text : '',
          attachments: [],
          revision: 1,
          updatedAt: Date.now(),
        },
      };
    });
    localMutate = vi.fn(async (mutation: ComposerDraftMutation) => {
      localRevision += 1;
      if (mutation.op === 'clear') {
        localDrafts.delete(mutation.sessionKey);
        localClearedAt[mutation.sessionKey] = Date.now();
        return { applied: true, draft: null, revision: localRevision, clearedAt: Date.now() };
      }
      if (mutation.op === 'importLegacy') {
        const fresh = mutation.entries.filter((entry) =>
          !localDrafts.has(entry.sessionKey) && !((localClearedAt[entry.sessionKey] ?? -1) >= entry.updatedAt));
        for (const entry of fresh) {
          localDrafts.set(entry.sessionKey, {
            sessionKey: entry.sessionKey,
            text: entry.text,
            ...(entry.richDoc ? { richDoc: entry.richDoc, richDocText: entry.text } : {}),
            attachments: [],
            revision: localRevision,
            updatedAt: entry.updatedAt,
          });
        }
        return { applied: fresh.length > 0, draft: null, revision: localRevision };
      }
      return { applied: true, draft: null, revision: localRevision };
    });
    vi.stubGlobal('electronAPI', {
      hostClientMode: false,
      composerDraft: {
        get: vi.fn(),
        list: vi.fn(async () => ({
          drafts: [...localDrafts.values()],
          revision: localRevision,
          clearedBySessionKey: { ...localClearedAt },
        })),
        mutate: localMutate,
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
        onStatusChanged: () => () => {},
      },
    });
  });

  afterEach(() => {
    cleanup();
    remoteProjectsStore.removeDevice(SHARED_HOST_PEER);
    remoteProjectsStore.removeDevice(OWN_PEER);
    setComposerDraftOwner(null);
    resetComposerDraftSyncForTest();
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('keeps typing, watching and sending on this computer without asking the host for its drafts', async () => {
    const ownerId = nextOwner();
    await signIn(ownerId);
    listSessions();
    const stopWatchingShared = watchRemoteComposerDraft(SHARED_HOST_PEER, SHARED_SESSION);
    const stopWatchingOwn = watchRemoteComposerDraft(OWN_PEER, OWN_SESSION);

    await type(SHARED_SESSION, 'reply for the host');
    await type(OWN_SESSION, 'note for my own mac');
    await bringPeersOnline();
    clearDraft(SHARED_SESSION, { reason: 'sent' });
    await settle();
    stopWatchingShared();
    stopWatchingOwn();

    expect(callsTo(SHARED_HOST_PEER)).toEqual([]);
    expect(localOps()).toEqual(expect.arrayContaining([
      expect.objectContaining({ op: 'setText', sessionKey: SHARED_SESSION, text: 'reply for the host' }),
      expect.objectContaining({ op: 'clear', sessionKey: SHARED_SESSION, reason: 'sent' }),
    ]));
    expect(readPersistedRemoteComposerDrafts(ownerPrefix(ownerId)).map(({ snapshot }) => snapshot.deviceId))
      .not.toContain(SHARED_HOST_PEER);
    expect(callsTo(OWN_PEER)).toEqual(expect.arrayContaining([
      [OWN_PEER, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op: 'setText', text: 'note for my own mac' })]],
    ]));
  });

  it('moves drafts an earlier version left queued for a shared task host onto this computer instead of replaying them', async () => {
    const ownerId = nextOwner();
    const prefix = ownerPrefix(ownerId);
    const snapshot = (sessionKey: string, deviceId: string, text: string | null) => ({
      v: 1 as const,
      deviceId,
      sessionKey,
      text: text === null ? null : plainTextToComposerDocument(text),
      updatedAt: Date.now() - 1_000,
      revision: 0,
    });
    writePersistedRemoteComposerDraft(`${prefix}${SHARED_SESSION}`, {
      ...snapshot(SHARED_SESSION, SHARED_HOST_PEER, 'unsent words for the host'),
      dirtyText: true,
    });
    writePersistedRemoteComposerDraft(`${prefix}${SENT_SHARED_SESSION}`, {
      ...snapshot(SENT_SHARED_SESSION, SHARED_HOST_PEER, null),
      pendingClear: { reason: 'sent', clearedAt: Date.now() - 500 },
    });
    writePersistedRemoteComposerDraft(`${prefix}${OWN_SESSION}`, {
      ...snapshot(OWN_SESSION, OWN_PEER, 'queued for my own mac'),
      dirtyText: true,
    });

    await signIn(ownerId);
    listSessions();
    await bringPeersOnline();

    expect(callsTo(SHARED_HOST_PEER)).toEqual([]);
    expect(localOps().filter(({ op }) => op === 'importLegacy')).toEqual([
      expect.objectContaining({
        entries: [expect.objectContaining({ sessionKey: SHARED_SESSION, text: 'unsent words for the host' })],
      }),
    ]);
    expect(composerDocumentToPlainText(getDraft(SHARED_SESSION)?.text ?? null)).toBe('unsent words for the host');
    expect(getDraft(SENT_SHARED_SESSION)).toBeUndefined();
    expect(readPersistedRemoteComposerDrafts(prefix).map(({ snapshot: saved }) => saved.deviceId)).toEqual([OWN_PEER]);
    expect(callsTo(OWN_PEER)).toEqual(expect.arrayContaining([
      [OWN_PEER, COMPOSER_DRAFT_MUTATE_CHANNEL, [expect.objectContaining({ op: 'setText', text: 'queued for my own mac' })]],
    ]));
  });

  it('shows an earlier queued shared task draft this computer cannot take yet, and does not bring it back once sent', async () => {
    const ownerId = nextOwner();
    const prefix = ownerPrefix(ownerId);
    writePersistedRemoteComposerDraft(`${prefix}${SHARED_SESSION}`, {
      v: 1,
      deviceId: SHARED_HOST_PEER,
      sessionKey: SHARED_SESSION,
      text: plainTextToComposerDocument('still unsent'),
      updatedAt: Date.now() - 1_000,
      revision: 0,
      dirtyText: true,
    });
    localMutate.mockRejectedValueOnce(new Error('[IPC_ERROR] draft store unavailable'));

    await signIn(ownerId);
    listSessions();
    await bringPeersOnline();

    expect(callsTo(SHARED_HOST_PEER)).toEqual([]);
    expect(composerDocumentToPlainText(getDraft(SHARED_SESSION)?.text ?? null)).toBe('still unsent');
    expect(readPersistedRemoteComposerDrafts(prefix)).toEqual([
      expect.objectContaining({ localKey: SHARED_SESSION, snapshot: expect.objectContaining({ dirtyText: true }) }),
    ]);

    clearDraft(SHARED_SESSION, { reason: 'sent' });
    await settle();
    cleanup();
    setComposerDraftOwner(null);
    resetComposerDraftSyncForTest();
    vi.advanceTimersByTime(5_000);
    await signIn(ownerId);
    listSessions();
    await bringPeersOnline();

    expect(callsTo(SHARED_HOST_PEER)).toEqual([]);
    expect(composerDocumentToPlainText(getDraft(SHARED_SESSION)?.text ?? null)).toBe('');
    expect(readPersistedRemoteComposerDrafts(prefix)).toEqual([]);
  });
});

// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  type ComposerDraftAttachment,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import {
  clearDraft,
  getDraft,
  saveDraft,
  setComposerDraftOwner,
  waitForComposerDraftHydration,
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
import { remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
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

    expect(remoteInvoke).toHaveBeenCalledTimes(1);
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

  it('retries once the version of a peer that refused while unversioned becomes known', async () => {
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: undefined });
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    peerVersion = UPGRADED_VERSION;
    await emitPresence({ appVersion: UPGRADED_VERSION });
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    await emitPresence({ online: false, appVersion: UPGRADED_VERSION });
    await emitPresence({ appVersion: UPGRADED_VERSION });

    const pushedTexts = mutateCalls().slice(1)
      .map(([, , args]) => (args as ComposerDraftMutation[])[0])
      .map((mutation) => (mutation.op === 'setText' ? mutation.text : ''));
    expect(pushedTexts.sort()).toEqual(
      Array.from({ length: DIRTY_DRAFTS }, (_, index) => draftText(index)).sort(),
    );
  });

  it('delivers a clear made after the first presence names the version of a peer that refused before it', async () => {
    await startWithDirtyDrafts();
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    expect(remoteInvoke).toHaveBeenCalledTimes(1);

    peerVersion = UPGRADED_VERSION;
    presenceListener?.(presence({ appVersion: UPGRADED_VERSION }));
    clearDraft(sessionKey(3));
    await settle();
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();

    const mutations = mutateCalls().slice(1)
      .map(([, , args]) => (args as Array<Extract<ComposerDraftMutation, { sessionKey: string }>>)[0]);
    expect(mutations.filter((mutation) => mutation.sessionKey === sessionKey(3)).map(({ op }) => op)).toEqual(['clear']);
    expect(mutations.filter(({ op }) => op === 'setText')).toHaveLength(DIRTY_DRAFTS - 1);
  });

  it.each([
    { outcome: 'refused', refused: true, clears: 2 },
    { outcome: 'accepted', refused: false, clears: 1 },
  ])('settles a clear that is in flight when the peer version becomes known and is then $outcome', async ({ refused, clears }) => {
    ownerSeq += 1;
    const ownerId = `legacy-peer-owner-${ownerSeq}`;
    peerVersion = UPGRADED_VERSION;
    writePersistedRemoteComposerDraft(`${ownerPrefix(ownerId)}${sessionKey(0)}`, {
      v: 1,
      deviceId: LEGACY_PEER,
      sessionKey: sessionKey(0),
      text: plainTextToComposerDocument(draftText(0)),
      updatedAt: Date.now(),
      revision: 0,
      dirtyText: true,
    });
    transientFailure = true;
    setComposerDraftOwner(ownerId);
    renderHook(() => useComposerDraftHost());
    await emitPresence({ appVersion: undefined });
    transientFailure = false;
    remoteInvoke.mockClear();

    let answer!: () => void;
    remoteInvoke.mockImplementationOnce((_deviceId: string, channel: string) => new Promise((resolve, reject) => {
      answer = () => refused
        ? reject(new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${channel}' not allowed remotely`))
        : resolve({ applied: true, revision: 1, draft: null });
    }));
    clearDraft(sessionKey(0));
    await settle();
    await emitPresence({ appVersion: UPGRADED_VERSION });
    answer();
    await settle();
    vi.setSystemTime(Date.now() + 30_000);
    await emitPresence({ appVersion: UPGRADED_VERSION, busy: true });
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();

    const ops = mutateCalls().map(([, , args]) => (args as ComposerDraftMutation[])[0].op);
    expect(ops).toEqual(Array.from({ length: clears }, () => 'clear'));
    expect(readPersistedRemoteComposerDrafts(ownerPrefix(ownerId))).toHaveLength(0);
  });

  it.each([
    { order: 'after the refusal', refusedFirst: true },
    { order: 'while the first request is in flight', refusedFirst: false },
  ])('probes an unchanged legacy peer at most once more when its version becomes known $order', async ({ refusedFirst }) => {
    let refuse!: (error: Error) => void;
    if (!refusedFirst) remoteInvoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: undefined });
    await emitPresence();
    if (!refusedFirst) {
      refuse(new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${COMPOSER_DRAFT_MUTATE_CHANNEL}' not allowed remotely`));
      await settle();
    }
    const startedAt = Date.now();
    for (let reconnect = 1; reconnect <= 5; reconnect += 1) {
      vi.setSystemTime(startedAt + reconnect * 70_000);
      reopenListener?.({ deviceId: LEGACY_PEER });
      await settle();
      await emitPresence({ appVersion: reconnect % 2 === 0 ? undefined : LEGACY_VERSION });
    }
    expect(remoteInvoke).toHaveBeenCalledTimes(2);

    for (let reconnect = 6; reconnect <= 50; reconnect += 1) {
      vi.setSystemTime(startedAt + reconnect * 70_000);
      if (reconnect % 2 === 0) await emitPresence({ online: false });
      reopenListener?.({ deviceId: LEGACY_PEER });
      await settle();
      await emitPresence();
    }
    expect(remoteInvoke).toHaveBeenCalledTimes(5);
  });

  it.each([
    { peer: 'upgraded', upgraded: true },
    { peer: 'unchanged', upgraded: false },
  ])('sends annotations again to an $peer peer whose version was unknown when it ignored them', async ({ upgraded }) => {
    const adds: Array<Extract<ComposerDraftMutation, { op: 'addAttachment' }>> = [];
    let keepsAnnotations = false;
    let record: ComposerDraftRecord | null = null;
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: args[0], draft: record, revision: record?.revision ?? 0 };
      }
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op !== 'addAttachment') return { applied: true, revision: record?.revision ?? 0, draft: record };
      adds.push(mutation);
      const { annotationStrokes, id, name, mimeType, size, ext, category } = mutation.attachment;
      const attachment: ComposerDraftAttachment = {
        id, name, mimeType, size, ext, category,
        mediaUrl: `cindy-media://blobs/${(id === 'first' ? 'a' : 'b').repeat(64)}.png`,
        addedAt: 1000,
        ...(keepsAnnotations && annotationStrokes ? { annotationStrokes } : {}),
      };
      record = {
        sessionKey: mutation.sessionKey,
        text: '',
        attachments: [...(record?.attachments ?? []).filter((item) => item.id !== id), attachment],
        revision: adds.length,
        updatedAt: 1000,
      };
      return { applied: true, revision: adds.length, attachment, draft: record };
    });
    ownerSeq += 1;
    setComposerDraftOwner(`legacy-peer-owner-${ownerSeq}`);
    renderHook(() => useComposerDraftHost());
    await waitForComposerDraftHydration();
    const remoteKey = remoteNewMakerDraftKey(LEGACY_PEER);
    const strokes = [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] }];
    const image = (id: string, digit: string) => ({
      id, name: `${id}.png`, path: `clipboard://${id}.png`, ext: '.png', size: 1024,
      category: 'image' as const, mimeType: 'image/png', url: `cindy-media://blobs/${digit.repeat(64)}.png`,
      annotationStrokes: strokes,
    });
    saveDraft(remoteKey, { text: null, attachments: [image('first', '1')] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(adds).toHaveLength(1);

    keepsAnnotations = upgraded;
    const appVersion = upgraded ? '0.1.250' : '0.1.200';
    for (let reconnect = 0; reconnect < 3; reconnect += 1) {
      await emitPresence({ appVersion });
      reopenListener?.({ deviceId: LEGACY_PEER });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(adds).toHaveLength(2);

    if (!upgraded) return;
    saveDraft(remoteKey, { text: null, attachments: [...(getDraft(remoteKey)?.attachments ?? []), image('second', '2')] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(adds.at(-1)?.attachment).toMatchObject({ id: 'second', annotationStrokes: strokes });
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

  it('clears a concurrent capability refusal when an accepted draft call settles after a reconnect', async () => {
    peerVersion = UPGRADED_VERSION;
    let accept!: (value: unknown) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((resolve) => { accept = resolve; }));
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: UPGRADED_VERSION });

    remoteInvoke.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${COMPOSER_DRAFT_MUTATE_CHANNEL}' not allowed remotely`),
    );
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('triggers concurrent refusal'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    accept({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: sessionKey(0),
        text: draftText(0),
        attachments: [],
        revision: 1,
        updatedAt: Date.now(),
      },
    });
    await settle();

    remoteInvoke.mockClear();
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('syncs after late accept'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mutateCalls().length).toBeGreaterThan(0);
  });

  it('does not let a late accepted call from an older link clear a link-scoped refusal on the new link', async () => {
    peerVersion = UPGRADED_VERSION;
    let acceptOldLink!: (value: unknown) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((resolve) => { acceptOldLink = resolve; }));
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: UPGRADED_VERSION });

    remoteInvoke.mockRejectedValueOnce(
      new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required"),
    );
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();

    acceptOldLink({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: sessionKey(0),
        text: draftText(0),
        attachments: [],
        revision: 1,
        updatedAt: Date.now(),
      },
    });
    await settle();

    remoteInvoke.mockClear();
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('blocked on untrusted link'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(remoteInvoke).not.toHaveBeenCalled();

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    expect(mutateCalls().length).toBeGreaterThan(0);
  });

  it('keeps a new link link-scoped refusal when an older link accepted call settles before it', async () => {
    ownerSeq += 1;
    const ownerId = `legacy-peer-owner-${ownerSeq}`;
    peerVersion = UPGRADED_VERSION;
    writePersistedRemoteComposerDraft(`${ownerPrefix(ownerId)}${sessionKey(0)}`, {
      v: 1,
      deviceId: LEGACY_PEER,
      sessionKey: sessionKey(0),
      text: plainTextToComposerDocument(draftText(0)),
      updatedAt: Date.now(),
      revision: 0,
      dirtyText: true,
    });
    let acceptOldLink!: (value: unknown) => void;
    let refuseNewLink!: (error: Error) => void;
    remoteInvoke
      .mockImplementationOnce(() => new Promise((resolve) => { acceptOldLink = resolve; }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { refuseNewLink = reject; }));
    setComposerDraftOwner(ownerId);
    renderHook(() => useComposerDraftHost());
    await settle();
    await emitPresence({ appVersion: UPGRADED_VERSION });

    reopenListener?.({ deviceId: LEGACY_PEER });
    transientFailure = true;
    saveDraft(remoteNewMakerDraftKey(LEGACY_PEER), {
      text: plainTextToComposerDocument('probing new link'),
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(1_000);

    acceptOldLink({
      applied: true,
      revision: 1,
      draft: {
        sessionKey: sessionKey(0),
        text: draftText(0),
        attachments: [],
        revision: 1,
        updatedAt: Date.now(),
      },
    });
    await settle();
    transientFailure = false;

    refuseNewLink(
      new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required"),
    );
    await settle();

    remoteInvoke.mockClear();
    saveDraft(remoteNewMakerDraftKey(LEGACY_PEER), {
      text: plainTextToComposerDocument('still blocked on untrusted new link'),
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(remoteInvoke).not.toHaveBeenCalled();

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    expect(mutateCalls().length).toBeGreaterThan(0);
  });

  it('does not let a stale same-link link-scoped refusal override a newer accepted call on the same link', async () => {
    peerVersion = UPGRADED_VERSION;
    let refuseSameLink!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuseSameLink = reject; }));
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: UPGRADED_VERSION });

    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('accepted on current link'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mutateCalls().length).toBeGreaterThan(1);

    refuseSameLink(
      new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required"),
    );
    await settle();

    remoteInvoke.mockClear();
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('still allowed on current link'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mutateCalls().length).toBeGreaterThan(0);
  });

  it('records an annotation verdict when an annotated upload finishes after a reconnect', async () => {
    const adds: Array<Extract<ComposerDraftMutation, { op: 'addAttachment' }>> = [];
    let record: ComposerDraftRecord | null = null;
    let finishFirstAdd!: () => void;
    remoteInvoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return { sessionKey: args[0], draft: record, revision: record?.revision ?? 0 };
      }
      const mutation = args[0] as ComposerDraftMutation;
      if (mutation.op !== 'addAttachment') return { applied: true, revision: record?.revision ?? 0, draft: record };
      adds.push(mutation);
      const { id, name, mimeType, size, ext, category } = mutation.attachment;
      const attachment: ComposerDraftAttachment = {
        id,
        name,
        mimeType,
        size,
        ext,
        category,
        mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`,
        addedAt: 1000,
      };
      if (adds.length === 1) {
        await new Promise<void>((resolve) => { finishFirstAdd = resolve; });
      }
      record = {
        sessionKey: mutation.sessionKey,
        text: '',
        attachments: [...(record?.attachments ?? []).filter((item) => item.id !== id), attachment],
        revision: adds.length,
        updatedAt: 1000,
      };
      return { applied: true, revision: adds.length, attachment, draft: record };
    });
    ownerSeq += 1;
    setComposerDraftOwner(`legacy-peer-owner-${ownerSeq}`);
    renderHook(() => useComposerDraftHost());
    await waitForComposerDraftHydration();
    await emitPresence({ appVersion: '0.1.200' });

    const remoteKey = remoteNewMakerDraftKey(LEGACY_PEER);
    const strokes = [{ points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] }];
    saveDraft(remoteKey, {
      text: null,
      attachments: [{
        id: 'first',
        name: 'first.png',
        path: 'clipboard://first.png',
        ext: '.png',
        size: 1024,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-media://blobs/${'1'.repeat(64)}.png`,
        annotationStrokes: strokes,
      }],
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(adds).toHaveLength(1);

    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    finishFirstAdd();
    await vi.advanceTimersByTimeAsync(1_000);

    for (let reconnect = 0; reconnect < 5; reconnect += 1) {
      reopenListener?.({ deviceId: LEGACY_PEER });
      await vi.advanceTimersByTimeAsync(1_000);
    }

    expect(adds).toHaveLength(1);
    expect(getDraft(remoteKey)?.attachments[0]?.annotationStrokes).toEqual(strokes);
  });

  it('records a late capability refusal that arrives after a reconnect of the same legacy peer', async () => {
    ownerSeq += 1;
    const ownerId = `legacy-peer-owner-${ownerSeq}`;
    writePersistedRemoteComposerDraft(`${ownerPrefix(ownerId)}${sessionKey(0)}`, {
      v: 1,
      deviceId: LEGACY_PEER,
      sessionKey: sessionKey(0),
      text: plainTextToComposerDocument(draftText(0)),
      updatedAt: Date.now(),
      revision: 0,
      dirtyText: true,
    });
    let refuseOldLink!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuseOldLink = reject; }));
    setComposerDraftOwner(ownerId);
    renderHook(() => useComposerDraftHost());
    await settle();
    await emitPresence();

    remoteInvoke.mockRejectedValueOnce(new Error('[INVOKE_TIMEOUT] peer did not answer in time'));
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();

    refuseOldLink(
      new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel '${COMPOSER_DRAFT_MUTATE_CHANNEL}' not allowed remotely`),
    );
    await settle();

    remoteInvoke.mockClear();
    for (let reconnect = 0; reconnect < 3; reconnect += 1) {
      reopenListener?.({ deviceId: LEGACY_PEER });
      await settle();
    }
    expect(remoteInvoke).not.toHaveBeenCalled();
  });

  it('does not let a late link-scoped refusal from an older link block the new link', async () => {
    peerVersion = UPGRADED_VERSION;
    let refuseOldLink!: (error: Error) => void;
    remoteInvoke.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuseOldLink = reject; }));
    await startWithDirtyDrafts();
    await emitPresence({ appVersion: UPGRADED_VERSION });

    transientFailure = true;
    reopenListener?.({ deviceId: LEGACY_PEER });
    await settle();
    transientFailure = false;

    refuseOldLink(
      new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] Encrypted transport required"),
    );
    await settle();

    remoteInvoke.mockClear();
    saveDraft(sessionKey(1), { text: plainTextToComposerDocument('allowed on new link'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mutateCalls().length).toBeGreaterThan(0);
  });

  type DraftCallResult = 'accepted' | 'unsupported' | 'link-refused';
  type DraftCall = { link: number; result: DraftCallResult };
  type SyncState = 'open' | 'unsupported' | 'link-blocked';

  const remoteRefusal = (reason: string) =>
    new Error(`Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_CHANNEL_NOT_ALLOWED] ${reason}`);

  async function startWithHeldDraftCalls() {
    const held = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
    const holding = new Set<string>();
    remoteInvoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      const mutation = args[0] as Extract<ComposerDraftMutation, { sessionKey: string }>;
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL || !holding.delete(mutation.sessionKey)) {
        return Promise.reject(new Error('[INVOKE_TIMEOUT] peer did not answer in time'));
      }
      return new Promise((resolve, reject) => { held.set(mutation.sessionKey, { resolve, reject }); });
    });
    const ownerId = await startWithDirtyDrafts();
    await emitPresence({ appVersion: UPGRADED_VERSION });
    return {
      ownerId,
      async send(index: number): Promise<void> {
        holding.add(sessionKey(index));
        saveDraft(sessionKey(index), { text: plainTextToComposerDocument(`edited #${index}`), attachments: [] });
        await vi.advanceTimersByTimeAsync(1_000);
        expect(held.has(sessionKey(index))).toBe(true);
      },
      async settleCall(index: number, result: DraftCallResult): Promise<void> {
        const call = held.get(sessionKey(index))!;
        if (result === 'accepted') {
          call.resolve({
            applied: true,
            revision: 1,
            draft: { sessionKey: sessionKey(index), text: `edited #${index}`, attachments: [], revision: 1, updatedAt: Date.now() },
          });
        } else {
          call.reject(remoteRefusal(result === 'unsupported'
            ? `channel '${COMPOSER_DRAFT_MUTATE_CHANNEL}' not allowed remotely`
            : 'Encrypted transport required'));
        }
        await settle();
      },
      async reconnect(): Promise<void> {
        reopenListener?.({ deviceId: LEGACY_PEER });
        await settle();
      },
    };
  }

  async function observeSyncState(reconnect: () => Promise<void>): Promise<SyncState> {
    remoteInvoke.mockClear();
    saveDraft(sessionKey(9), { text: plainTextToComposerDocument('probe'), attachments: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    if (remoteInvoke.mock.calls.length > 0) return 'open';
    await reconnect();
    return remoteInvoke.mock.calls.length > 0 ? 'link-blocked' : 'unsupported';
  }

  const matrixRow = (first: string, second: string, expected: SyncState): [DraftCall, DraftCall, SyncState] => {
    const parse = (call: string): DraftCall => {
      const [link, result] = call.split(' ');
      return { link: link === 'old' ? 0 : 1, result: result as DraftCallResult };
    };
    return [parse(first), parse(second), expected];
  };

  it.each([
    matrixRow('old accepted', 'old accepted', 'open'),
    matrixRow('old accepted', 'old unsupported', 'open'),
    matrixRow('old accepted', 'old link-refused', 'open'),
    matrixRow('old unsupported', 'old accepted', 'open'),
    matrixRow('old unsupported', 'old unsupported', 'unsupported'),
    matrixRow('old unsupported', 'old link-refused', 'unsupported'),
    matrixRow('old link-refused', 'old accepted', 'open'),
    matrixRow('old link-refused', 'old unsupported', 'unsupported'),
    matrixRow('old link-refused', 'old link-refused', 'open'),
    matrixRow('old accepted', 'new accepted', 'open'),
    matrixRow('old accepted', 'new unsupported', 'unsupported'),
    matrixRow('old accepted', 'new link-refused', 'link-blocked'),
    matrixRow('old unsupported', 'new accepted', 'open'),
    matrixRow('old unsupported', 'new unsupported', 'unsupported'),
    matrixRow('old unsupported', 'new link-refused', 'link-blocked'),
    matrixRow('old link-refused', 'new accepted', 'open'),
    matrixRow('old link-refused', 'new unsupported', 'unsupported'),
    matrixRow('old link-refused', 'new link-refused', 'link-blocked'),
    matrixRow('new accepted', 'old accepted', 'open'),
    matrixRow('new accepted', 'old unsupported', 'open'),
    matrixRow('new accepted', 'old link-refused', 'open'),
    matrixRow('new unsupported', 'old accepted', 'unsupported'),
    matrixRow('new unsupported', 'old unsupported', 'unsupported'),
    matrixRow('new unsupported', 'old link-refused', 'unsupported'),
    matrixRow('new link-refused', 'old accepted', 'link-blocked'),
    matrixRow('new link-refused', 'old unsupported', 'link-blocked'),
    matrixRow('new link-refused', 'old link-refused', 'link-blocked'),
    matrixRow('new accepted', 'new accepted', 'open'),
    matrixRow('new accepted', 'new unsupported', 'open'),
    matrixRow('new accepted', 'new link-refused', 'open'),
    matrixRow('new unsupported', 'new accepted', 'open'),
    matrixRow('new unsupported', 'new unsupported', 'unsupported'),
    matrixRow('new unsupported', 'new link-refused', 'unsupported'),
    matrixRow('new link-refused', 'new accepted', 'open'),
    matrixRow('new link-refused', 'new unsupported', 'unsupported'),
    matrixRow('new link-refused', 'new link-refused', 'link-blocked'),
  ])('settles overlapping draft calls across a reconnect: %j then %j leaves sync %s', async (first, second, expected) => {
    const peer = await startWithHeldDraftCalls();
    const calls = [first, second];
    for (const link of [0, 1]) {
      if (link === 1) await peer.reconnect();
      for (const [index, call] of calls.entries()) if (call.link === link) await peer.send(index);
    }
    for (const [index, call] of calls.entries()) await peer.settleCall(index, call.result);

    expect(await observeSyncState(peer.reconnect)).toBe(expected);
    for (const index of [0, 1]) {
      expect(composerDocumentToPlainText(getDraft(sessionKey(index))?.text ?? null)).toBe(`edited #${index}`);
    }
  });

  it.each([
    ['accepted', 'unsupported', 'unsupported'],
    ['unsupported', 'accepted', 'open'],
  ] as const)(
    'trusts the more recent of two dead links in either order: %s on the older, %s on the newer leaves sync %s',
    async (olderResult, newerResult, expected) => {
      for (const order of [[0, 1], [1, 0]]) {
        const peer = await startWithHeldDraftCalls();
        const results = [olderResult, newerResult];
        await peer.send(0);
        await peer.reconnect();
        await peer.send(1);
        await peer.reconnect();
        for (const index of order) await peer.settleCall(index, results[index]);
        expect(await observeSyncState(peer.reconnect)).toBe(expected);
        cleanup();
      }
    },
  );

  it('still records a refusal of a call sent after an accepted one on the same link', async () => {
    const peer = await startWithHeldDraftCalls();
    await peer.send(0);
    await peer.settleCall(0, 'accepted');
    await peer.send(1);
    await peer.settleCall(1, 'unsupported');
    expect(await observeSyncState(peer.reconnect)).toBe('unsupported');
  });

  it.each(['unsupported', 'link-refused'] as const)(
    'keeps a clear made on the new link when an older link settles late as %s',
    async (result) => {
      const peer = await startWithHeldDraftCalls();
      await peer.send(0);
      await peer.reconnect();
      clearDraft(sessionKey(3));
      await settle();
      await peer.settleCall(0, result);

      remoteInvoke.mockClear();
      await emitPresence({ appVersion: '0.1.171' });
      const ops = mutateCalls()
        .map(([, , args]) => (args as Array<Extract<ComposerDraftMutation, { sessionKey: string }>>)[0])
        .filter((mutation) => mutation.sessionKey === sessionKey(3))
        .map(({ op }) => op);
      expect(ops).toEqual(['clear']);
    },
  );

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

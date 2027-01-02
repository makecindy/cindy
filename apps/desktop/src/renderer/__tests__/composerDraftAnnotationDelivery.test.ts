// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS,
  type ComposerDraftAttachment,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import {
  clearDraft,
  getDraft,
  markRemoteDraftDeviceReconnected,
  observeRemoteDraftDevicePresence,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  waitForComposerDraftHydration,
  watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile, ImageAnnotationStroke } from '@/lib/fileTypes';
import { remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';

const PEER = 'mac-studio';
const OLD_VERSION = '0.1.200';
const NEW_VERSION = '0.1.201';
const DRAFT_KEY = remoteNewMakerDraftKey(PEER);
const OFFLINE = '[NOT_CONNECTED] offline';
const TIMED_OUT = '[DEVICE_LINK_TIMEOUT] no reply';

type AddMutation = Extract<ComposerDraftMutation, { op: 'addAttachment' }>;
type ClearMutation = Extract<ComposerDraftMutation, { op: 'clear' }>;

const stroke = (offset: number): ImageAnnotationStroke[] => [
  { points: [{ x: offset, y: offset }, { x: offset + 0.1, y: offset + 0.1 }] },
];
const FIRST = stroke(0.1);
const SECOND = stroke(0.4);
const THIRD = stroke(0.7);

const image = (id: string, annotationStrokes?: ImageAnnotationStroke[]): AttachedFile => ({
  id,
  name: `${id}.png`,
  path: `clipboard://${id}.png`,
  ext: '.png',
  size: 1024,
  category: 'image',
  mimeType: 'image/png',
  url: `cindy-media://blobs/${(id === 'a' ? '1' : '2').repeat(64)}.png`,
  ...(annotationStrokes ? { annotationStrokes } : {}),
});

describe.each([
  ['only replies', false],
  ['broadcasts before replying', true],
])('delivery of image annotations to another computer that %s', (_peer, broadcasts) => {
  let ownerSeq = 0;
  let remotePush: ((push: { deviceId: string; channel: string; payload: unknown }) => void) | null = null;
  let storesAnnotations = false;
  let failAdds: string | null = null;
  let heldFailure: Promise<void> | null = null;
  let losesBroadcasts = false;
  let heldStore: Promise<void> | null = null;
  let revision = 0;
  let stored: ComposerDraftAttachment[] = [];
  let adds: AddMutation[] = [];
  let clears: ClearMutation[] = [];
  let heldIds = new Set<string>();
  let heldReplies = new Map<string, () => void>();

  const settle = () => vi.advanceTimersByTimeAsync(1_000);
  const record = (): ComposerDraftRecord | null => stored.length === 0 ? null : {
    sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
    text: '',
    attachments: structuredClone(stored),
    revision,
    updatedAt: 1000 + revision,
  };
  const uploads = (id: string) => adds.filter((add) => add.attachment.id === id).map((add) => add.attachment.annotationStrokes);
  const storedStrokes = (id: string) => stored.find((item) => item.id === id)?.annotationStrokes;
  const localFile = (id: string) => getDraft(DRAFT_KEY)!.attachments.find((item) => item.id === id)!;
  const localStrokes = (id: string) => localFile(id).annotationStrokes;

  async function save(...attachments: AttachedFile[]): Promise<void> {
    saveDraft(DRAFT_KEY, { text: null, attachments });
    await settle();
  }

  async function annotate(id: string, annotationStrokes?: ImageAnnotationStroke[]): Promise<void> {
    await save(...getDraft(DRAFT_KEY)!.attachments.map((item) => item.id === id ? { ...item, annotationStrokes } : item));
  }

  async function reportVersion(appVersion: string): Promise<void> {
    observeRemoteDraftDevicePresence({ deviceId: PEER, online: true, appVersion });
    await settle();
  }

  async function reconnect(): Promise<void> {
    void markRemoteDraftDeviceReconnected(PEER);
    await settle();
  }

  async function reply(id: string): Promise<void> {
    heldReplies.get(id)!();
    heldReplies.delete(id);
    await settle();
  }

  async function pushFromPeer(): Promise<void> {
    revision += 1;
    broadcast();
    await settle();
  }

  function broadcast(): void {
    remotePush!({
      deviceId: PEER,
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, op: 'setText', revision, updatedAt: 1000 + revision, draft: record() },
    });
  }

  function storeOnPeer(annotationStrokes: ImageAnnotationStroke[] | undefined, addedAt = Date.now() + 1): void {
    const { annotationStrokes: _replaced, ...rest } = stored[0]!;
    stored[0] = { ...rest, ...(annotationStrokes ? { annotationStrokes } : {}), addedAt };
  }

  async function drawOnPeer(annotationStrokes: ImageAnnotationStroke[], addedAt?: number): Promise<void> {
    storesAnnotations = true;
    storeOnPeer(annotationStrokes, addedAt);
    await pushFromPeer();
  }

  function holdNextStore(): () => void {
    let release!: () => void;
    heldStore = new Promise<void>((resolve) => { release = resolve; });
    return release;
  }

  async function landTimedOutUpload(index: number): Promise<void> {
    const { attachment, updatedAt } = adds[index]!;
    storeOnPeer(attachment.annotationStrokes as ImageAnnotationStroke[] | undefined, updatedAt);
    await pushFromPeer();
  }

  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-12-31T09:00:00Z') });
    localStorage.clear();
    storesAnnotations = false;
    failAdds = null;
    heldFailure = null;
    losesBroadcasts = false;
    heldStore = null;
    revision = 0;
    stored = [];
    adds = [];
    clears = [];
    heldIds = new Set();
    heldReplies = new Map();
    vi.stubGlobal('electronAPI', {
      composerDraft: {
        get: vi.fn(),
        list: vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} })),
        mutate: vi.fn(async () => ({ applied: true, draft: null, revision: 1 })),
        onChanged: () => () => {},
      },
      deviceLink: {
        onRemotePush: (listener: typeof remotePush) => {
          remotePush = listener;
          return () => { remotePush = null; };
        },
        invoke: vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) return { sessionKey: args[0], draft: record(), revision };
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'clear') clears.push(structuredClone(mutation));
          if (mutation.op !== 'addAttachment') return { applied: true, draft: record(), revision };
          adds.push(structuredClone(mutation));
          if (failAdds) {
            const message = failAdds;
            await heldFailure;
            throw new Error(message);
          }
          await heldStore;
          const { id, name, mimeType, size, ext, category, annotationStrokes } = mutation.attachment;
          const attachment: ComposerDraftAttachment = {
            id, name, mimeType, size, ext, category,
            mediaUrl: `cindy-media://blobs/${(id === 'a' ? 'c' : 'd').repeat(64)}.png`,
            ...(storesAnnotations && annotationStrokes ? { annotationStrokes } : {}),
            addedAt: mutation.updatedAt!,
          };
          const index = stored.findIndex((item) => item.id === id);
          if (index < 0) stored.push(attachment);
          else stored[index] = attachment;
          revision += 1;
          const response = { applied: true, revision, attachment, draft: record() };
          if (broadcasts && !losesBroadcasts) broadcast();
          if (heldIds.delete(id)) await new Promise<void>((resolve) => { heldReplies.set(id, resolve); });
          return response;
        }),
      },
    });
    resetComposerDraftSyncForTest();
    ownerSeq += 1;
    setComposerDraftOwner(`annotation-delivery-owner-${ownerSeq}`);
    await waitForComposerDraftHydration();
    await reportVersion(OLD_VERSION);
  });

  afterEach(() => {
    resetComposerDraftSyncForTest();
    setComposerDraftOwner(null);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.clear();
  });

  it.each([
    ['before', true],
    ['after', false],
  ])('keeps annotations and delivers them once when the upgraded version is reported %s the old upload reply', async (_order, versionFirst) => {
    heldIds.add('a');
    await save(image('a', FIRST));
    expect(uploads('a')).toEqual([FIRST]);

    storesAnnotations = true;
    void markRemoteDraftDeviceReconnected(PEER);
    if (versionFirst) await reportVersion(NEW_VERSION);
    await reply('a');
    if (!versionFirst) await reportVersion(NEW_VERSION);
    await reconnect();

    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(uploads('a')).toEqual([FIRST, FIRST]);
  });

  it('keeps an annotation cleared while the old upload reply is still pending across an upgrade', async () => {
    heldIds.add('a');
    await save(image('a', FIRST));
    storesAnnotations = true;
    await reportVersion(NEW_VERSION);
    await annotate('a', undefined);
    await reply('a');
    await reconnect();

    expect(localStrokes('a')).toBeUndefined();
    expect(storedStrokes('a')).toBeUndefined();
    expect(uploads('a')).toEqual(broadcasts ? [FIRST] : [FIRST, undefined]);
  });

  it('follows the peer again once an annotation cleared before the reply is known to be absent there', async () => {
    await save(image('a'));
    heldIds.add('a');
    await annotate('a', FIRST);
    await annotate('a', undefined);
    await reply('a');
    expect(uploads('a')).toEqual([undefined, FIRST]);

    storeOnPeer(SECOND);
    await pushFromPeer();
    expect(localStrokes('a')).toEqual(SECOND);
  });

  it('settles on the latest annotation when an older upload replies last without annotations', async () => {
    heldIds.add('a');
    await save(image('a', FIRST));
    storesAnnotations = true;
    await save(image('a', SECOND));
    await reply('a');
    await reconnect();

    expect(uploads('a')).toEqual([FIRST, SECOND]);
    expect(localStrokes('a')).toEqual(SECOND);
    expect(storedStrokes('a')).toEqual(SECOND);
  });

  it('does not upload again on reconnects when a peer that drops annotations replies after a reconnect', async () => {
    heldIds.add('a');
    await save(image('a', FIRST));
    void markRemoteDraftDeviceReconnected(PEER);
    await settle();
    await reply('a');
    for (let count = 0; count < 5; count += 1) await reconnect();

    expect(uploads('a')).toEqual([FIRST]);
    expect(localStrokes('a')).toEqual(FIRST);
  });

  it('retries once after the retry window and keeps annotations when the same version still drops them', async () => {
    await save(image('a', FIRST));
    await reconnect();
    expect(uploads('a')).toEqual([FIRST]);

    await vi.advanceTimersByTimeAsync(COMPOSER_DRAFT_UNSUPPORTED_PEER_TTL_MS);
    for (let count = 0; count < 3; count += 1) await reconnect();

    expect(uploads('a')).toEqual([FIRST, FIRST]);
    expect(localStrokes('a')).toEqual(FIRST);
  });

  it.each([
    ['changed', THIRD],
    ['cleared', undefined],
  ])('delivers an annotation %s on one image after a late reply dropped those of another', async (_change, next) => {
    heldIds.add('a');
    await save(image('a', FIRST));
    storesAnnotations = true;
    await reconnect();
    stored.push({
      id: 'b', name: 'b.png', mimeType: 'image/png', size: 1024, ext: '.png', category: 'image',
      mediaUrl: `cindy-media://blobs/${'d'.repeat(64)}.png`, annotationStrokes: SECOND, addedAt: 1000,
    });
    await pushFromPeer();
    expect(localStrokes('b')).toEqual(SECOND);
    await reply('a');

    await annotate('b', next);
    expect(uploads('b')).toEqual([next]);
    await pushFromPeer();
    await reconnect();
    expect(localStrokes('b')).toEqual(next);
    expect(storedStrokes('b')).toEqual(next);
    expect(localStrokes('a')).toEqual(FIRST);

    await reportVersion(NEW_VERSION);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(localStrokes('a')).toEqual(FIRST);
  });

  it.each([
    ['changed', THIRD],
    ['cleared', undefined],
  ])('keeps an annotation %s while uploads fail until the peer stores it', async (_change, next) => {
    storesAnnotations = true;
    await save(image('a', FIRST), image('b', SECOND));
    failAdds = OFFLINE;
    await annotate('b', next);
    expect(uploads('b')).toEqual([SECOND, next]);
    await pushFromPeer();
    expect(localStrokes('b')).toEqual(next);
    expect(storedStrokes('b')).toEqual(SECOND);

    failAdds = null;
    await reconnect();
    expect(localStrokes('b')).toEqual(next);
    expect(storedStrokes('b')).toEqual(next);
    expect(localStrokes('a')).toEqual(FIRST);
  });

  it('sends each annotation edit once to a peer that drops annotations', async () => {
    await save(image('a', FIRST), image('b'));
    await annotate('a', SECOND);
    await annotate('b', THIRD);
    for (let count = 0; count < 3; count += 1) {
      await save(...getDraft(DRAFT_KEY)!.attachments);
      await reconnect();
    }

    expect(uploads('a')).toEqual([FIRST, SECOND]);
    expect(uploads('b')).toEqual([undefined, THIRD]);
    expect(localStrokes('a')).toEqual(SECOND);
    expect(localStrokes('b')).toEqual(THIRD);
  });

  it.each(['push', 'refresh on upgrade', 'push then reconnect'])('follows new peer annotations via %s after dropped ones were cleared locally', async (route) => {
    const stopWatching = watchRemoteComposerDraft(PEER, COMPOSER_DRAFT_NEW_SESSION_KEY);
    await save(image('a', FIRST));
    await annotate('a', undefined);
    expect(uploads('a')).toEqual([FIRST]);

    storesAnnotations = true;
    storeOnPeer(SECOND);
    if (route === 'refresh on upgrade') {
      revision += 1;
      await reportVersion(NEW_VERSION);
    } else {
      await pushFromPeer();
    }
    if (route === 'push then reconnect') await reconnect();
    stopWatching();

    expect(localStrokes('a')).toEqual(SECOND);
    expect(storedStrokes('a')).toEqual(SECOND);
    expect(uploads('a')).toEqual([FIRST]);
  });

  it('follows new peer annotations after a later edit failed to send and was cleared locally', async () => {
    await save(image('a', FIRST));
    failAdds = OFFLINE;
    await annotate('a', THIRD);
    await annotate('a', undefined);
    failAdds = null;

    storesAnnotations = true;
    storeOnPeer(SECOND);
    await pushFromPeer();
    await reconnect();
    expect(localStrokes('a')).toEqual(SECOND);
    expect(storedStrokes('a')).toEqual(SECOND);
  });

  it.each([
    ['cleared', undefined],
    ['restored', FIRST],
  ])('keeps an annotation %s when a timed out upload lands on the peer afterwards', async (_change, confirmed) => {
    storesAnnotations = true;
    await save(image('a', confirmed));
    failAdds = TIMED_OUT;
    await annotate('a', SECOND);
    await annotate('a', confirmed);
    failAdds = null;

    await landTimedOutUpload(1);
    expect(localStrokes('a')).toEqual(confirmed);
    await reconnect();
    expect(localStrokes('a')).toEqual(confirmed);
    expect(storedStrokes('a')).toEqual(confirmed);
  });

  it('keeps a restored annotation when an overlapping first upload timed out and lands afterwards', async () => {
    storesAnnotations = true;
    heldIds.add('a');
    saveDraft(DRAFT_KEY, { text: null, attachments: [image('a', FIRST)] });
    await settle();
    failAdds = TIMED_OUT;
    let timeOut!: () => void;
    heldFailure = new Promise<void>((resolve) => { timeOut = resolve; });
    await save(image('a', SECOND));
    expect(uploads('a')).toEqual([FIRST, SECOND]);
    await reply('a');
    timeOut();
    await settle();
    await annotate('a', FIRST);
    failAdds = null;

    await landTimedOutUpload(1);
    expect(localStrokes('a')).toEqual(FIRST);
  });

  it.each([
    ['no', false],
    ['another', true],
  ])('keeps an annotation cleared after a dropped reply when a newer upload timed out and lands afterwards, with %s earlier timeout', async (_earlier, timedOutBefore) => {
    if (timedOutBefore) {
      failAdds = TIMED_OUT;
      await save(image('a', THIRD));
      failAdds = null;
    }
    heldIds.add('a');
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await save(image('a', SECOND));
    failAdds = OFFLINE;
    void markRemoteDraftDeviceReconnected(PEER);
    await reply('a');
    await annotate('a', undefined);
    expect(uploads('a').slice(0, timedOutBefore ? 3 : 2)).toEqual(timedOutBefore ? [THIRD, FIRST, SECOND] : [FIRST, SECOND]);

    storesAnnotations = true;
    await landTimedOutUpload(timedOutBefore ? 2 : 1);
    expect(localStrokes('a')).toBeUndefined();
    failAdds = null;
    await reconnect();
    expect(localStrokes('a')).toBeUndefined();
    expect(storedStrokes('a')).toBeUndefined();
  });

  it('follows new peer annotations after a later upload was dropped and cleared following an earlier timeout', async () => {
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    failAdds = null;
    await annotate('a', THIRD);
    await annotate('a', undefined);
    expect(uploads('a')).toEqual([undefined, FIRST, THIRD]);

    storesAnnotations = true;
    storeOnPeer(SECOND);
    await pushFromPeer();
    await reconnect();
    expect(localStrokes('a')).toEqual(SECOND);
    expect(storedStrokes('a')).toEqual(SECOND);
  });

  it('follows new peer annotations after a dropped annotation was edited, timed out and cleared', async () => {
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await annotate('a', SECOND);
    await annotate('a', undefined);
    failAdds = null;
    expect(uploads('a')).toEqual([FIRST, SECOND]);

    await reportVersion(NEW_VERSION);
    await drawOnPeer(THIRD);
    expect(localStrokes('a')).toEqual(THIRD);
    await reconnect();
    expect(localStrokes('a')).toEqual(THIRD);
    expect(storedStrokes('a')).toEqual(THIRD);
    expect(uploads('a')).toEqual([FIRST, SECOND]);
  });

  it('delivers a cleared annotation after an older reply without annotations arrived while offline', async () => {
    storesAnnotations = true;
    losesBroadcasts = true;
    heldIds.add('a');
    await save(image('a'));
    await annotate('a', FIRST);
    expect(uploads('a')).toEqual([undefined, FIRST]);
    failAdds = OFFLINE;
    await reply('a');
    failAdds = null;

    await annotate('a', undefined);
    await pushFromPeer();
    expect(localStrokes('a')).toBeUndefined();
    await reconnect();
    expect(localStrokes('a')).toBeUndefined();
    expect(storedStrokes('a')).toBeUndefined();
    expect(uploads('a')).toEqual([undefined, FIRST, undefined]);
  });

  it('follows new peer annotations after an edit that timed out without landing was reverted', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await annotate('a', SECOND);
    await annotate('a', FIRST);
    failAdds = null;
    expect(uploads('a')).toEqual([FIRST, SECOND]);

    await drawOnPeer(THIRD);
    expect(localStrokes('a')).toEqual(THIRD);
    await reconnect();
    expect(localStrokes('a')).toEqual(THIRD);
    expect(storedStrokes('a')).toEqual(THIRD);
    expect(uploads('a')).toEqual([FIRST, SECOND]);
  });

  it('keeps an annotation restored between overlapping uploads when the newer one times out and lands afterwards', async () => {
    storesAnnotations = true;
    losesBroadcasts = true;
    heldIds.add('a');
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    let timeOut!: () => void;
    heldFailure = new Promise<void>((resolve) => { timeOut = resolve; });
    await annotate('a', SECOND);
    await annotate('a', FIRST);
    expect(uploads('a')).toEqual([FIRST, SECOND]);
    await reply('a');
    timeOut();
    await settle();
    failAdds = null;

    await landTimedOutUpload(1);
    expect(localStrokes('a')).toEqual(FIRST);
    await reconnect();
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(uploads('a')).toEqual([FIRST, SECOND, FIRST]);
  });

  it('keeps a reverted annotation when a timed out upload lands after a push that matched the local one', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await annotate('a', SECOND);
    await annotate('a', FIRST);
    failAdds = null;
    await pushFromPeer();
    expect(localStrokes('a')).toEqual(FIRST);

    await landTimedOutUpload(1);
    expect(localStrokes('a')).toEqual(FIRST);
    await reconnect();
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(uploads('a')).toEqual([FIRST, SECOND, FIRST]);
  });

  it.each(['is confirmed', 'times out before landing', 'times out after the peer moved on'])('follows a peer undo after the same annotation landed twice and the retry %s', async (retry) => {
    storesAnnotations = true;
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    if (retry === 'is confirmed') {
      failAdds = null;
      heldIds.add('a');
      await save(...getDraft(DRAFT_KEY)!.attachments);
      await landTimedOutUpload(1);
      await reply('a');
    } else {
      let timeOut!: () => void;
      heldFailure = new Promise<void>((resolve) => { timeOut = resolve; });
      await save(...getDraft(DRAFT_KEY)!.attachments);
      await landTimedOutUpload(1);
      if (retry === 'times out before landing') {
        timeOut();
        await settle();
        await landTimedOutUpload(2);
      } else {
        await landTimedOutUpload(2);
        await drawOnPeer(SECOND);
        timeOut();
        await settle();
      }
      failAdds = null;
    }
    expect(uploads('a')).toEqual([undefined, FIRST, FIRST]);

    await drawOnPeer(SECOND);
    expect(localStrokes('a')).toEqual(SECOND);
    await drawOnPeer(FIRST);
    await reconnect();
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(uploads('a')).toEqual([undefined, FIRST, FIRST]);
  });

  it('keeps a reverted annotation when a timed out upload lands after its retry could not be sent', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await annotate('a', SECOND);
    failAdds = OFFLINE;
    await save(...getDraft(DRAFT_KEY)!.attachments);
    await annotate('a', FIRST);
    failAdds = null;
    expect(uploads('a')).toEqual([FIRST, SECOND, SECOND]);

    await landTimedOutUpload(1);
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
  });

  it('keeps a new peer annotation and restores it once when an older timed out upload lands on top', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await annotate('a', SECOND);
    await annotate('a', FIRST);
    failAdds = null;
    await drawOnPeer(THIRD);
    expect(localStrokes('a')).toEqual(THIRD);

    await landTimedOutUpload(1);
    expect(localStrokes('a')).toEqual(THIRD);
    expect(storedStrokes('a')).toEqual(THIRD);
    for (let count = 0; count < 3; count += 1) await reconnect();
    expect(uploads('a')).toEqual([FIRST, SECOND, THIRD]);
  });

  it('keeps an annotation cleared when two timed out uploads of it land one after the other', async () => {
    storesAnnotations = true;
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    await save(...getDraft(DRAFT_KEY)!.attachments);
    await annotate('a', undefined);
    failAdds = null;
    expect(uploads('a')).toEqual([undefined, FIRST, FIRST]);

    for (const index of [1, 2]) {
      await landTimedOutUpload(index);
      expect(localStrokes('a')).toBeUndefined();
      expect(storedStrokes('a')).toBeUndefined();
    }
    for (let count = 0; count < 3; count += 1) await reconnect();
    expect(uploads('a')).toEqual([undefined, FIRST, FIRST, undefined, undefined]);
  });

  it.each([2, 3])('follows a peer undo after %i timed out uploads landed while a newer edit was pending', async (attempts) => {
    storesAnnotations = true;
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    for (let count = 1; count < attempts; count += 1) await save(...getDraft(DRAFT_KEY)!.attachments);
    failAdds = null;
    heldIds.add('a');
    const newer = holdNextStore();
    await annotate('a', SECOND);
    for (let index = 1; index <= attempts; index += 1) await landTimedOutUpload(index);
    expect(localStrokes('a')).toEqual(SECOND);
    newer();
    await settle();
    await reply('a');
    expect(storedStrokes('a')).toEqual(SECOND);

    await drawOnPeer(FIRST);
    await reconnect();
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(uploads('a')).toEqual([undefined, ...Array(attempts).fill(FIRST), SECOND]);
  });

  it('stamps uploads made in the same millisecond as a clear no later than the clear', async () => {
    storesAnnotations = true;
    await save(image('a'));
    const frozen = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(frozen);
    try {
      await annotate('a', FIRST);
      await annotate('a', SECOND);
      clearDraft(DRAFT_KEY);
      await settle();
    } finally {
      clock.mockRestore();
    }

    expect(uploads('a')).toEqual([undefined, FIRST, SECOND]);
    expect(adds.slice(1).map((add) => add.updatedAt)).toEqual([frozen, frozen]);
    expect(clears.map((clear) => clear.updatedAt)).toEqual([frozen]);
  });

  it('follows another device that drew in the same millisecond as a timed out upload', async () => {
    storesAnnotations = true;
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    failAdds = null;
    await annotate('a', SECOND);

    await drawOnPeer(THIRD, adds[1]!.updatedAt);
    await reconnect();
    expect(localStrokes('a')).toEqual(THIRD);
    expect(storedStrokes('a')).toEqual(THIRD);
    expect(uploads('a')).toEqual([undefined, FIRST, SECOND]);
  });

  it('keeps an annotation added after a plain image upload that timed out and lands afterwards', async () => {
    storesAnnotations = true;
    failAdds = TIMED_OUT;
    await save(image('a'));
    failAdds = null;
    await annotate('a', FIRST);
    expect(uploads('a')).toEqual([undefined, FIRST]);

    await landTimedOutUpload(0);
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
    expect(uploads('a')).toEqual([undefined, FIRST, FIRST]);
  });

  it.each([
    ['edited again', THIRD, THIRD],
    ['reverted', FIRST, SECOND],
  ])('resolves a peer annotation that arrives while an upload is pending and the local one was %s', async (_change, next, expected) => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    failAdds = OFFLINE;
    let fail!: () => void;
    heldFailure = new Promise<void>((resolve) => { fail = resolve; });
    await annotate('a', stroke(0.9));
    await annotate('a', next);
    expect(uploads('a')).toEqual([FIRST, stroke(0.9)]);
    await drawOnPeer(SECOND);
    expect(localStrokes('a')).toEqual(expected);

    failAdds = null;
    fail();
    await settle();
    await reconnect();
    expect(localStrokes('a')).toEqual(expected);
    expect(storedStrokes('a')).toEqual(expected);
  });

  it('keeps an annotation cleared before the first known peer state while its upload is pending', async () => {
    storesAnnotations = true;
    stored = [{
      id: 'a', name: 'a.png', mimeType: 'image/png', size: 1024, ext: '.png', category: 'image',
      mediaUrl: `cindy-media://blobs/${'c'.repeat(64)}.png`, annotationStrokes: FIRST, addedAt: 1000,
    }];
    failAdds = OFFLINE;
    let fail!: () => void;
    heldFailure = new Promise<void>((resolve) => { fail = resolve; });
    await save(image('a'));
    expect(uploads('a')).toEqual([undefined]);
    await pushFromPeer();
    expect(localStrokes('a')).toBeUndefined();
    fail();
    await settle();
  });

  it('does not resend an annotation the peer dropped after a later edit could not be sent and was reverted', async () => {
    await save(image('a'));
    heldIds.add('a');
    await annotate('a', FIRST);
    await annotate('a', SECOND);
    failAdds = OFFLINE;
    await reply('a');
    expect(uploads('a')).toEqual([undefined, FIRST, SECOND]);
    failAdds = null;
    await annotate('a', FIRST);
    await reconnect();
    expect(uploads('a')).toEqual([undefined, FIRST, SECOND]);
    expect(localStrokes('a')).toEqual(FIRST);
  });

  it('keeps an annotation cleared before the older reply when the newer upload timed out and lands afterwards', async () => {
    heldIds.add('a');
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await save(image('a', SECOND));
    expect(uploads('a')).toEqual([FIRST, SECOND]);
    failAdds = OFFLINE;
    void markRemoteDraftDeviceReconnected(PEER);
    await annotate('a', undefined);
    await reply('a');
    failAdds = null;

    storesAnnotations = true;
    await landTimedOutUpload(1);
    expect(localStrokes('a')).toBeUndefined();
    await reconnect();
    expect(localStrokes('a')).toBeUndefined();
    expect(storedStrokes('a')).toBeUndefined();
  });

  it('accepts annotations removed on the peer once it has stored the local ones', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    storeOnPeer(undefined);
    await pushFromPeer();
    await reconnect();

    expect(localStrokes('a')).toBeUndefined();
    expect(uploads('a')).toEqual([FIRST]);
  });

  it('keeps a stroke the user deleted when the upload of that deletion failed and the peer pushes its older strokes', async () => {
    storesAnnotations = true;
    await save(image('a', [...FIRST, ...SECOND]));
    expect(storedStrokes('a')).toEqual([...FIRST, ...SECOND]);

    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    failAdds = null;

    await pushFromPeer();

    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual([...FIRST, ...SECOND]);
  });

  it('follows the annotations the peer added after our own upload reply was lost', async () => {
    storesAnnotations = true;
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', FIRST);
    failAdds = null;
    expect(localStrokes('a')).toEqual(FIRST);

    stored[0]!.annotationStrokes = [...FIRST, ...SECOND];
    await pushFromPeer();

    expect(localStrokes('a')).toEqual([...FIRST, ...SECOND]);
  });

  it('keeps a deletion made after an earlier lost upload reply when the peer pushes that older stroke with a new one', async () => {
    storesAnnotations = true;
    await save(image('a'));
    failAdds = TIMED_OUT;
    await annotate('a', [...FIRST, ...SECOND]);
    stored[0]!.annotationStrokes = [...FIRST, ...SECOND];
    await annotate('a', FIRST);
    failAdds = null;

    stored[0]!.annotationStrokes = [...FIRST, ...SECOND, ...THIRD];
    await pushFromPeer();
    expect(localStrokes('a')).toEqual(FIRST);

    await reconnect();
    expect(localStrokes('a')).toEqual(FIRST);
    expect(storedStrokes('a')).toEqual(FIRST);
  });

  it('keeps a duplicated stroke when the peer push only carries one copy of it', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    failAdds = TIMED_OUT;
    await annotate('a', [...FIRST, ...FIRST]);
    failAdds = null;

    stored[0]!.annotationStrokes = [...FIRST, ...SECOND];
    await pushFromPeer();
    expect(localStrokes('a')).toEqual([...FIRST, ...FIRST]);

    await reconnect();
    expect(localStrokes('a')).toEqual([...FIRST, ...FIRST]);
    expect(storedStrokes('a')).toEqual([...FIRST, ...FIRST]);
  });

  it('keeps the new stacking order when the peer push still has the old order', async () => {
    storesAnnotations = true;
    await save(image('a', [...FIRST, ...SECOND]));
    failAdds = TIMED_OUT;
    await annotate('a', [...SECOND, ...FIRST]);
    failAdds = null;

    stored[0]!.annotationStrokes = [...FIRST, ...SECOND, ...THIRD];
    await pushFromPeer();
    expect(localStrokes('a')).toEqual([...SECOND, ...FIRST]);

    await reconnect();
    expect(localStrokes('a')).toEqual([...SECOND, ...FIRST]);
    expect(storedStrokes('a')).toEqual([...SECOND, ...FIRST]);
  });
});

/**
 * 测试价值
 * - 生产入口与可观察结果：草稿同步桥（composerDraftSyncBridge）应用对端推来的记录后，本机
 *   图片上的标注要跟着对端一起显示；切离再返回任务时看到的标注集合与对端保存的一致。
 * - Bug／规则依据：#29373。同账号双端草稿，对端追加图片标注并保存后，主端仍只显示自己的标注。
 *   本机上传标注的回复超时（DEVICE_LINK_TIMEOUT）后附件一直算「脏」，对端记录里其实已经含有
 *   本机的笔画，但本机仍按「对端还没存下」保护自己的笔画，把对端新加的笔画丢掉了。
 *   反过来，本机刚删掉一笔、而这次上传没在对端保存成功时，对端推来的旧笔画超集也不能把这次
 *   删除恢复回来，否则同步签名随之更新，重连不会再补发这次删除。
 * - 现有覆盖缺口：composerDraftAnnotationDelivery 用例只覆盖「对端已存下本机标注」这一路；
 *   上传回复丢失后对端再追加标注的路径没有用例；本机删掉一笔后上传失败、对端再推旧笔画的
 *   路径也没有用例。
 * - 最小失败输入：（一）存一张图；本机画标注并上传（上传回复超时）；对端记录里已有本机标注并追加
 *   一笔；对端推送记录；本机应显示「本机 + 对端」两笔。（二）存一张图并带上两笔标注；本机删掉
 *   其中一笔并上传（上传回复超时）；对端记录仍是旧的两笔；对端推送记录；本机应只剩删剩下的
 *   那一笔。
 * - tier：unit（jsdom），无真实等待。
 * - 实测耗时：本文件 25 条用例 1.6 秒（用例本身 23 毫秒）；
 *   apps/desktop/src/renderer/__tests__/ 全量 792 个文件 16336 条用例 133.0 秒。
 * @vitest-environment jsdom
 */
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

describe('delivery of image annotations to another computer', () => {
  let ownerSeq = 0;
  let remotePush: ((push: { deviceId: string; channel: string; payload: unknown }) => void) | null = null;
  let storesAnnotations = false;
  let failAdds: string | null = null;
  let heldFailure: Promise<void> | null = null;
  let revision = 0;
  let stored: ComposerDraftAttachment[] = [];
  let adds: AddMutation[] = [];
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
    remotePush!({
      deviceId: PEER,
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: { sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY, op: 'setText', revision, updatedAt: 1000 + revision, draft: record() },
    });
    await settle();
  }

  beforeEach(async () => {
    vi.useFakeTimers({ now: new Date('2026-12-31T09:00:00Z') });
    localStorage.clear();
    storesAnnotations = false;
    failAdds = null;
    heldFailure = null;
    revision = 0;
    stored = [];
    adds = [];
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
          if (mutation.op !== 'addAttachment') return { applied: true, draft: record(), revision };
          adds.push(structuredClone(mutation));
          if (failAdds) {
            const message = failAdds;
            await heldFailure;
            throw new Error(message);
          }
          const { id, name, mimeType, size, ext, category, annotationStrokes } = mutation.attachment;
          const attachment: ComposerDraftAttachment = {
            id, name, mimeType, size, ext, category,
            mediaUrl: `cindy-media://blobs/${(id === 'a' ? 'c' : 'd').repeat(64)}.png`,
            ...(storesAnnotations && annotationStrokes ? { annotationStrokes } : {}),
            addedAt: 1000,
          };
          const index = stored.findIndex((item) => item.id === id);
          if (index < 0) stored.push(attachment);
          else stored[index] = attachment;
          revision += 1;
          const response = { applied: true, revision, attachment, draft: record() };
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
    expect(uploads('a').at(-1)).toBeUndefined();
  });

  it('follows the peer again once an annotation cleared before the reply is known to be absent there', async () => {
    await save(image('a'));
    heldIds.add('a');
    await annotate('a', FIRST);
    await annotate('a', undefined);
    await reply('a');
    expect(uploads('a')).toEqual([undefined, FIRST]);

    stored[0]!.annotationStrokes = SECOND;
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

    expect(uploads('a')).toEqual([FIRST, SECOND, SECOND]);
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
    stored[0]!.annotationStrokes = SECOND;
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
    stored[0]!.annotationStrokes = SECOND;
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

    stored[0]!.annotationStrokes = SECOND;
    await pushFromPeer();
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

    stored[0]!.annotationStrokes = SECOND;
    await pushFromPeer();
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
    stored[0]!.annotationStrokes = SECOND;
    await pushFromPeer();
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
    stored[0]!.annotationStrokes = SECOND;
    await pushFromPeer();
    await reconnect();
    expect(localStrokes('a')).toEqual(SECOND);
    expect(storedStrokes('a')).toEqual(SECOND);
  });

  it('accepts annotations removed on the peer once it has stored the local ones', async () => {
    storesAnnotations = true;
    await save(image('a', FIRST));
    delete stored[0]!.annotationStrokes;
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
});

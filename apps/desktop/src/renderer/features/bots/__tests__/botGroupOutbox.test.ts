import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { WebContents } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotGroupOutboxChanged, BotGroupOutboxCommandRequest, BotGroupOutboxCommandResult, BotGroupOutboxExecution, BotGroupOutboxStorageRequest, BotGroupOutboxStoredEntry } from '../../../../shared/botGroupOutboxStorage';

vi.mock('../../../../main/appSessionState.js', () => ({ getActiveAppSession: () => ({ dataOwnerId: null, generation: 0 }),
  isAppSessionBoundaryPending: () => false, ownerScopedUserDataPath: () => '', onAppSessionInvalidated: () => () => {} }));
vi.mock('../../../../main/localDb/client/current.js', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../../../main/cindy-media/blobStore.desktop.js', () => ({ parseBlobUrl: () => null }));
vi.mock('../../../../main/cindy-media/ledger.js', () => ({}));
import { createBotGroupOutboxStorage } from '../../../../main/maker-ipc/botGroupOutboxStorage';
import { throwIpcError } from '../../../../main/utils/ipcValidate';
import * as atomic from '../../../../main/utils/atomicWriteFile';

import type { AttachedFile } from '@/lib/fileTypes';
import type {
  BotGroupAttachment,
  BotGroupMessageView,
  BotGroupSendInput,
  BotGroupSendResult,
} from '../../../../shared/botGroupChat';
import {
  BOT_GROUP_GONE_RETRY_MS,
  beginBotGroupTimelineRead,
  botGroupSendSignature,
  discardFailedBotGroupSend,
  discardBotGroupOutbox,
  editBotGroupSend,
  enqueueBotGroupSend,
  getBotGroupOutbox,
  getBotGroupOutboxBlockedIds,
  getBotGroupOutboxClaims,
  noteBotGroupTimeline,
  registerBotGroupComposer,
  resetBotGroupOutboxForTests,
  getBotGroupOutboxPreviews,
  mergeBotGroupLocalAttachments,
  projectBotGroupOutbox,
  retryBotGroupSend,
  startBotGroupOutbox,
  type BotGroupOutboxDraft,
  type BotGroupOutboxSendInput,
} from '../botGroupOutbox';

const mocks = vi.hoisted(() => ({
  owner: 1 as number | null,
  generation: 0,
  send: vi.fn<(input: BotGroupSendInput) => Promise<BotGroupSendResult>>(),
  materialize: vi.fn(async (files: readonly AttachedFile[]) => [...files]),
  protectedUrls: [] as string[],
  protectedFiles: [] as readonly AttachedFile[],
  cleanupStaged: vi.fn(),
  getBotGroup: vi.fn(),
  list: { groups: [] as Array<{ id: string }>, loaded: false },
  listListeners: new Set<() => void>(),
  storage: undefined as undefined | ((request: BotGroupOutboxStorageRequest) => Promise<BotGroupOutboxStoredEntry[]>),
  command: undefined as undefined | ((request: BotGroupOutboxCommandRequest) => Promise<BotGroupOutboxCommandResult>),
  onOutboxChanged: undefined as undefined | ((callback: (event: BotGroupOutboxChanged) => void) => () => void),
  mainSend: undefined as undefined | ((input: BotGroupSendInput, execution?: BotGroupOutboxExecution) => Promise<BotGroupSendResult>),
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  subscribeDataOwnerGeneration: () => () => {},
  getDataOwnerGeneration: () => ({ dataOwnerId: mocks.owner === null ? null : `account-${mocks.owner}`, generation: mocks.generation }),
  isDataOwnerGenerationCurrent: (owner: { dataOwnerId: string | null; generation: number }) =>
    owner.dataOwnerId === (mocks.owner === null ? null : `account-${mocks.owner}`) && owner.generation === mocks.generation,
}));
vi.mock('../botGroupStore', () => ({
  botGroupApi: () => ({ sendBotGroupMessage: (input: BotGroupSendInput, execution?: BotGroupOutboxExecution) =>
    mocks.mainSend ? mocks.mainSend(input, execution) : mocks.send(input),
    getBotGroup: mocks.getBotGroup, botGroupOutbox: mocks.storage, botGroupOutboxCommand: mocks.command,
    onBotGroupOutboxChanged: mocks.onOutboxChanged }),
  getBotGroupListSnapshot: () => mocks.list,
  subscribeBotGroups: (listener: () => void) => {
    mocks.listListeners.add(listener);
    return () => mocks.listListeners.delete(listener);
  },
}));

function listGroups(ids: string[]) {
  mocks.list = { groups: ids.map((id) => ({ id })), loaded: true };
  for (const listener of [...mocks.listListeners]) listener();
}
vi.mock('@/lib/annotationBurnIn', () => ({
  isAnnotationBurnInError: () => false,
  materializeAnnotatedAttachmentsForSend: (files: readonly AttachedFile[]) => mocks.materialize(files),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  setBotGroupOutboxAttachmentUrls: (urls: readonly string[], files: readonly AttachedFile[]) => {
    mocks.protectedFiles = files;
    mocks.protectedUrls = [...new Set(urls)].sort();
  },
}));
vi.mock('@/lib/chatAttachmentStageCleanup', () => ({
  cleanupStagedChatAttachmentFiles: (files: unknown) => mocks.cleanupStaged(files),
}));

function deferred() {
  let resolve!: (result: BotGroupSendResult) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<BotGroupSendResult>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function draft(
  input: Partial<BotGroupOutboxSendInput> = {},
  overrides: Partial<Omit<BotGroupOutboxDraft, 'input'>> = {},
): BotGroupOutboxDraft {
  const full: BotGroupOutboxSendInput = {
    groupId: 'g1',
    clientId: 'c1',
    text: '你好',
    mentions: { all: false, botIds: [] },
    ...input,
  };
  return {
    input: full,
    signature: botGroupSendSignature(full, '[]'),
    draft: full.text,
    tracked: [],
    files: [],
    attachmentScope: `bot-group:${full.groupId}`,
    ...overrides,
  };
}

function msg(overrides: Partial<BotGroupMessageView>): BotGroupMessageView {
  return {
    id: 'm',
    sequence: 1,
    kind: 'message',
    authorKind: 'user',
    authorBotId: null,
    authorName: '',
    content: '',
    mentions: { all: false, botIds: [] },
    noticeCode: null,
    planId: null,
    files: [],
    attachments: [],
    createdAt: 1,
    isSelf: true,
    ...overrides,
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function visible(groupId: string, messages: BotGroupMessageView[]) {
  return project(groupId, messages).pending.map((entry) => `${entry.input.clientId}:${entry.status}`);
}

function project(groupId: string, messages: BotGroupMessageView[]) {
  return projectBotGroupOutbox(
    getBotGroupOutbox(groupId),
    messages,
    getBotGroupOutboxClaims(groupId),
    getBotGroupOutboxPreviews(groupId),
  );
}

const tempRoots: string[] = [];
beforeEach(() => {
  mocks.owner = 1;
  mocks.generation = 0;
  mocks.storage = undefined;
  mocks.command = undefined;
  mocks.onOutboxChanged = undefined;
  mocks.mainSend = undefined;
  mocks.send.mockReset();
  mocks.materialize.mockReset().mockImplementation(async (files: readonly AttachedFile[]) => [...files]);
  mocks.protectedUrls = [];
  mocks.cleanupStaged.mockReset();
  mocks.getBotGroup.mockReset().mockResolvedValue({ ok: true, group: {} });
  mocks.list = { groups: [], loaded: false };
  resetBotGroupOutboxForTests();
});

afterEach(() => {
  resetBotGroupOutboxForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('botGroupOutbox', () => {
  it('shows a message at once and submits a group’s sends one after another', async () => {
    const first = deferred();
    const second = deferred();
    mocks.send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    noteBotGroupTimeline('g1', [msg({ id: 'old', sequence: 3 })], beginBotGroupTimelineRead());

    enqueueBotGroupSend(draft({ clientId: 'c1', text: '一' }));
    enqueueBotGroupSend(draft({ clientId: 'c2', text: '二' }));
    expect(visible('g1', [])).toEqual(['c1:sending', 'c2:sending']);
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.send.mock.calls[0]![0]).toMatchObject({ groupId: 'g1', clientId: 'c1', text: '一' });

    first.resolve({ ok: true, messageId: 'm1' });
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.send.mock.calls[1]![0]).toMatchObject({ clientId: 'c2', text: '二' });
    expect(visible('g1', [])).toEqual(['c1:sent', 'c2:sending']);
  });

  it('swaps a receipt for the real message whether the receipt or the re-read comes first, and ignores repeats', async () => {
    const pending = deferred();
    mocks.send.mockReturnValueOnce(pending.promise);
    noteBotGroupTimeline('g1', [msg({ id: 'old', sequence: 3, content: '你好' })], beginBotGroupTimelineRead());
    enqueueBotGroupSend(draft());
    await flush();

    const real = msg({ id: 'm9', sequence: 4, content: '你好' });
    const reread = [msg({ id: 'old', sequence: 3, content: '你好' }), real];
    noteBotGroupTimeline('g1', reread, beginBotGroupTimelineRead());
    expect(visible('g1', [msg({ id: 'old', sequence: 3, content: '你好' })])).toEqual(['c1:sending']);
    expect(visible('g1', reread)).toEqual([]);

    pending.resolve({ ok: true, messageId: 'm9' });
    await flush();
    expect(visible('g1', reread)).toEqual([]);
    const read = beginBotGroupTimelineRead();
    noteBotGroupTimeline('g1', reread, read);
    noteBotGroupTimeline('g1', reread, read);
    expect(getBotGroupOutbox('g1')).toEqual([]);
  });

  it('never lets a re-read hide a message that is not the one in flight', async () => {
    const first = deferred();
    const second = deferred();
    mocks.send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    noteBotGroupTimeline('g1', [], beginBotGroupTimelineRead());
    enqueueBotGroupSend(draft({ clientId: 'c1', text: '好' }));
    enqueueBotGroupSend(draft({ clientId: 'c2', text: '好' }));
    await flush();
    first.resolve({ ok: true, messageId: 'm1' });
    await flush();

    const timeline = [msg({ id: 'm1', sequence: 1, content: '好' })];
    noteBotGroupTimeline('g1', timeline, beginBotGroupTimelineRead());
    expect(visible('g1', timeline)).toEqual(['c2:sending']);
    expect(visible('g1', [...timeline, msg({ id: 'x', sequence: 2, content: '好', isSelf: false })])).toEqual(['c2:sending']);

    second.resolve({ ok: true, messageId: 'm2' });
    await flush();
    expect(visible('g1', timeline)).toEqual(['c2:sent']);
    noteBotGroupTimeline('g1', [...timeline, msg({ id: 'm2', sequence: 2, content: '好' })], beginBotGroupTimelineRead());
    expect(getBotGroupOutbox('g1')).toEqual([]);
  });

  it('settles a receipt that a later read no longer shows on its page', async () => {
    const pending = deferred();
    mocks.send.mockReturnValueOnce(pending.promise);
    enqueueBotGroupSend(draft());
    await flush();
    const early = beginBotGroupTimelineRead();
    pending.resolve({ ok: true, messageId: 'm1' });
    await flush();
    noteBotGroupTimeline('g1', [], early);
    expect(getBotGroupOutbox('g1').map((entry) => entry.status)).toEqual(['sent']);
    noteBotGroupTimeline('g1', [msg({ id: 'later', sequence: 50, isSelf: false })], beginBotGroupTimelineRead());
    expect(getBotGroupOutbox('g1')).toEqual([]);
  });

  it('hands a failure back to an empty composer, otherwise keeps it for 重试 with the same clientId', async () => {
    const restore = vi.fn(() => false);
    const notifyFailed = vi.fn();
    registerBotGroupComposer('g1', { restore, notifyFailed });
    mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
    enqueueBotGroupSend(draft({ clientId: 'keep' }));
    await flush();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(notifyFailed).toHaveBeenCalledWith('bots.groupChat.composer.sendFailed');
    expect(getBotGroupOutbox('g1').map((entry) => entry.status)).toEqual(['failed']);
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(1);

    mocks.send.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ ok: true, messageId: 'm1' });
    retryBotGroupSend('g1', 'keep');
    await flush();
    expect(getBotGroupOutbox('g1').map((entry) => entry.status)).toEqual(['failed']);
    retryBotGroupSend('g1', 'keep');
    await flush();
    expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['keep', 'keep', 'keep']);
    expect(getBotGroupOutbox('g1').map((entry) => entry.status)).toEqual(['sent']);

    restore.mockReturnValue(true);
    mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'MENTION_UNAVAILABLE', message: '' });
    enqueueBotGroupSend(draft({ clientId: 'back' }));
    await flush();
    expect(restore).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ clientId: 'back' }), status: 'failed' }),
    );
    expect(notifyFailed).toHaveBeenLastCalledWith('bots.groupChat.errors.mentionUnavailable');
    expect(getBotGroupOutbox('g1').map((entry) => entry.input.clientId)).toEqual(['keep']);
  });

  it('offers no 重试 when main refused the message itself: only 编辑 can change it', async () => {
    registerBotGroupComposer('g1', { restore: vi.fn(() => false), notifyFailed: vi.fn() });
    for (const errorCode of ['QUOTE_UNAVAILABLE', 'MENTION_UNAVAILABLE', 'INVALID_PARAMS', 'INVALID_ATTACHMENT', 'ATTACHMENT_TOO_LARGE'] as const) {
      mocks.send.mockReset().mockResolvedValueOnce({ ok: false, errorCode, message: '' });
      enqueueBotGroupSend(draft({ clientId: errorCode }));
      await flush();
      expect(getBotGroupOutbox('g1').find((entry) => entry.input.clientId === errorCode)).toMatchObject({ status: 'failed', retryable: false });
      retryBotGroupSend('g1', errorCode);
      await flush();
      expect(mocks.send).toHaveBeenCalledTimes(1);
    }
    mocks.send.mockReset().mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: '' });
    enqueueBotGroupSend(draft({ clientId: 'later' }));
    await flush();
    expect(getBotGroupOutbox('g1').find((entry) => entry.input.clientId === 'later')?.retryable).toBe(true);
  });

  it('edits a failed message only into a composer that accepts it', async () => {
    const restore = vi.fn(() => false);
    registerBotGroupComposer('g1', { restore, notifyFailed: vi.fn() });
    mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
    enqueueBotGroupSend(draft());
    await flush();
    expect(await editBotGroupSend('g1', 'c1')).toBe(false);
    expect(getBotGroupOutbox('g1')).toHaveLength(1);
    restore.mockReturnValue(true);
    expect(await editBotGroupSend('g1', 'c1')).toBe(true);
    expect(getBotGroupOutbox('g1')).toEqual([]);
  });

  it('keeps groups apart: another group’s composer never takes a failure', async () => {
    const otherRestore = vi.fn(() => true);
    registerBotGroupComposer('g2', { restore: otherRestore, notifyFailed: vi.fn() });
    const g1 = deferred();
    mocks.send.mockReturnValueOnce(g1.promise).mockResolvedValueOnce({ ok: true, messageId: 'g2-m' });
    enqueueBotGroupSend(draft({ groupId: 'g1', clientId: 'a' }));
    enqueueBotGroupSend(draft({ groupId: 'g2', clientId: 'b' }));
    await flush();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    g1.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });
    await flush();
    expect(otherRestore).not.toHaveBeenCalled();
    expect(visible('g1', [])).toEqual(['a:failed']);
    expect(visible('g2', [])).toEqual(['b:sent']);
  });

  it('drops late answers after the account changes or the group is deleted', async () => {
    const late = deferred();
    mocks.send.mockReturnValueOnce(late.promise);
    enqueueBotGroupSend(draft());
    await flush();
    mocks.owner = 2;
    late.resolve({ ok: true, messageId: 'm1' });
    await flush();
    expect(getBotGroupOutbox('g1')).toEqual([]);

    const gone = deferred();
    mocks.send.mockReturnValueOnce(gone.promise);
    enqueueBotGroupSend(draft({ clientId: 'c2' }));
    await flush();
    discardBotGroupOutbox('g1');
    gone.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });
    await flush();
    expect(getBotGroupOutbox('g1')).toEqual([]);
  });

  it('keeps the attachments with the message and sends them in the existing shape', async () => {
    mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm1' });
    const file = {
      id: 'f1',
      name: 'report.pdf',
      path: '/tmp/report.pdf',
      ext: '.pdf',
      size: 7,
      category: 'pdf',
      mimeType: 'application/pdf',
      type: 'file',
    } as unknown as AttachedFile;
    enqueueBotGroupSend(draft({ text: '' }, { files: [file] }));
    expect(getBotGroupOutbox('g1')[0]!.attachments).toEqual([
      expect.objectContaining({ id: 'f1', name: 'report.pdf', category: 'pdf', path: '/tmp/report.pdf' }),
    ]);
    await flush();
    expect(mocks.send.mock.calls[0]![0].attachments).toEqual([
      expect.objectContaining({ name: 'report.pdf', path: '/tmp/report.pdf', category: 'pdf' }),
    ]);
  });

  it('sends the whole input it was given, first time and on 重试, without dropping fields it does not know', async () => {
    const extra = { replyTo: { messageId: 'root-1' } } as unknown as Partial<BotGroupOutboxSendInput>;
    mocks.send
      .mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' })
      .mockResolvedValueOnce({ ok: true, messageId: 'm1' });
    enqueueBotGroupSend(draft({ division: true, mentions: { all: true, botIds: ['a'] }, ...extra }));
    await flush();
    retryBotGroupSend('g1', 'c1');
    await flush();
    const expected = {
      groupId: 'g1',
      clientId: 'c1',
      text: '你好',
      mentions: { all: true, botIds: ['a'] },
      division: true,
      replyTo: { messageId: 'root-1' },
    };
    expect(mocks.send.mock.calls.map(([input]) => input)).toEqual([expected, expected]);
  });

  it('ties a clientId to every send field except itself, plus the attachments', () => {
    const base = draft().input;
    const same = botGroupSendSignature({ ...base, clientId: 'other' }, '[]');
    expect(same).toBe(botGroupSendSignature(base, '[]'));
    for (const changed of [
      { ...base, text: '别的' },
      { ...base, mentions: { all: false, botIds: ['a'] } },
      { ...base, division: true },
      { ...base, replyTo: 'x' } as unknown as BotGroupOutboxSendInput,
    ]) {
      expect(botGroupSendSignature(changed, '[]')).not.toBe(same);
    }
    expect(botGroupSendSignature(base, '[["f1"]]')).not.toBe(same);
  });

  describe('attachments of a confirmed message', () => {
    const local = (id: string, name: string): BotGroupAttachment => ({
      id, name, category: 'image', mimeType: 'image/png', size: 1, url: `cindy-media://blobs/${id}.png`, path: '/tmp/' + name,
    });
    const placeholder = (id: string, name: string): BotGroupAttachment => ({
      id, name, category: 'image', mimeType: 'image/png', size: 1, url: null, path: null,
    });
    const usable = (id: string, name: string): BotGroupAttachment => ({ ...placeholder(id, name), url: `cindy-media://blobs/${id}.png` });

    it('keeps each local preview until its server copy is usable, under the server id, in send order', () => {
      const mine = [local('l1', 'a.png'), local('l2', 'b.png')];
      expect(mergeBotGroupLocalAttachments([placeholder('s1', 'a.png'), placeholder('s2', 'b.png')], mine)).toEqual([
        { ...mine[0], id: 's1' },
        { ...mine[1], id: 's2' },
      ]);
      expect(mergeBotGroupLocalAttachments([usable('s1', 'a.png'), placeholder('s2', 'b.png')], mine)).toEqual([
        usable('s1', 'a.png'),
        { ...mine[1], id: 's2' },
      ]);
      expect(mergeBotGroupLocalAttachments([usable('s2', 'b.png')], mine)).toEqual([mine[0], usable('s2', 'b.png')]);
      expect(mergeBotGroupLocalAttachments([usable('s1', 'a-annotated.png'), usable('s2', 'b.png')], mine)).toEqual([
        usable('s1', 'a-annotated.png'),
        usable('s2', 'b.png'),
      ]);
    });

    it('carries the previews from the pending bubble onto the real message, then lets them go', async () => {
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm1' });
      const file = { id: 'l1', name: 'a.png', path: '/tmp/a.png', size: 1, category: 'image', mimeType: 'image/png',
        url: 'cindy-media://blobs/l1.png', type: 'image' } as unknown as AttachedFile;
      enqueueBotGroupSend(draft({ text: '' }, { files: [file] }));
      await flush();
      const shownLocal = getBotGroupOutbox('g1')[0]!.attachments;

      const loading = [msg({ id: 'm1', sequence: 1, attachments: [placeholder('s1', 'a.png')] })];
      expect(project('g1', loading)).toEqual({ pending: [], localAttachments: new Map([['m1', shownLocal]]), replacements: new Map([['m1', 'c1']]) });
      noteBotGroupTimeline('g1', loading, beginBotGroupTimelineRead());
      expect(getBotGroupOutbox('g1')).toEqual([]);
      expect(project('g1', loading).localAttachments.get('m1')).toEqual(shownLocal);

      noteBotGroupTimeline('g1', [msg({ id: 'm1', sequence: 1, attachments: [usable('s1', 'a.png')] })], beginBotGroupTimelineRead());
      expect(getBotGroupOutboxPreviews('g1').size).toBe(0);
    });

    it('drops the previews of a message deleted before its server copies were usable', async () => {
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm1' });
      const file = { id: 'l1', name: 'a.png', path: '/tmp/a.png', size: 1, category: 'image', mimeType: 'image/png',
        url: 'cindy-media://blobs/l1.png', type: 'image' } as unknown as AttachedFile;
      enqueueBotGroupSend(draft({ text: '' }, { files: [file] }));
      await flush();
      noteBotGroupTimeline('g1', [msg({ id: 'm1', sequence: 1, attachments: [placeholder('s1', 'a.png')] })], beginBotGroupTimelineRead());
      expect(getBotGroupOutboxPreviews('g1').size).toBe(1);

      noteBotGroupTimeline('g1', [msg({ id: 'm1', sequence: 1, deleted: true, attachments: [] })], beginBotGroupTimelineRead());
      expect(getBotGroupOutboxPreviews('g1').size).toBe(0);
    });

    it('keeps a later message below the copy a re-read shows of an earlier one', async () => {
      const pending = deferred();
      mocks.send.mockReturnValueOnce(pending.promise);
      noteBotGroupTimeline('g1', [], beginBotGroupTimelineRead());
      enqueueBotGroupSend(draft({ text: '先发的', clientId: 'a' }));
      enqueueBotGroupSend(draft({ text: '后发的', clientId: 'b' }));
      await flush();
      const projected = project('g1', [msg({ id: 'm1', sequence: 1, content: '先发的' })]);
      expect(projected.pending.map((entry) => [entry.input.clientId, entry.after])).toEqual([['b', 1]]);
    });

    it('lays the previews over the copy a re-read shows before the receipt', async () => {
      const pending = deferred();
      mocks.send.mockReturnValueOnce(pending.promise);
      noteBotGroupTimeline('g1', [], beginBotGroupTimelineRead());
      const file = { id: 'l1', name: 'a.png', path: '/tmp/a.png', size: 1, category: 'image', mimeType: 'image/png',
        url: 'cindy-media://blobs/l1.png', type: 'image' } as unknown as AttachedFile;
      enqueueBotGroupSend(draft({ text: '看图' }, { files: [file] }));
      await flush();
      const copy = msg({ id: 'm1', sequence: 1, content: '看图', attachments: [placeholder('s1', 'a.png')] });
      const projected = project('g1', [copy]);
      expect(projected.pending).toEqual([]);
      expect(projected.localAttachments.get('m1')).toEqual(getBotGroupOutbox('g1')[0]!.attachments);
    });

    it('never swaps two files with the same name, whether the server lists all of them or not yet', () => {
      const mine = [local('l1', 'photo-annotated.png'), local('l2', 'photo.png')];
      expect(mergeBotGroupLocalAttachments(
        [placeholder('s1', 'photo-annotated.png'), usable('s2', 'photo.png')], mine,
      )).toEqual([{ ...mine[0], id: 's1' }, usable('s2', 'photo.png')]);
      expect(mergeBotGroupLocalAttachments([usable('s2', 'photo.png')], mine)).toEqual([mine[0], usable('s2', 'photo.png')]);
      expect(mergeBotGroupLocalAttachments([usable('s1', 'photo-annotated.png')], mine)).toEqual([
        usable('s1', 'photo-annotated.png'), mine[1],
      ]);
    });

    it('keeps the local previews of files that share a name until every copy is listed', () => {
      const mine = [local('l1', 'photo.png'), local('l2', 'photo.png'), local('l3', 'a.png')];
      expect(mergeBotGroupLocalAttachments([usable('s2', 'photo.png')], mine)).toEqual(mine);
      expect(mergeBotGroupLocalAttachments([usable('s2', 'photo.png'), usable('s3', 'a.png')], mine)).toEqual([
        mine[0], mine[1], usable('s3', 'a.png'),
      ]);
      expect(mergeBotGroupLocalAttachments([usable('s1', 'photo.png'), usable('s2', 'photo.png'), usable('s3', 'a.png')], mine)).toEqual([
        usable('s1', 'photo.png'), usable('s2', 'photo.png'), usable('s3', 'a.png'),
      ]);
    });
  });

  describe('drawn annotations', () => {
    const original = {
      id: 'l1', name: 'photo.png', path: '/tmp/photo.png', size: 1, category: 'image', mimeType: 'image/png', type: 'image',
      url: 'cindy-media://blobs/original.png', annotationStrokes: [{ points: [{ x: 1, y: 1 }] }],
    } as unknown as AttachedFile;
    const burned = {
      ...original, name: 'photo-annotated.png', url: 'cindy-media://blobs/burned.png', annotated: true,
      annotationSourceUrl: 'cindy-media://blobs/original.png',
    } as unknown as AttachedFile;

    it('shows the burned-in copy as soon as it is ready and burns once for every (re)try', async () => {
      let finishBurn!: (files: AttachedFile[]) => void;
      mocks.materialize.mockImplementationOnce(() => new Promise((resolve) => { finishBurn = resolve; }));
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' })
        .mockResolvedValueOnce({ ok: true, messageId: 'm1' });
      enqueueBotGroupSend(draft({ text: '圈出来的地方' }, { files: [original] }));
      await flush();
      expect(mocks.send).not.toHaveBeenCalled();
      finishBurn([burned]);
      await flush();
      expect(getBotGroupOutbox('g1')[0]!.attachments).toEqual([
        expect.objectContaining({ name: 'photo-annotated.png', url: 'cindy-media://blobs/burned.png' }),
      ]);
      retryBotGroupSend('g1', 'c1');
      await flush();
      expect(mocks.materialize).toHaveBeenCalledTimes(1);
      expect(mocks.send.mock.calls.map(([input]) => input.attachments?.[0]?.url)).toEqual([
        'cindy-media://blobs/burned.png', 'cindy-media://blobs/burned.png',
      ]);
    });

    it('hands the original with its strokes back to the composer, not the burned copy', async () => {
      const restore = vi.fn(() => true);
      registerBotGroupComposer('g1', { restore, notifyFailed: vi.fn() });
      mocks.materialize.mockResolvedValueOnce([burned]);
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      enqueueBotGroupSend(draft({}, { files: [original] }));
      await flush();
      expect(restore).toHaveBeenCalledWith(expect.objectContaining({ files: [original] }));
    });

    it('never sends a queued message whose early burn failed until 重试', async () => {
      const slow = deferred();
      mocks.send.mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ ok: true, messageId: 'm2' });
      mocks.materialize.mockRejectedValueOnce(new Error('burn')).mockResolvedValue([burned]);
      enqueueBotGroupSend(draft({ clientId: 'first' }));
      enqueueBotGroupSend(draft({ clientId: 'drawn' }, { files: [original] }));
      await flush();
      slow.resolve({ ok: true, messageId: 'm1' });
      await flush();
      expect(getBotGroupOutbox('g1').find((entry) => entry.input.clientId === 'drawn')?.status).toBe('failed');
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(mocks.materialize).toHaveBeenCalledTimes(1);
      retryBotGroupSend('g1', 'drawn');
      await flush();
      expect(mocks.materialize).toHaveBeenCalledTimes(2);
      expect(mocks.send.mock.calls[1]![0].attachments?.[0]?.url).toBe('cindy-media://blobs/burned.png');
    });

    it('tries the burn again on 重试 after it failed', async () => {
      mocks.materialize.mockRejectedValueOnce(new Error('burn')).mockResolvedValueOnce([burned]);
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm1' });
      enqueueBotGroupSend(draft({}, { files: [original] }));
      await flush();
      expect(getBotGroupOutbox('g1')[0]!.status).toBe('failed');
      expect(mocks.send).not.toHaveBeenCalled();
      retryBotGroupSend('g1', 'c1');
      await flush();
      expect(mocks.materialize).toHaveBeenCalledTimes(2);
      expect(mocks.send.mock.calls[0]![0].attachments?.[0]?.url).toBe('cindy-media://blobs/burned.png');
    });
  });

  describe('holding files outside the draft', () => {
    const file = {
      id: 'f1', name: 'shot.png', path: '/staged/shot.bin', size: 1, category: 'image', mimeType: 'image/png', type: 'image',
      url: 'cindy-media://blobs/shot.png',
    } as unknown as AttachedFile;

    it('protects the media of messages still held from storage cleanup until they are settled', async () => {
      const pending = deferred();
      mocks.send.mockReturnValueOnce(pending.promise);
      enqueueBotGroupSend(draft({ text: '' }, { files: [{ ...file, path: '/cache/msg.bin' }] }));
      expect(mocks.protectedFiles.some(item => item.path === '/cache/msg.bin')).toBe(true);
      await flush();
      expect(mocks.protectedUrls).toEqual(['cindy-media://blobs/shot.png']);
      pending.resolve({ ok: true, messageId: 'm1' });
      await flush();
      expect(mocks.protectedUrls).toEqual(['cindy-media://blobs/shot.png']);
      noteBotGroupTimeline('g1', [msg({ id: 'm1', sequence: 1, attachments: [
        { id: 's1', name: 'shot.png', category: 'image', mimeType: 'image/png', size: 1, url: 'cindy-media://blobs/server.png', path: null },
      ] })], beginBotGroupTimelineRead());
      expect(mocks.protectedUrls).toEqual([]);
      expect(mocks.protectedFiles).toEqual([]);
    });

    it('cleans up staged copies of unsent messages when the group is deleted, never of sent ones', async () => {
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm1' })
        .mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      const sentFile = { ...file, id: 'f0', path: '/staged/sent.bin' } as AttachedFile;
      enqueueBotGroupSend(draft({ clientId: 'sent' }, { files: [sentFile] }));
      enqueueBotGroupSend(draft({ clientId: 'unsent' }, { files: [file] }));
      await flush();
      discardBotGroupOutbox('g1');
      expect(mocks.cleanupStaged).toHaveBeenCalledTimes(1);
      expect(mocks.cleanupStaged).toHaveBeenCalledWith([file]);
      expect(mocks.protectedUrls).toEqual([]);
    });
  });

  describe('a failure while the composer was away', () => {
    it('comes back into an empty composer when it registers, with the reason', async () => {
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'MENTION_UNAVAILABLE', message: '' });
      enqueueBotGroupSend(draft());
      await flush();
      expect(getBotGroupOutbox('g1').map((entry) => entry.status)).toEqual(['failed']);
      const busy = { restore: vi.fn(() => false), notifyFailed: vi.fn() };
      const release = registerBotGroupComposer('g1', busy);
      expect(busy.notifyFailed).not.toHaveBeenCalled();
      expect(getBotGroupOutbox('g1')).toHaveLength(1);
      release();
      const empty = { restore: vi.fn(() => true), notifyFailed: vi.fn() };
      registerBotGroupComposer('g1', empty);
      expect(empty.restore).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ clientId: 'c1' }) }));
      expect(empty.notifyFailed).toHaveBeenCalledWith('bots.groupChat.errors.mentionUnavailable');
      expect(getBotGroupOutbox('g1')).toEqual([]);
    });
  });

  describe('staged files of messages that never went out', () => {
    const staged = (id: string) =>
      ({ id, name: `${id}.txt`, path: `/staged/${id}.bin`, size: 1, category: 'text', mimeType: 'text/plain', type: 'file' }) as unknown as AttachedFile;
    const released = () => mocks.cleanupStaged.mock.calls.map(([files]) => (files as AttachedFile[]).map((file) => file.id).join(','));

    it('on an account switch: releases queued and failed sends, settles the one in flight by its answer', async () => {
      const inFlight = deferred();
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm-sent' })
        .mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' })
        .mockReturnValueOnce(inFlight.promise);
      enqueueBotGroupSend(draft({ clientId: 'sent' }, { files: [staged('sent')] }));
      enqueueBotGroupSend(draft({ clientId: 'failed' }, { files: [staged('failed')] }));
      enqueueBotGroupSend(draft({ clientId: 'flying' }, { files: [staged('flying')] }));
      enqueueBotGroupSend(draft({ clientId: 'queued' }, { files: [staged('queued')] }));
      await flush();
      expect(mocks.send).toHaveBeenCalledTimes(3);

      mocks.owner = 2;
      expect(getBotGroupOutbox('g1')).toEqual([]);
      expect(released().sort()).toEqual(['failed', 'queued']);
      inFlight.resolve({ ok: true, messageId: 'm-late' });
      await flush();
      expect(mocks.send).toHaveBeenCalledTimes(3);
      expect(released().sort()).toEqual(['failed', 'queued']);
    });

    it('on an account switch: releases an in-flight send that did not go out, and one still burning in', async () => {
      const inFlight = deferred();
      let finishBurn!: (files: AttachedFile[]) => void;
      mocks.send.mockReturnValueOnce(inFlight.promise);
      enqueueBotGroupSend(draft({ groupId: 'g1', clientId: 'flying' }, { files: [staged('flying')] }));
      const drawn = { ...staged('drawn'), category: 'image', annotationStrokes: [{ points: [{ x: 1, y: 1 }] }] } as unknown as AttachedFile;
      mocks.materialize.mockImplementationOnce(() => new Promise((resolve) => { finishBurn = resolve; }));
      enqueueBotGroupSend(draft({ groupId: 'g2', clientId: 'burning' }, { files: [drawn] }));
      await flush();
      mocks.owner = 2;
      getBotGroupOutbox('g1');
      inFlight.resolve({ ok: false, errorCode: 'INTERNAL', message: '' });
      finishBurn([drawn]);
      await flush();
      expect(released().sort()).toEqual(['drawn', 'flying']);
      expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    it('on an account switch with no group open: a queued send settles the outbox when its turn comes', async () => {
      const inFlight = deferred();
      mocks.send.mockReturnValueOnce(inFlight.promise);
      const shot = { ...staged('queued'), category: 'image', url: 'cindy-media://blobs/queued.png' } as unknown as AttachedFile;
      enqueueBotGroupSend(draft({ clientId: 'flying' }));
      enqueueBotGroupSend(draft({ clientId: 'queued' }, { files: [shot] }));
      await flush();
      expect(mocks.protectedUrls).toEqual(['cindy-media://blobs/queued.png']);
      mocks.owner = 2;
      inFlight.resolve({ ok: true, messageId: 'm-late' });
      await flush();
      expect(mocks.protectedUrls).toEqual([]);
      expect(released()).toEqual(['queued']);
      expect(mocks.send).toHaveBeenCalledTimes(1);
    });

    const goneGroup = () => {
      mocks.getBotGroup.mockImplementation(async (groupId: string) =>
        groupId === 'gone' ? { ok: false, errorCode: 'NOT_FOUND', message: '' } : { ok: true, group: {} });
      listGroups(['unrelated']);
    };

    it('discards a group that left the list once a read confirms it is gone; unsubmitted files go at once', async () => {
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      enqueueBotGroupSend(draft({ groupId: 'gone', clientId: 'failed' }, { files: [staged('failed')] }));
      enqueueBotGroupSend(draft({ groupId: 'kept', clientId: 'other' }, { files: [staged('other')] }));
      await flush();
      mocks.send.mockReturnValue(new Promise(() => undefined));
      goneGroup();
      await flush();
      expect(mocks.getBotGroup.mock.calls.map(([groupId]) => groupId).sort()).toEqual(['gone', 'kept']);
      expect(getBotGroupOutbox('gone')).toEqual([]);
      expect(getBotGroupOutbox('kept')).toHaveLength(1);
      expect(released()).toEqual(['failed']);
    });

    it.each([
      ['went out', { ok: true, messageId: 'm1' }, []],
      ['was refused', { ok: false, errorCode: 'INTERNAL', message: '' }, ['flying']],
    ] as const)('A) a send already with main when its group is discarded: files stay until main answers, then kept if it %s', async (_label, answer, expected) => {
      const late = deferred();
      mocks.send.mockReturnValueOnce(late.promise);
      enqueueBotGroupSend(draft({ groupId: 'gone', clientId: 'flying' }, { files: [staged('flying')] }));
      await flush();
      expect(mocks.send).toHaveBeenCalledTimes(1);
      goneGroup();
      await flush();
      expect(getBotGroupOutbox('gone')).toEqual([]);
      expect(mocks.cleanupStaged).not.toHaveBeenCalled();
      late.resolve(answer);
      await flush();
      expect(released()).toEqual(expected);
      expect(getBotGroupOutbox('gone')).toEqual([]);
    });

    it('A) a lost answer (the call itself rejects) after its group is discarded releases the files once', async () => {
      const late = deferred();
      mocks.send.mockReturnValueOnce(late.promise);
      enqueueBotGroupSend(draft({ groupId: 'gone', clientId: 'flying' }, { files: [staged('flying')] }));
      await flush();
      goneGroup();
      await flush();
      expect(mocks.cleanupStaged).not.toHaveBeenCalled();
      late.reject(new Error('ipc closed'));
      await flush();
      expect(released()).toEqual(['flying']);
    });

    it('B) a message still burning in when its group is discarded is never sent, and its files go once', async () => {
      let finishBurn!: (files: AttachedFile[]) => void;
      const drawn = { ...staged('drawn'), category: 'image', annotationStrokes: [{ points: [{ x: 1, y: 1 }] }] } as unknown as AttachedFile;
      mocks.materialize.mockImplementationOnce(() => new Promise((resolve) => { finishBurn = resolve; }));
      enqueueBotGroupSend(draft({ groupId: 'gone', clientId: 'burning' }, { files: [drawn] }));
      await flush();
      goneGroup();
      await flush();
      expect(getBotGroupOutbox('gone')).toEqual([]);
      expect(mocks.cleanupStaged).not.toHaveBeenCalled();
      finishBurn([{ ...drawn, annotated: true } as AttachedFile]);
      await flush();
      expect(mocks.send).not.toHaveBeenCalled();
      expect(released()).toEqual(['drawn']);
    });

    describe('a read that is not definite', () => {
      const failOne = async () => {
        mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
        enqueueBotGroupSend(draft({ groupId: 'g1', clientId: 'failed' }, { files: [staged('failed')] }));
        await flush();
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      };
      afterEach(() => vi.useRealTimers());

      it('is retried on its own and discards once a later read says NOT_FOUND', async () => {
        await failOne();
        mocks.getBotGroup.mockRejectedValueOnce(new Error('ipc'))
          .mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' })
          .mockResolvedValueOnce({ ok: false, errorCode: 'NOT_FOUND', message: '' });
        listGroups([]);
        await vi.advanceTimersByTimeAsync(0);
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(BOT_GROUP_GONE_RETRY_MS[0]);
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(2);
        expect(getBotGroupOutbox('g1')).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(BOT_GROUP_GONE_RETRY_MS[1]);
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(3);
        expect(getBotGroupOutbox('g1')).toEqual([]);
        expect(released()).toEqual(['failed']);
      });

      it('gives up after the last retry, keeping the outbox', async () => {
        await failOne();
        mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'INTERNAL', message: '' });
        listGroups([]);
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(1 + BOT_GROUP_GONE_RETRY_MS.length);
        expect(getBotGroupOutbox('g1')).toHaveLength(1);
        expect(mocks.cleanupStaged).not.toHaveBeenCalled();
      });

      it('stops once the group is listed again or reads fine', async () => {
        await failOne();
        mocks.getBotGroup.mockRejectedValueOnce(new Error('ipc'));
        listGroups([]);
        await vi.advanceTimersByTimeAsync(0);
        mocks.list = { groups: [{ id: 'g1' }], loaded: true };
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
        expect(getBotGroupOutbox('g1')).toHaveLength(1);
      });
    });

    it('keeps a group that is only missing from the list when the read fails or is not definite', async () => {
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      enqueueBotGroupSend(draft({ groupId: 'g1', clientId: 'failed' }, { files: [staged('failed')] }));
      await flush();
      mocks.getBotGroup.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      listGroups([]);
      await flush();
      mocks.getBotGroup.mockRejectedValueOnce(new Error('offline'));
      listGroups([]);
      await flush();
      expect(getBotGroupOutbox('g1')).toHaveLength(1);
      expect(mocks.cleanupStaged).not.toHaveBeenCalled();
      mocks.getBotGroup.mockClear();
      listGroups(['g1']);
      await flush();
      expect(mocks.getBotGroup).not.toHaveBeenCalled();
    });
  });

  describe('the same account', () => {
    const staged = (id: string) =>
      ({ id, name: `${id}.txt`, path: `/staged/${id}.bin`, size: 1, category: 'text', mimeType: 'text/plain', type: 'file' }) as unknown as AttachedFile;

    it('keeps queued, failed and in-flight messages through a same-owner generation repair and a passing null', async () => {
      const inFlight = deferred();
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' }).mockReturnValueOnce(inFlight.promise);
      enqueueBotGroupSend(draft({ clientId: 'failed' }, { files: [staged('failed')] }));
      enqueueBotGroupSend(draft({ clientId: 'flying' }, { files: [staged('flying')] }));
      enqueueBotGroupSend(draft({ clientId: 'queued' }, { files: [staged('queued')] }));
      await flush();
      mocks.generation += 1;
      expect(getBotGroupOutbox('g1').map((entry) => entry.input.clientId)).toEqual(['failed', 'flying', 'queued']);
      mocks.owner = null;
      expect(getBotGroupOutbox('g1')).toHaveLength(3);
      inFlight.resolve({ ok: true, messageId: 'm-flying' });
      mocks.owner = 1;
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm-queued' });
      await flush();
      expect(getBotGroupOutbox('g1').map((entry) => `${entry.input.clientId}:${entry.status}`)).toEqual([
        'failed:failed', 'flying:sent', 'queued:sent',
      ]);
      expect(mocks.cleanupStaged).not.toHaveBeenCalled();
    });

    it('still clears for a different account, even after a null in between', async () => {
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      enqueueBotGroupSend(draft({ clientId: 'failed' }, { files: [staged('failed')] }));
      await flush();
      mocks.owner = null;
      expect(getBotGroupOutbox('g1')).toHaveLength(1);
      mocks.owner = 2;
      expect(getBotGroupOutbox('g1')).toEqual([]);
      expect(mocks.cleanupStaged).toHaveBeenCalledWith([staged('failed')]);
    });
  });

  describe('previews of confirmed messages', () => {
    const image = (id: string) =>
      ({ id, name: `${id}.png`, path: `/tmp/${id}.png`, size: 1, category: 'image', mimeType: 'image/png', type: 'image', url: `cindy-media://blobs/${id}.png` }) as unknown as AttachedFile;
    const loading = (messageId: string, name: string) => msg({ id: messageId, sequence: 1, attachments: [
      { id: `media-${messageId}`, name, category: 'image', mimeType: 'image/png', size: 1, url: null, path: null },
    ] });

    it('are not listed for storage cleanup protection: main pinned them when the message was sent', async () => {
      mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm1' });
      enqueueBotGroupSend(draft({ text: '' }, { files: [image('a')] }));
      await flush();
      noteBotGroupTimeline('g1', [loading('m1', 'a.png')], beginBotGroupTimelineRead());
      expect(getBotGroupOutboxPreviews('g1').size).toBe(1);
      expect(mocks.protectedUrls).toEqual([]);
    });

    it('are never evicted while their server copies are not usable, however many there are', async () => {
      const count = 40;
      for (let i = 0; i < count; i += 1) mocks.send.mockResolvedValueOnce({ ok: true, messageId: `m${i}` });
      for (let i = 0; i < count; i += 1) enqueueBotGroupSend(draft({ clientId: `c${i}`, text: '' }, { files: [image(`p${i}`)] }));
      await flush();
      noteBotGroupTimeline('g1', Array.from({ length: count }, (_, i) => ({ ...loading(`m${i}`, `p${i}.png`), sequence: i + 1 })), beginBotGroupTimelineRead());
      expect(getBotGroupOutboxPreviews('g1').size).toBe(count);
      expect(getBotGroupOutbox('g1')).toEqual([]);
    });

    it('a gone-check read that spans an owner change is no answer; a later read under a stable owner decides', async () => {
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
      enqueueBotGroupSend(draft({ clientId: 'failed' }, { files: [image('kept')] }));
      await flush();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        let answer!: (value: unknown) => void;
        mocks.getBotGroup.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }))
          .mockResolvedValueOnce({ ok: false, errorCode: 'NOT_FOUND', message: '' });
        listGroups([]);
        await vi.advanceTimersByTimeAsync(0);
        mocks.generation += 1;
        answer({ ok: false, errorCode: 'NOT_FOUND', message: '' });
        await vi.advanceTimersByTimeAsync(0);
        expect(getBotGroupOutbox('g1')).toHaveLength(1);
        expect(mocks.cleanupStaged).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(BOT_GROUP_GONE_RETRY_MS[0]);
        expect(getBotGroupOutbox('g1')).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

function coordinatedBridge(retain: (entry: unknown) => Promise<() => Promise<void>> = async () => async () => {},
  publish?: (event: BotGroupOutboxChanged) => void) {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-outbox-bridge-'));
  tempRoots.push(root);
  const owner = () => ({ dataOwnerId: mocks.owner === null ? null : `account-${mocks.owner}`, generation: mocks.generation });
  const main = createBotGroupOutboxStorage({ currentOwner: owner, boundaryPending: () => mocks.owner === null,
    ownerRoot: () => path.join(root, String(mocks.owner)), retain: entry => retain(entry), release: async () => {}, publish });
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  mocks.storage = request => main.access(request);
  mocks.command = request => main.command(sender, request);
  mocks.mainSend = (input, execution) => main.send(sender, input, execution, mocks.send);
  return { main, sender, owner, snapshot: () => main.command(sender, { action: 'snapshot', owner: owner() }) };
}

it('opens a parent-adopted row without claiming or sending until the user retries', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  const home = mkdtempSync(path.join(tmpdir(), 'outbox-adopted-'));
  tempRoots.push(home);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const ports = { currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => home,
    retain: async () => async () => {}, release: async () => {} };
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const embedded = createBotGroupOutboxStorage(ports);
  const stored = (clientId: string): BotGroupOutboxStoredEntry => ({
    ...draft({ clientId }), status: 'sending', attachments: [], createdAt: 1, after: 0,
  });
  await embedded.access({ action: 'put', owner, entry: stored('adopted') });
  const { entries: [adopted] } = await embedded.command(sender, { action: 'snapshot', owner });
  expect(adopted).toMatchObject({ coordinated: true });
  expect(adopted?.enqueueOperationId).toBeUndefined();
  await embedded.access({ action: 'put', owner, entry: { ...stored('broken'), status: 'failed', retryable: false } });

  const host = createBotGroupOutboxStorage({ ...ports, legacyPolicy: 'preserve' });
  const command = vi.fn((request: BotGroupOutboxCommandRequest) => host.command(sender, request));
  mocks.command = command;
  mocks.storage = request => host.access(request);
  mocks.mainSend = (input, execution) => host.send(sender, input, execution, mocks.send);
  mocks.send.mockResolvedValue({ ok: true, messageId: 'receipt' });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  const stop = startBotGroupOutbox();
  try {
    await vi.waitFor(() => expect(getBotGroupOutbox('g1')).toHaveLength(2));
    expect(command.mock.calls.map(([request]) => request.action)).toEqual(['snapshot']);
    expect(mocks.send).not.toHaveBeenCalled();

    await enqueueBotGroupSend(draft({ clientId: 'later' }));
    await vi.waitFor(() => expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['later']));
    const restore = vi.fn(() => true);
    const stopComposer = registerBotGroupComposer('g1', { restore, notifyFailed: () => {} });
    try {
      expect(await editBotGroupSend('g1', 'broken')).toBe(true);
      expect(restore).toHaveBeenCalledWith(expect.objectContaining({ input: expect.objectContaining({ clientId: 'broken' }) }));
      const broken = getBotGroupOutbox('g1').find(entry => entry.input.clientId === 'broken')!;
      await discardFailedBotGroupSend(broken, owner);
      expect(getBotGroupOutbox('g1').some(entry => entry.input.clientId === 'broken')).toBe(false);
    } finally { stopComposer(); }

    retryBotGroupSend('g1', 'adopted');
    await vi.waitFor(() => expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['later', 'adopted']));
    expect(command.mock.calls.filter(([request]) => request.action === 'enqueue')).toHaveLength(2);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it('keeps a submitted failure idle on mount and sends exactly once after manual retry', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  const home = mkdtempSync(path.join(tmpdir(), 'outbox-failed-submission-'));
  tempRoots.push(home);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const ports = { currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => home,
    retain: async () => async () => {}, release: async () => {} };
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const embedded = createBotGroupOutboxStorage(ports);
  for (const [clientId, retryable] of [['retryable', true], ['permanent', false]] as const) {
    const { entry } = await embedded.command(sender, {
      owner, action: 'enqueue', enqueueOperationId: clientId,
      entry: { ...draft({ clientId }), status: 'sending', attachments: [], createdAt: 1, after: 0 },
    });
    const { execution } = await embedded.command(sender, {
      owner, action: 'claim', groupId: 'g1', clientId, entryRevision: entry?.entryRevision,
    });
    await embedded.command(sender, { owner, action: 'fail', execution: execution!, retryable, errorKey: 'fixture' });
  }
  const host = createBotGroupOutboxStorage({ ...ports, legacyPolicy: 'preserve' });
  const command = vi.fn((request: BotGroupOutboxCommandRequest) => host.command(sender, request));
  mocks.command = command;
  mocks.storage = request => host.access(request);
  mocks.mainSend = (input, execution) => host.send(sender, input, execution, mocks.send);
  mocks.send.mockResolvedValue({ ok: true, messageId: 'receipt' });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  const stop = startBotGroupOutbox();
  try {
    await vi.waitFor(() => expect(getBotGroupOutbox('g1')).toHaveLength(2));
    expect(command.mock.calls.map(([request]) => request.action)).toEqual(['snapshot']);
    expect(mocks.send).not.toHaveBeenCalled();
    await enqueueBotGroupSend(draft({ clientId: 'next' }));
    await vi.waitFor(() => expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['next']));
    const permanent = getBotGroupOutbox('g1').find(entry => entry.input.clientId === 'permanent')!;
    await discardFailedBotGroupSend(permanent, owner);
    retryBotGroupSend('g1', 'retryable');
    await vi.waitFor(() => expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['next', 'retryable']));
    expect(command.mock.calls.map(([request]) => request.action)).toContain('retry');
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it('keeps a legacy row visible when explicit retry enqueue fails without advancing Host revision', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  const home = mkdtempSync(path.join(tmpdir(), 'outbox-legacy-retry-fail-'));
  tempRoots.push(home);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const ports = { currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => home,
    retain: async () => async () => {}, release: async () => {} };
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const embedded = createBotGroupOutboxStorage(ports);
  await embedded.access({
    action: 'put', owner,
    entry: { ...draft({ clientId: 'legacy-keep' }), status: 'sending', attachments: [], createdAt: 1, after: 0 },
  });
  const host = createBotGroupOutboxStorage({ ...ports, legacyPolicy: 'preserve' });
  let failEnqueue = true;
  mocks.command = vi.fn(async (request: BotGroupOutboxCommandRequest) => {
    if (request.action === 'enqueue' && failEnqueue) throw new Error('[PRECONDITION_FAILED] Profile is held');
    return host.command(sender, request);
  });
  mocks.storage = request => host.access(request);
  mocks.mainSend = (input, execution) => host.send(sender, input, execution, mocks.send);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  const stop = startBotGroupOutbox();
  try {
    await vi.waitFor(() => expect(getBotGroupOutbox('g1').map(e => e.input.clientId)).toEqual(['legacy-keep']));
    retryBotGroupSend('g1', 'legacy-keep');
    await vi.advanceTimersByTimeAsync(5_500);
    expect(getBotGroupOutbox('g1').map(e => e.input.clientId)).toEqual(['legacy-keep']);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'failed', legacyNeedsExplicitSubmit: true });
    failEnqueue = false;
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it('preserves the queue position of a legacy retry when enqueue and snapshot both fail', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  const home = mkdtempSync(path.join(tmpdir(), 'outbox-offline-retry-'));
  tempRoots.push(home);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const ports = { currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => home,
    retain: async () => async () => {}, release: async () => {} };
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const embedded = createBotGroupOutboxStorage(ports);
  for (const [ordinal, clientId] of ['first', 'later'].entries()) {
    await embedded.access({ action: 'put', owner,
      entry: { ...draft({ clientId }), status: 'sending', attachments: [], createdAt: ordinal + 1, after: 0 } });
  }
  await embedded.command(sender, { action: 'snapshot', owner });
  const host = createBotGroupOutboxStorage({ ...ports, legacyPolicy: 'preserve' });
  let offline = false;
  const command = vi.fn(async (request: BotGroupOutboxCommandRequest) => {
    if (offline) throw new Error('[NOT_CONNECTED] Host unavailable');
    return host.command(sender, request);
  });
  mocks.command = command;
  mocks.storage = request => host.access(request);
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  const stop = startBotGroupOutbox();
  try {
    await vi.waitFor(() => expect(visible('g1', [])).toEqual(['first:failed', 'later:failed']));
    command.mockClear();
    offline = true;
    retryBotGroupSend('g1', 'first');
    await vi.advanceTimersByTimeAsync(0);
    expect(command.mock.calls.map(([request]) => request.action)).toEqual(['enqueue', 'snapshot']);
    expect(visible('g1', [])).toEqual(['first:failed', 'later:failed']);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it.each(['before retry', 'after retry', 'refusal after retry'] as const)('ignores a stale Host reply %s', async (timing) => {
  vi.useFakeTimers();
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  const home = mkdtempSync(path.join(tmpdir(), 'outbox-late-reply-'));
  tempRoots.push(home);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  let boundary = false;
  let rejectConfirmation = false;
  const host = createBotGroupOutboxStorage({ currentOwner: () => owner, boundaryPending: () => boundary,
    ownerRoot: () => home, retain: async () => async () => {}, release: async () => {}, legacyPolicy: 'preserve' });
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const reply = deferred();
  const hostSent = deferred();
  const retryReply = deferred();
  const retrySend = vi.fn(() => retryReply.promise);
  let first = true;
  mocks.storage = request => host.access(request);
  mocks.command = request => host.command(sender, request);
  mocks.mainSend = async (input, execution) => {
    if (!first) return host.send(sender, input, execution, retrySend);
    first = false;
    const result = await host.send(sender, input, execution, {
      send: async (_saved, authority) => {
        authority.acknowledge('late-receipt', () => {
          if (!rejectConfirmation) throw new Error('DEFERRED');
          return false;
        });
        boundary = true;
        return { ok: true, messageId: 'late-receipt' };
      },
    });
    hostSent.resolve(result);
    return reply.promise;
  };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  const stop = startBotGroupOutbox();
  try {
    await enqueueBotGroupSend(draft());
    const result = await hostSent.promise;
    expect(result).toEqual({ ok: true, messageId: 'late-receipt' });
    boundary = false;
    rejectConfirmation = true;
    await host.recoverReceipts();
    events.dispatchEvent(new Event('focus'));
    const unconfirmed = { status: 'failed', errorKey: 'newChat.remoteOutbox.deliveryUnconfirmed', retryable: true };
    await vi.waitFor(() => expect(getBotGroupOutbox('g1')[0]).toMatchObject(unconfirmed));
    if (timing !== 'before retry') {
      retryBotGroupSend('g1', 'c1');
      await vi.waitFor(() => expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sending' }));
      expect(retrySend).not.toHaveBeenCalled();
    }
    reply.resolve(timing === 'refusal after retry'
      ? { ok: false, errorCode: 'QUOTE_UNAVAILABLE', message: '' } : result);
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupOutboxClaims('g1')).not.toContain('late-receipt');

    if (timing === 'before retry') {
      await vi.advanceTimersByTimeAsync(5_000);
      expect(getBotGroupOutbox('g1')[0]).toMatchObject(unconfirmed);
      expect(retrySend).not.toHaveBeenCalled();
    } else {
      expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sending' });
      await vi.waitFor(() => expect(retrySend).toHaveBeenCalledTimes(1));
      retryReply.resolve({ ok: true, messageId: 'retry-receipt' });
      await vi.waitFor(() => expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sent', messageId: 'retry-receipt' }));
    }
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it.each(['rejected receipt', 'unknown outcome'] as const)('does not auto-retry a Host %s in embedded mode', async (kind) => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  const home = mkdtempSync(path.join(tmpdir(), 'outbox-unconfirmed-handoff-'));
  tempRoots.push(home);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const ports = { currentOwner: () => owner, boundaryPending: () => false, ownerRoot: () => home,
    retain: async () => async () => {}, release: async () => {} };
  const host = createBotGroupOutboxStorage({ ...ports, legacyPolicy: 'preserve' });
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
  const { entry } = await host.command(sender, { action: 'enqueue', owner, enqueueOperationId: 'c1',
    entry: { ...draft(), status: 'sending', attachments: [], createdAt: 1, after: 0 } });
  const { execution } = await host.command(sender, { action: 'claim', owner, groupId: 'g1', clientId: 'c1' });
  await expect(host.send(sender, entry!.input, execution, {
    send: async (_input, authority) => {
      if (kind === 'unknown outcome') throwIpcError('RESULT_UNKNOWN', 'Delivery result unavailable');
      authority.acknowledge('rejected-id', () => false);
      return { ok: true, messageId: 'rejected-id' };
    },
  })).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });

  const embedded = createBotGroupOutboxStorage(ports);
  mocks.storage = request => embedded.access(request);
  mocks.command = request => embedded.command(sender, request);
  mocks.mainSend = (input, exec) => embedded.send(sender, input, exec, mocks.send);
  mocks.send.mockImplementation(async input => ({ ok: true, messageId: `sent-${input.clientId}` }));
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  const stop = startBotGroupOutbox();
  try {
    await vi.waitFor(() => expect(getBotGroupOutbox('g1')).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'failed', retryable: true,
      errorKey: 'newChat.remoteOutbox.deliveryUnconfirmed' });
    expect(mocks.send).not.toHaveBeenCalled();

    await enqueueBotGroupSend(draft({ clientId: 'later' }));
    await vi.waitFor(() => expect(visible('g1', [])).toEqual(['c1:failed', 'later:sent']));
    retryBotGroupSend('g1', 'c1');
    await vi.waitFor(() => expect(visible('g1', [])).toEqual(['c1:sent', 'later:sent']));
    expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['later', 'c1']);
  } finally {
    stop();
    vi.unstubAllGlobals();
  }
});

it('keeps a single optimistic message during a 429 cooldown and hands it off to the one server echo', async () => {
  vi.useFakeTimers();
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  let deliver: ((event: BotGroupOutboxChanged) => void) | undefined;
  mocks.onOutboxChanged = callback => { deliver = callback; return () => { deliver = undefined; }; };
  const bridge = coordinatedBridge(undefined, event => deliver?.(event));
  await bridge.snapshot();
  const retryAt = Date.now() + 7_300;
  const input = draft();
  const receipt = deferred();
  const targetSend = vi.fn<() => Promise<BotGroupSendResult>>()
    .mockResolvedValueOnce({ ok: false, errorCode: 'SERVICE_ERROR', message: 'limited', retryAt, postRateLimited: true })
    .mockReturnValueOnce(receipt.promise);
  mocks.send.mockImplementation(async entry => entry.groupId === 'slow-group'
    ? { ok: true, messageId: 'slow-receipt' } : targetSend());
  const targetCalls = () => mocks.send.mock.calls.filter(([entry]) => entry.groupId === 'g1');
  const emptyTimeline = { ok: true, group: { messages: [] } };
  let finishRead!: (timeline: typeof emptyTimeline) => void;
  const slowRead = new Promise<typeof emptyTimeline>(resolve => { finishRead = resolve; });
  mocks.getBotGroup.mockImplementation(groupId => groupId === 'slow-group' ? slowRead : Promise.resolve(emptyTimeline));
  const stop = startBotGroupOutbox();
  try {
    await enqueueBotGroupSend(draft({ groupId: 'slow-group', clientId: 'slow' }));
    await vi.advanceTimersByTimeAsync(0);
    events.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.getBotGroup).toHaveBeenCalledWith('slow-group');

    await enqueueBotGroupSend(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(targetCalls()).toEqual([[input.input]]);
    expect(visible('g1', [])).toEqual(['c1:sending']);
    expect((await bridge.snapshot()).entries.find(row => row.input.groupId === 'g1')).toMatchObject({ status: 'sending', retryAt });

    events.dispatchEvent(new Event('focus'));
    deliver?.(await bridge.snapshot());
    noteBotGroupTimeline('g1', [], beginBotGroupTimelineRead());
    retryBotGroupSend('g1', 'c1');
    await vi.advanceTimersByTimeAsync(7_299);
    expect(targetCalls()).toEqual([[input.input]]);
    expect(visible('g1', [])).toEqual(['c1:sending']);

    await vi.advanceTimersByTimeAsync(1);
    expect(targetCalls()).toEqual([[input.input], [input.input]]);
    events.dispatchEvent(new Event('online'));
    deliver?.(await bridge.snapshot());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(targetCalls()).toHaveLength(2);
    expect(visible('g1', [])).toEqual(['c1:sending']);

    receipt.resolve({ ok: true, messageId: 'server-c1' });
    await vi.advanceTimersByTimeAsync(0);
    expect(visible('g1', [])).toEqual(['c1:sent']);
    const echo = msg({ id: 'server-c1', sequence: 1, isSelf: true });
    expect(project('g1', [echo])).toMatchObject({ pending: [], replacements: new Map([['server-c1', 'c1']]) });
    noteBotGroupTimeline('g1', [echo], beginBotGroupTimelineRead());
    await vi.advanceTimersByTimeAsync(5_000);
    expect(targetCalls()).toHaveLength(2);
  } finally {
    stop(); finishRead(emptyTimeline); vi.unstubAllGlobals(); vi.useRealTimers();
  }
});

it.each([
  ['group', 'INVALID_PARAMS', false],
  ['group', 'MENTION_UNAVAILABLE', false],
  ['group', 'QUOTE_UNAVAILABLE', false],
  ['group', 'TOPIC_LOCKED', false],
  ['group', 'INVALID_PARAMS', true],
  ['direct', 'INVALID_PARAMS', false],
] as const)(
  'resumes queued %s texts after restart without retrying a %s rejection (attachment=%s)',
  async (kind, errorCode, withFile) => {
    vi.useFakeTimers();
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-group-text-'));
    tempRoots.push(root);
    const owner = { dataOwnerId: 'account-1', generation: 0 };
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const open = () => createBotGroupOutboxStorage({ currentOwner: () => owner, boundaryPending: () => false,
      ownerRoot: () => root, retain: async () => async () => {}, release: async () => {} });
    let main = open();
    mocks.storage = request => main.access(request);
    mocks.command = request => main.command(sender, request);
    mocks.mainSend = (input, execution) => main.send(sender, input, execution, mocks.send);
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    mocks.send.mockResolvedValueOnce({ ok: false, errorCode, message: 'refused' })
      .mockImplementation(async input => ({ ok: true, messageId: input.clientId }));
    const conversation = kind === 'direct' ? { conversationKind: kind } : {};
    const files = withFile ? [{ id: 'file', name: 'a.png', url: 'cindy-media://blobs/a.png' } as AttachedFile] : [];
    await enqueueBotGroupSend(draft({ ...conversation, clientId: 'rejected-text' }, { files }));
    await vi.waitFor(() => expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'failed', retryable: false }));
    for (const clientId of ['first-text', 'second-text']) {
      await main.command(sender, { action: 'enqueue', owner, enqueueOperationId: clientId,
        entry: { ...draft({ ...conversation, clientId }), createdAt: 1, status: 'sending', attachments: [], after: 0 } });
    }
    resetBotGroupOutboxForTests();
    main = open();
    await main.command(sender, { action: 'snapshot', owner });
    vi.stubGlobal('window', new EventTarget());
    const stop = startBotGroupOutbox();
    try {
      await enqueueBotGroupSend(draft({ ...conversation, groupId: 'g2', clientId: 'control-text' }));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(visible('g2', [])).toEqual(['control-text:sent']);
      expect(visible('g1', [])).toEqual(['rejected-text:failed', 'first-text:sent', 'second-text:sent']);
      expect(mocks.send.mock.calls.filter(([input]) => input.groupId === 'g1').map(([input]) => input.clientId))
        .toEqual(['rejected-text', 'first-text', 'second-text']);
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  },
);

it.each(['group', 'direct'] as const)('durably restores %s sends and reconciles both receipt pages without deleting pending entries', async kind => {
  vi.useFakeTimers();
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-renderer-outbox-'));
  tempRoots.push(root);
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const makeMain = () => createBotGroupOutboxStorage({ currentOwner: () => owner, boundaryPending: () => false,
    ownerRoot: () => root, retain: async () => async () => {}, release: async () => {} });
  let main = makeMain();
  const saved = async () => (await main.command(sender, { action: 'snapshot', owner })).entries;
  mocks.storage = request => main.access(request);
  mocks.command = request => main.command(sender, request);
  mocks.mainSend = (input, execution) => main.send(sender, input, execution, mocks.send);
  mocks.send.mockRejectedValueOnce(new Error('offline'));
  const conversation = kind === 'direct' ? { conversationKind: 'direct' as const } : {};
  await enqueueBotGroupSend(draft({ clientId: 'first', ...conversation }));
  await enqueueBotGroupSend(draft({ clientId: 'second', ...conversation }));
  await vi.advanceTimersByTimeAsync(0);
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(await saved()).toHaveLength(2);
  resetBotGroupOutboxForTests();
  main = makeMain();
  await saved();
  mocks.send.mockImplementation(async input => ({ ok: true, messageId: `server-${input.clientId}` }));
  mocks.getBotGroup.mockImplementation(async (_id, options) => kind === 'direct' && options?.conversationKind !== 'direct'
    ? { ok: false, errorCode: 'NOT_FOUND' } : { ok: true, group: { messages: [] } });
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  const stop = startBotGroupOutbox();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['first', 'first', 'second']);
    expect(getBotGroupOutbox('g1').map(row => row.status)).toEqual(['sent', 'sent']);
    listGroups([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupOutbox('g1')).toHaveLength(2);
    noteBotGroupTimeline('g1', [msg({ id: 'unrelated', sequence: 20 })], beginBotGroupTimelineRead());
    expect(await saved()).toHaveLength(2);
    mocks.getBotGroup.mockImplementation(async (_id, options) => kind === 'direct' && options?.conversationKind !== 'direct'
      ? { ok: false, errorCode: 'NOT_FOUND' } : ({ ok: true, group: options?.beforeSequence === 20 && kind === 'group'
      ? { messages: [], hasMoreBefore: true, pageOldestSequence: 10 }
      : options?.beforeSequence
        ? { messages: [msg({ id: 'server-first', sequence: 1 }), msg({ id: 'server-second', sequence: 2 })], hasMoreBefore: false }
        : { messages: [msg({ id: 'newer', sequence: 20 })], hasMoreBefore: true } }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.getBotGroup).toHaveBeenCalledWith('g1', { beforeSequence: 20, ...conversation });
    if (kind === 'group') expect(mocks.getBotGroup).toHaveBeenCalledWith('g1', { beforeSequence: 10 });
    expect(await saved()).toHaveLength(0);
  } finally { stop(); vi.unstubAllGlobals(); vi.useRealTimers(); rmSync(root, { recursive: true, force: true }); }
});

it('does not recover through uncoordinated whole-row writes when the command bridge is missing', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('window', new EventTarget());
  mocks.storage = vi.fn(async () => [{ ...draft(), createdAt: 1, status: 'sending' as const, after: 0, attachments: [] }]);
  mocks.send.mockResolvedValue({ ok: true, messageId: 'm1' });
  const stop = startBotGroupOutbox();
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.storage).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
    await expect(enqueueBotGroupSend(draft({ clientId: 'new' }))).rejects.toThrow('OUTBOX_COORDINATION_UNAVAILABLE');
  } finally { stop(); vi.unstubAllGlobals(); }
});

it('rejects a failed durable enqueue instead of sending or deleting another saved snapshot', async () => {
  const bridge = coordinatedBridge();
  await bridge.snapshot();
  vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => { throw new Error('ENOSPC'); });
  await expect(enqueueBotGroupSend(draft())).rejects.toThrow('OUTBOX_STORAGE_FAILED');
  expect((await bridge.snapshot()).entries).toEqual([]);
  expect(mocks.send).not.toHaveBeenCalled();
  expect(mocks.materialize).not.toHaveBeenCalled();
  expect(mocks.cleanupStaged).not.toHaveBeenCalled();
});

it('retries caching a clipboard image before admitting a group send', async () => {
  const bridge = coordinatedBridge();
  const url = 'cindy-media://blobs/recovered.png';
  const cacheImageFromBuffer = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValueOnce({ url });
  vi.stubGlobal('window', Object.assign(new EventTarget(), { electronAPI: { cacheImageFromBuffer } }));
  try {
    mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'm-clip' });
    const file: AttachedFile = { id: 'clip', name: 'clip.png', path: 'clipboard://paste-1', ext: '.png',
      size: 4, category: 'image', mimeType: 'image/png', base64: 'iVBORw==' };
    await enqueueBotGroupSend(draft({ text: '' }, { files: [file] }));
    await vi.waitFor(() => expect(getBotGroupOutbox('g1')[0]).toMatchObject({
      status: 'failed', retryable: true, attachments: [{ path: null, url: null }],
    }));
    expect(mocks.send).not.toHaveBeenCalled();
    retryBotGroupSend('g1', 'c1');
    await vi.waitFor(async () => expect((await bridge.snapshot()).entries[0]).toMatchObject({ status: 'sent' }));
    expect(cacheImageFromBuffer).toHaveBeenCalledTimes(2);
    expect(cacheImageFromBuffer).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 'bot-group:g1', buffer: new Uint8Array([137, 80, 78, 71]),
    }));
    expect(mocks.send).toHaveBeenCalledOnce();
    const sent = mocks.send.mock.calls[0]![0].attachments?.[0];
    expect(sent).toMatchObject({ url });
    expect(sent).not.toHaveProperty('base64');
  } finally {
    vi.unstubAllGlobals();
  }
});

it('keeps the existing attachment serializer shape through Main claim, prepared save and real send admission', async () => {
  const bridge = coordinatedBridge();
  mocks.send.mockResolvedValueOnce({ ok: true, messageId: 'image-message' });
  const file = { id: 'image-id', name: 'marked.png', path: '/staged/marked.png', ext: '.png', size: 12,
    category: 'image', mimeType: 'image/png', type: 'image', url: 'cindy-media://blobs/marked.png', baseAnnotated: true } as AttachedFile;
  await enqueueBotGroupSend(draft({ text: '看标注' }, { files: [file] }));
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(1));
  expect(mocks.send.mock.calls[0]![0].attachments).toEqual([{ id: 'image-id', name: 'marked.png',
    originalName: 'marked.png', path: '/staged/marked.png', ext: '.png', size: 12,
    category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/marked.png', annotated: true }]);
  await flush();
  expect((await bridge.snapshot()).entries[0]).toMatchObject({ status: 'sent', messageId: 'image-message' });
});

it('does not treat an arbitrary resolved enqueue response as accepted', async () => {
  mocks.command = async request => ({ ok: true, owner: request.owner, instanceId: 'main', revision: 0, entries: [] });
  await expect(enqueueBotGroupSend(draft())).rejects.toThrow('OUTBOX_ENQUEUE_NOT_ACCEPTED');
  expect(mocks.send).not.toHaveBeenCalled();
});

it('queries an accepted operation after a lost enqueue reply, without appending or sending a second copy', async () => {
  const bridge = coordinatedBridge();
  const realCommand = mocks.command!;
  let lose = true;
  mocks.command = async request => {
    const result = await realCommand(request);
    if (request.action === 'enqueue' && lose) { lose = false; throw new Error('reply lost'); }
    return result;
  };
  mocks.send.mockResolvedValue({ ok: true, messageId: 'm1' });
  const message = draft({}, { enqueueOperationId: 'stable-operation' });
  await expect(enqueueBotGroupSend(message)).rejects.toThrow('reply lost');
  expect((await bridge.snapshot()).entries).toHaveLength(1);
  await enqueueBotGroupSend(message);
  await flush();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect((await bridge.snapshot()).entries).toEqual([expect.objectContaining({ status: 'sent', queueOrdinal: 1 })]);
});

it('retries an unknown edit commit with the same operation while invalidation and snapshot replies are unavailable', async () => {
  const bridge = coordinatedBridge();
  mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
  await enqueueBotGroupSend(draft()); await flush();
  const realCommand = mocks.command!;
  const operations: string[] = [];
  mocks.command = async request => {
    if (request.action === 'snapshot') throw new Error('snapshot unavailable');
    const result = await realCommand(request);
    if (request.action === 'edit') {
      operations.push(request.operationId);
      if (operations.length === 1) throw new Error('edit reply lost');
    }
    return result;
  };
  const restore = vi.fn(() => true);
  registerBotGroupComposer('g1', { restore, prepareRestore: () => () => true, notifyFailed: vi.fn() });
  await expect(editBotGroupSend('g1', 'c1')).rejects.toThrow('edit reply lost');
  expect(restore).not.toHaveBeenCalled();
  expect(await editBotGroupSend('g1', 'c1')).toBe(true);
  expect(operations).toHaveLength(2); expect(operations[1]).toBe(operations[0]);
  expect(restore).toHaveBeenCalledOnce();
  expect((await bridge.snapshot()).entries[0]).toMatchObject({ editHold: { operationId: operations[0] }, retryable: false });
  expect(mocks.send).toHaveBeenCalledTimes(1);
});

it('never restores text or resumes a frozen send when durable edit fails, including a later retry tick', async () => {
  const bridge = coordinatedBridge();
  mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
  await enqueueBotGroupSend(draft());
  await flush();
  const restore = vi.fn(() => true);
  registerBotGroupComposer('g1', { restore, prepareRestore: () => () => true, notifyFailed: vi.fn() });
  vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => { throw new Error('ENOSPC'); });
  await expect(editBotGroupSend('g1', 'c1')).rejects.toThrow('OUTBOX_STORAGE_FAILED');
  expect(restore).not.toHaveBeenCalled();
  retryBotGroupSend('g1', 'c1');
  await flush();
  const held = (await bridge.snapshot()).entries[0]!;
  expect(held).toMatchObject({ status: 'failed', retryable: false, editHold: expect.any(Object), draft: '你好' });
  expect(mocks.send).toHaveBeenCalledTimes(1);
  expect(restore).not.toHaveBeenCalled();
});

it('keeps a durable hold rather than overwriting an input changed while edit was committing', async () => {
  let block = false;
  let entered!: () => void;
  let finish!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const saved = new Promise<void>(resolve => { finish = resolve; });
  const bridge = coordinatedBridge(async () => {
    if (block) { entered(); await saved; }
    return async () => {};
  });
  mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
  await enqueueBotGroupSend(draft());
  await flush();
  let inputRevision = 1;
  const restore = vi.fn(() => true);
  registerBotGroupComposer('g1', { restore, notifyFailed: vi.fn(), prepareRestore: () => {
    const revision = inputRevision; return () => revision === inputRevision;
  } });
  block = true;
  const editing = editBotGroupSend('g1', 'c1');
  await started;
  inputRevision += 1;
  finish();
  expect(await editing).toBe(false);
  expect(restore).not.toHaveBeenCalled();
  expect((await bridge.snapshot()).entries[0]).toMatchObject({ editHold: expect.any(Object), retryable: false });
});

it('preserves the losing edit snapshot and source when another window consumes the same hold', async () => {
  const bridge = coordinatedBridge();
  mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'INTERNAL', message: '' });
  await enqueueBotGroupSend(draft());
  await flush();
  const restore = vi.fn(() => true);
  registerBotGroupComposer('g1', { restore, prepareRestore: () => () => true, notifyFailed: vi.fn() });
  expect(await editBotGroupSend('g1', 'c1')).toBe(true);
  const held = (await bridge.snapshot()).entries[0]!;
  const source = { groupId: 'g1', clientId: 'c1', revision: held.editHold!.revision };
  const other = Object.assign(new EventEmitter(), { isDestroyed: () => false }) as unknown as WebContents;
  const accepted = draft({ clientId: 'other', text: '另一窗口的新正文' });
  await bridge.main.command(other, { action: 'enqueue', owner: bridge.owner(),
    entry: { ...accepted, createdAt: 1, status: 'sending', attachments: [], after: 0 },
    enqueueOperationId: 'other-operation', editSource: source });
  const losing = draft({ clientId: 'mine', text: '我的未发送正文' }, { editSource: source, enqueueOperationId: 'my-operation' });
  await expect(enqueueBotGroupSend(losing)).rejects.toThrow('OUTBOX_SOURCE_CONSUMED');
  expect(losing).toMatchObject({ draft: '我的未发送正文', editSource: source, enqueueOperationId: 'my-operation' });
  expect((await bridge.snapshot()).entries.map(row => row.input.clientId)).toEqual(['other']);
  expect(mocks.cleanupStaged).not.toHaveBeenCalled();
});

it('stops background outbox polling on PERMISSION_DENIED and resumes if a later push succeeds', async () => {
  vi.useFakeTimers();
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  let deliver: ((event: BotGroupOutboxChanged) => void) | undefined;
  mocks.onOutboxChanged = callback => { deliver = callback; return () => { deliver = undefined; }; };
  let denied = true;
  const actions: string[] = [];
  mocks.command = vi.fn(async request => {
    actions.push(request.action);
    if (denied) throw new Error("Error invoking remote method 'maker:bot-group:outbox-command': Error: [PERMISSION_DENIED] 此操作仅限 Cindy 完整应用窗口");
    return { ok: true as const, owner: request.owner, instanceId: 'main', revision: 1, entries: [] };
  });
  const stop = startBotGroupOutbox();
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(actions).toEqual(['snapshot']);

    await vi.advanceTimersByTimeAsync(30_000);
    events.dispatchEvent(new Event('online'));
    events.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(actions).toEqual(['snapshot']);

    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(actions).toEqual(['snapshot']);

    const stop2 = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(actions).toEqual(['snapshot', 'snapshot']);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(actions).toEqual(['snapshot', 'snapshot']);

      denied = false;
      deliver?.({ owner: { dataOwnerId: 'account-1', generation: 0 }, instanceId: 'main', revision: 2 });
      await vi.advanceTimersByTimeAsync(0);
      expect(actions).toEqual(['snapshot', 'snapshot', 'snapshot']);

      await vi.advanceTimersByTimeAsync(5_000);
      expect(actions).toEqual(['snapshot', 'snapshot', 'snapshot', 'snapshot']);
    } finally {
      stop2();
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(actions.at(-1)).toBe('release');
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it.each([false, true])('recovers a rejected outbox snapshot when same-owner auth arrives in flight: %s', async authInFlight => {
  vi.useFakeTimers();
  let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId: string; ownerGeneration: number }) => void) | undefined;
  const events = Object.assign(new EventTarget(), { electronAPI: {
    onAuthStateChange: (callback: NonNullable<typeof authChanged>) => { authChanged = callback; },
  } });
  vi.stubGlobal('window', events);
  const bridge = coordinatedBridge();
  const command = mocks.command!;
  let rejectSnapshot!: (error: Error) => void;
  const snapshot = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSnapshot = reject; }))
    .mockImplementation(command);
  mocks.command = request => request.action === 'snapshot' ? snapshot(request) : command(request);
  await bridge.main.command(bridge.sender, { action: 'enqueue', owner: { dataOwnerId: 'account-1', generation: 0 }, enqueueOperationId: 'queued-before-auth', entry: {
    ...draft(), createdAt: Date.now(), status: 'sending', after: 0, attachments: [],
  } });
  mocks.send.mockResolvedValue({ ok: true, messageId: 'sent-after-auth' });
  const stop = startBotGroupOutbox();
  const authenticated = { isAuthenticated: true, dataOwnerId: 'account-1', ownerGeneration: 0 };
  try {
    await vi.advanceTimersByTimeAsync(0);
    if (authInFlight) authChanged?.(authenticated);
    rejectSnapshot(new Error('AUTH_REQUIRED'));
    await vi.advanceTimersByTimeAsync(0);
    if (!authInFlight) {
      authChanged?.({ ...authenticated, ownerGeneration: 1 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(mocks.send).not.toHaveBeenCalled();
      authChanged?.(authenticated);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sent', messageId: 'sent-after-auth' });
  } finally {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('pauses background send retries and receipt reconciliation on AUTH_REQUIRED and resumes on auth restore', async () => {
  vi.useFakeTimers();
  let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void) | undefined;
  let deliver: ((event: BotGroupOutboxChanged) => void) | undefined;
  const events = new EventTarget();
  Object.defineProperty(events, 'electronAPI', {
    configurable: true,
    value: {
      onAuthStateChange: (cb: NonNullable<typeof authChanged>) => {
        authChanged = cb;
        return () => { if (authChanged === cb) authChanged = undefined; };
      },
    },
  });
  vi.stubGlobal('window', events);
  mocks.onOutboxChanged = callback => { deliver = callback; return () => { deliver = undefined; }; };
  coordinatedBridge(undefined, event => deliver?.(event));
  let sendState: 'auth-required' | 'ok' = 'auth-required';
  let getState: 'auth-required' | 'ok' = 'auth-required';
  mocks.send.mockImplementation(async (input: BotGroupSendInput): Promise<BotGroupSendResult> => {
    if (sendState === 'auth-required') return { ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' };
    return { ok: true, messageId: `m-${input.clientId}` };
  });
  mocks.getBotGroup.mockImplementation(async () => {
    if (getState === 'auth-required') return { ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' };
    return {
      ok: true,
      group: {
        messages: [{ id: 'm-c1', sequence: 1, kind: 'message', authorKind: 'user', content: '你好', attachments: [] }],
        hasMoreBefore: false,
      },
    };
  });

  const stop = startBotGroupOutbox();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await enqueueBotGroupSend(draft({ clientId: 'c1' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'failed', retryable: true });

    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);

    authChanged?.({ isAuthenticated: true, dataOwnerId: 'other-account', ownerGeneration: 0 });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);

    sendState = 'ok';
    authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-1', ownerGeneration: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sent', messageId: 'm-c1' });
    await vi.advanceTimersByTimeAsync(5_000);
    const reconcileCalls = mocks.getBotGroup.mock.calls.length;
    expect(reconcileCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(reconcileCalls);

    getState = 'ok';
    authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-1', ownerGeneration: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(reconcileCalls + 1);
    expect(getBotGroupOutbox('g1')).toEqual([]);
  } finally {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('stops verifyGroupGone retries on AUTH_REQUIRED without discarding the outbox', async () => {
  vi.useFakeTimers();
  try {
    mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' });
    mocks.getBotGroup.mockResolvedValue({ ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' });
    await enqueueBotGroupSend(draft({ clientId: 'c-auth' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(getBotGroupOutbox('g1')).toHaveLength(1);

    listGroups([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);

    for (const delay of BOT_GROUP_GONE_RETRY_MS) {
      await vi.advanceTimersByTimeAsync(delay);
    }
    expect(mocks.getBotGroup).toHaveBeenCalledTimes(1);
    expect(getBotGroupOutbox('g1')).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('resumes outbox polling on manual retry rate-limit after overlapping lifecycle unmount', async () => {
  vi.useFakeTimers();
  let deliver: ((event: BotGroupOutboxChanged) => void) | undefined;
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  mocks.onOutboxChanged = callback => { deliver = callback; return () => { deliver = undefined; }; };
  coordinatedBridge(undefined, event => deliver?.(event));
  let sendAttempt = 0;
  mocks.send.mockImplementation(async () => {
    sendAttempt += 1;
    if (sendAttempt === 1) return { ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' };
    if (sendAttempt === 2) {
      return { ok: false, errorCode: 'SERVICE_ERROR', message: 'limited', retryAt: Date.now() + 8_000, postRateLimited: true };
    }
    return { ok: true, messageId: 'm-recovered' };
  });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [], hasMoreBefore: false } });

  const stop1 = startBotGroupOutbox();
  const stop2 = startBotGroupOutbox();
  try {
    await vi.advanceTimersByTimeAsync(0);
    stop2();
    await enqueueBotGroupSend(draft({ clientId: 'c-manual' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mocks.send).toHaveBeenCalledTimes(1);

    retryBotGroupSend('g1', 'c-manual');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(7_999);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.send).toHaveBeenCalledTimes(3);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sent', messageId: 'm-recovered' });
  } finally {
    stop1();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('resumes a 429-then-AUTH_REQUIRED FIFO queue on auth recovery while honoring unexpired cooldowns', async () => {
  vi.useFakeTimers();
  let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId?: string | null; ownerGeneration?: number }) => void) | undefined;
  let deliver: ((event: BotGroupOutboxChanged) => void) | undefined;
  const events = new EventTarget();
  Object.defineProperty(events, 'electronAPI', {
    configurable: true,
    value: {
      onAuthStateChange: (cb: NonNullable<typeof authChanged>) => {
        authChanged = cb;
        return () => { if (authChanged === cb) authChanged = undefined; };
      },
    },
  });
  vi.stubGlobal('window', events);
  mocks.onOutboxChanged = callback => { deliver = callback; return () => { deliver = undefined; }; };
  coordinatedBridge(undefined, event => deliver?.(event));

  let c1Attempt = 0;
  let g2Attempt = 0;
  const sentOrder: string[] = [];
  mocks.send.mockImplementation(async (input: BotGroupSendInput): Promise<BotGroupSendResult> => {
    if (input.groupId === 'g1' && input.clientId === 'c1') {
      c1Attempt += 1;
      if (c1Attempt === 1) {
        return { ok: false, errorCode: 'SERVICE_ERROR', message: 'limited', retryAt: Date.now() + 8_000, postRateLimited: true };
      }
      if (c1Attempt === 2) {
        return { ok: false, errorCode: 'AUTH_REQUIRED', message: 'AUTH_REQUIRED' };
      }
    }
    if (input.groupId === 'g2' && input.clientId === 'g2-c1') {
      g2Attempt += 1;
      if (g2Attempt === 1) {
        return { ok: false, errorCode: 'SERVICE_ERROR', message: 'limited', retryAt: Date.now() + 12_000, postRateLimited: true };
      }
    }
    sentOrder.push(`${input.groupId}:${input.clientId}`);
    return { ok: true, messageId: `m-${input.clientId}` };
  });
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [], hasMoreBefore: false } });

  const stop = startBotGroupOutbox();
  try {
    await vi.advanceTimersByTimeAsync(0);
    await enqueueBotGroupSend(draft({ groupId: 'g1', clientId: 'c1', text: 'first' }));
    await enqueueBotGroupSend(draft({ groupId: 'g1', clientId: 'c2', text: 'second' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(c1Attempt).toBe(1);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sending' });

    await vi.advanceTimersByTimeAsync(6_000);
    await enqueueBotGroupSend(draft({ groupId: 'g2', clientId: 'g2-c1', text: 'other room' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(g2Attempt).toBe(1);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(c1Attempt).toBe(2);
    expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'failed', retryable: true });
    expect(sentOrder).toEqual([]);

    await vi.advanceTimersByTimeAsync(4_000);
    expect(c1Attempt).toBe(2);
    expect(g2Attempt).toBe(1);

    authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-1', ownerGeneration: 0 });
    await vi.advanceTimersByTimeAsync(0);
    expect(c1Attempt).toBe(3);
    expect(sentOrder).toEqual(['g1:c1', 'g1:c2']);
    expect(g2Attempt).toBe(1);

    await vi.advanceTimersByTimeAsync(5_999);
    expect(g2Attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(g2Attempt).toBe(2);
    expect(sentOrder).toEqual(['g1:c1', 'g1:c2', 'g2:g2-c1']);
  } finally {
    stop();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

describe('messages held behind a definite refusal', () => {
  const refusal = { status: 'failed', retryable: false, errorKey: 'bots.groupChat.errors.permissionDenied' };
  const stored = (clientId: string, queueOrdinal: number | undefined, patch: Record<string, unknown> = {},
    input: Partial<BotGroupOutboxSendInput> = {}): BotGroupOutboxStoredEntry => ({
    ...draft({ clientId, ...input }), createdAt: 1, after: 0, attachments: [], status: 'sending', retryable: true,
    coordinated: true, entryRevision: 1, queueOrdinal, enqueueOperationId: clientId, ...patch,
  }) as BotGroupOutboxStoredEntry;
  const direct = { conversationKind: 'direct' as const };
  const limit = { ...refusal, retryable: true, retryAt: 1, postRateLimited: true };
  const fresh = { unsubmitted: true };
  async function blocked(entries: BotGroupOutboxStoredEntry[], host = false) {
    mocks.storage = async () => entries;
    mocks.command = async request => ({ ok: true, owner: request.owner, instanceId: 'blocked-test', revision: 1, entries,
      ...(host ? { legacyNeedsExplicitSubmit: true } : {}) });
    vi.stubGlobal('window', new EventTarget());
    const stop = startBotGroupOutbox();
    try {
      await vi.waitFor(() => expect(getBotGroupOutbox('g1')).toHaveLength(entries.length));
      return [...getBotGroupOutboxBlockedIds('g1')];
    } finally { stop(); vi.unstubAllGlobals(); }
  }

  it('names only the queued followers of the refused head', async () => {
    expect(await blocked([
      stored('sent', 1, { status: 'sent', messageId: 'm' }), stored('head', 2, refusal), stored('second', 3),
      stored('later-refusal', 4, refusal), stored('third', 5),
    ])).toEqual(['second', 'third']);
  });

  it.each<[string, BotGroupOutboxStoredEntry[], boolean?]>([
    ['host queue that passes failures', [stored('head', 1, refusal), stored('next', 2)], true],
    ['edit hold', [stored('head', 1, { ...refusal, editHold: { operationId: 'edit', revision: 1 } }), stored('next', 2)]],
    ['head with retryAt', [stored('head', 1, { ...refusal, retryAt: 1 }), stored('next', 2)]],
    ['retryable rate-limited head', [stored('head', 1, { ...refusal, retryable: true, retryAt: 1 }), stored('next', 2)]],
    ['retryable head', [stored('head', 1, { ...refusal, retryable: true }), stored('next', 2)]],
    ['rate-limited head without a retry time', [stored('head', 1, { ...limit, retryAt: undefined }), stored('next', 2, fresh)]],
    ['first rate limit still waiting', [stored('head', 1, { ...limit, status: 'sending' }), stored('next', 2, fresh)]],
    ['rate-limited head with unknown result', [stored('head', 1, { ...limit, errorKey: 'newChat.remoteOutbox.deliveryUnconfirmed' }), stored('next', 2, fresh)]],
    ['rate-limited head under edit', [stored('head', 1, { ...limit, editHold: { operationId: 'edit', revision: 1 } }), stored('next', 2, fresh)]],
    ['rate-limited head on the host', [stored('head', 1, limit), stored('next', 2, fresh)], true],
    ['follower that may have been submitted', [stored('head', 1, limit), stored('next', 2)]],
    ['prepared follower behind a rate limit', [stored('head', 1, limit), stored('next', 2, { ...fresh, prepared: [] })]],
    ['direct rate-limited conversation', [stored('head', 1, limit, direct), stored('next', 2, fresh, direct)]],
    ['head without retryable', [stored('head', 1, { ...refusal, retryable: undefined }), stored('next', 2)]],
    ['head without a reason', [stored('head', 1, { ...refusal, errorKey: undefined }), stored('next', 2)]],
    ['unknown result', [stored('head', 1, { ...refusal, errorKey: 'newChat.remoteOutbox.deliveryUnconfirmed' }), stored('next', 2)]],
    ['refused plain text that lets others pass', [stored('head', 1, { ...refusal, errorKey: 'bots.groupChat.composer.sendFailed' }), stored('next', 2)]],
    ['refused plain text with mentionUnavailable that lets others pass', [stored('head', 1, { ...refusal, errorKey: 'bots.groupChat.errors.mentionUnavailable' }), stored('next', 2)]],
    ['refused plain text with quoteUnavailable that lets others pass', [stored('head', 1, { ...refusal, errorKey: 'bots.groupChat.errors.quoteUnavailable' }), stored('next', 2)]],
    ['sending head', [stored('head', 1), stored('refused', 2, refusal), stored('next', 3)]],
    ['head missing from the queue', [stored('next', 2)]],
    ['head without an ordinal', [stored('head', undefined, refusal), stored('next', 2)]],
    ['follower without an ordinal', [stored('head', 1, refusal), stored('next', undefined)]],
    ['same ordinal', [stored('head', 1, refusal), stored('next', 1)]],
    ['duplicate ordinal elsewhere in the queue', [stored('head', 1, refusal), stored('next', 2), stored('other', 2)]],
    ['zero ordinal', [stored('head', 0, refusal), stored('next', 1)]],
    ['fractional ordinal', [stored('head', 1, refusal), stored('next', 1.5)]],
    ['invalid revision', [stored('head', 1, { ...refusal, entryRevision: 0 }), stored('next', 2)]],
    ['follower waiting for its own retry time', [stored('head', 1, refusal), stored('next', 2, { retryAt: 1 })]],
    ['direct conversation', [stored('head', 1, refusal, direct), stored('next', 2, {}, direct)]],
    ['direct head before a group message', [stored('head', 1, refusal, direct), stored('next', 2)]],
    ['group head before a direct message', [stored('head', 1, refusal), stored('next', 2, {}, direct)]],
  ])('stays silent for %s', async (_name, entries, host) => {
    expect(await blocked(entries, host)).toEqual([]);
  });

  it('keeps groups apart and stays silent without the shared queue', async () => {
    const entries = [stored('head', 1, refusal), stored('next', 2)];
    expect(await blocked(entries)).toEqual(['next']);
    expect([...getBotGroupOutboxBlockedIds('g2')]).toEqual([]);
    mocks.command = undefined;
    expect([...getBotGroupOutboxBlockedIds('g1')]).toEqual([]);
  });

  it('reads a long queue once per call', async () => {
    let reads = 0;
    const entries = [stored('head', 1, refusal), ...Array.from({ length: 2_000 }, (_, i) => stored(`next-${i}`, i + 2))];
    for (const entry of entries) {
      const status = entry.status;
      Object.defineProperty(entry, 'status', { enumerable: true, get: () => { reads += 1; return status; } });
    }
    await blocked(entries);
    reads = 0;
    expect(getBotGroupOutboxBlockedIds('g1').size).toBe(2_000);
    expect(reads).toBeLessThan(entries.length * 10);
  });

  it.each(['INVALID_ATTACHMENT', 'PERMISSION_DENIED'] as const)('follows the real queue through %s and removal of the head', async errorCode => {
    vi.useFakeTimers();
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-group-blocked-'));
    tempRoots.push(root);
    const owner = { dataOwnerId: 'account-1', generation: 0 };
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const main = createBotGroupOutboxStorage({ currentOwner: () => owner, boundaryPending: () => false,
      ownerRoot: () => root, retain: async () => async () => {}, release: async () => {} });
    mocks.storage = request => main.access(request);
    mocks.command = request => main.command(sender, request);
    mocks.mainSend = (input, execution) => main.send(sender, input, execution, mocks.send);
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    mocks.send.mockResolvedValueOnce({ ok: false, errorCode, message: 'refused' })
      .mockImplementation(async input => ({ ok: true, messageId: input.clientId }));
    vi.stubGlobal('window', new EventTarget());
    const stop = startBotGroupOutbox();
    try {
      await enqueueBotGroupSend(draft({ clientId: 'head' }));
      await enqueueBotGroupSend(draft({ clientId: 'next' }));
      await vi.advanceTimersByTimeAsync(15_000);
      expect([...getBotGroupOutboxBlockedIds('g1')]).toEqual(['next']);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      await discardFailedBotGroupSend(getBotGroupOutbox('g1')[0]!, owner);
      expect([...getBotGroupOutboxBlockedIds('g1')]).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['head', 'next']);
    } finally { stop(); vi.unstubAllGlobals(); vi.useRealTimers(); }
  });
});

describe('messages held behind a rate-limited head that needs a manual retry', () => {
  const owner = { dataOwnerId: 'account-1', generation: 0 };
  const limited = (): BotGroupSendResult => ({ ok: false, errorCode: 'SERVICE_ERROR', message: 'limited',
    retryAt: Date.now() + 8_000, postRateLimited: true });
  const sent = async (input: BotGroupSendInput): Promise<BotGroupSendResult> => ({ ok: true, messageId: input.clientId });

  async function twiceLimited() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.stubGlobal('window', new EventTarget());
    const root = mkdtempSync(path.join(tmpdir(), 'cindy-group-limited-'));
    tempRoots.push(root);
    const sender = Object.assign(new EventEmitter(), { isDestroyed: () => false });
    const listeners = new Set<(event: BotGroupOutboxChanged) => void>();
    mocks.onOutboxChanged = listener => { listeners.add(listener); return () => { listeners.delete(listener); }; };
    const seen: string[][] = [];
    const connect = () => {
      const main = createBotGroupOutboxStorage({ currentOwner: () => owner, boundaryPending: () => false,
        ownerRoot: () => root, retain: async () => async () => {}, release: async () => {},
        publish: event => { for (const listener of listeners) listener(event); } });
      mocks.storage = request => main.access(request);
      mocks.command = request => {
        seen.push([...getBotGroupOutboxBlockedIds('g1')]);
        return main.command(sender, request);
      };
      mocks.mainSend = (input, execution) => main.send(sender, input, execution, mocks.send);
      return () => main.command(sender, { action: 'snapshot', owner });
    };
    let snapshot = connect();
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    mocks.send.mockImplementationOnce(async () => limited()).mockImplementationOnce(async () => limited())
      .mockImplementation(sent);
    let stop = startBotGroupOutbox();
    const advance = async (ms: number) => {
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 20; i += 1) await vi.advanceTimersByTimeAsync(0);
    };
    await advance(0);
    await enqueueBotGroupSend(draft({ clientId: 'head' }));
    await advance(8_000);
    await enqueueBotGroupSend(draft({ clientId: 'next' }));
    await enqueueBotGroupSend(draft({ clientId: 'later' }));
    await advance(35_000);
    return {
      advance,
      seen,
      blocked: () => [...getBotGroupOutboxBlockedIds('g1')],
      stored: async () => (await snapshot()).entries,
      posted: () => mocks.send.mock.calls.map(([input]) => input.clientId),
      async restart() {
        stop();
        resetBotGroupOutboxForTests();
        snapshot = connect();
        stop = startBotGroupOutbox();
        await advance(35_000);
      },
      dispose() { stop(); vi.unstubAllGlobals(); vi.useRealTimers(); },
    };
  }

  it('names the never-submitted followers, also after restart, until the head is retried', async () => {
    const queue = await twiceLimited();
    try {
      const rows = await queue.stored();
      expect(rows[0]).toMatchObject({ status: 'failed', retryable: true, postRateLimited: true, retryAt: expect.any(Number) });
      for (const row of rows.slice(1)) {
        expect(row).toMatchObject({ status: 'sending', unsubmitted: true });
        expect(row.prepared).toBeUndefined();
      }
      expect(queue.posted()).toEqual(['head', 'head']);
      expect(queue.blocked()).toEqual(['next', 'later']);
      await queue.restart();
      expect(queue.posted()).toEqual(['head', 'head']);
      expect(queue.blocked()).toEqual(['next', 'later']);
      retryBotGroupSend('g1', 'head');
      await queue.advance(0);
      expect(queue.blocked()).toEqual([]);
      await queue.advance(5_000);
      expect(queue.posted()).toEqual(['head', 'head', 'head', 'next', 'later']);
      expect(queue.blocked()).toEqual([]);
    } finally { queue.dispose(); }
  });

  it('stays silent while a manual retry waits, fails again and retries by itself', async () => {
    const queue = await twiceLimited();
    try {
      const attempt = deferred();
      mocks.send.mockImplementationOnce(() => attempt.promise);
      retryBotGroupSend('g1', 'head');
      await queue.advance(0);
      expect(queue.posted()).toHaveLength(3);
      expect(queue.blocked()).toEqual([]);
      queue.seen.length = 0;
      attempt.resolve({ ok: false, errorCode: 'SERVICE_ERROR', message: '' });
      await queue.advance(20_000);
      expect(queue.posted()).toEqual(['head', 'head', 'head', 'head', 'next', 'later']);
      expect(queue.seen.filter(ids => ids.length)).toEqual([]);
    } finally { queue.dispose(); }
  });

  it.each(['edit', 'remove'] as const)('stops naming followers after %s of the head', async action => {
    const queue = await twiceLimited();
    const unregister = registerBotGroupComposer('g1', { restore: () => true, notifyFailed: () => {} });
    try {
      expect(queue.blocked()).toEqual(['next', 'later']);
      if (action === 'edit') expect(await editBotGroupSend('g1', 'head')).toBe(true);
      else await discardFailedBotGroupSend(getBotGroupOutbox('g1')[0]!, owner);
      expect(queue.blocked()).toEqual([]);
      await queue.advance(5_000);
      expect(queue.posted()).toEqual(['head', 'head', 'next', 'later']);
    } finally { unregister(); queue.dispose(); }
  });
});

describe('outbox stall diagnostics', () => {
  const storedEntry = (patch: Record<string, unknown> = {}): BotGroupOutboxStoredEntry => ({
    ...draft({ clientId: 'client-secret-99', text: 'private message body' }),
    createdAt: 1, status: 'sending', after: 0, attachments: [],
    coordinated: true, entryRevision: 1, queueOrdinal: 1, enqueueOperationId: 'enqueue-secret', ...patch,
  }) as BotGroupOutboxStoredEntry;

  function captureLogs() {
    const logToMain = vi.fn();
    vi.stubGlobal('window', Object.assign(new EventTarget(), { electronAPI: { logToMain } }));
    const warnings = () => logToMain.mock.calls
      .filter(([level, scope]) => level === 'warn' && scope === 'BotGroupOutbox')
      .map(([, , message]) => message);
    return { warnings };
  }

  const imageFile: AttachedFile = {
    id: 'file-1', name: 'file.png', path: '/private/path/file.png', ext: '.png', size: 1,
    category: 'image', mimeType: 'image/png',
  };

  it('logs a fixed stage and reason code once when a claim is refused', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    const entry = storedEntry();
    mocks.command = vi.fn(async (request: BotGroupOutboxCommandRequest): Promise<BotGroupOutboxCommandResult> => {
      if (request.action === 'claim') throwIpcError('INVALID_PARAMS', 'OUTBOX_QUEUE_INVALID');
      return { ok: true, owner: request.owner, instanceId: 'diagnostic-test', revision: 1, entries: [entry] };
    });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual(['stage=claim code=QUEUE_INVALID']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(warnings()).toEqual(['stage=claim code=QUEUE_INVALID']);
      expect(getBotGroupOutbox('g1').map(row => row.status)).toEqual(['sending']);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('logs a snapshot failure with its fixed IPC code without error text', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    mocks.command = vi.fn(async () => {
      throwIpcError('INTERNAL', 'account-secret-7 private message body');
    });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual(['stage=snapshot code=INTERNAL']);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(warnings()).toEqual(['stage=snapshot code=INTERNAL']);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('logs a prepared-save failure and leaves the entry sending', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    coordinatedBridge();
    const realCommand = mocks.command!;
    mocks.command = async request => {
      if (request.action === 'prepared') throwIpcError('PRECONDITION_FAILED', 'OUTBOX_STALE_EXECUTION');
      return realCommand(request);
    };
    mocks.send.mockResolvedValue({ ok: true, messageId: 'unused' });
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await enqueueBotGroupSend(draft());
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual(['stage=prepare code=STALE_EXECUTION']);
      expect(getBotGroupOutbox('g1').map(row => row.status)).toEqual(['sending']);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('logs the send stage code without leaking identifiers or message text', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    coordinatedBridge();
    mocks.mainSend = async (_input, execution) => {
      if (execution) throwIpcError('RESULT_UNKNOWN', 'private message body group-secret-42 client-secret-99');
      return { ok: true, messageId: 'unused' };
    };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await enqueueBotGroupSend(draft({ clientId: 'client-secret-99', text: 'private message body' }));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual(['stage=send code=RESULT_UNKNOWN']);
      expect(getBotGroupOutbox('g1').map(row => row.status)).toEqual(['sending']);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('logs UNKNOWN for an unrecognized send error without its text', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    coordinatedBridge();
    mocks.mainSend = async (_input, execution) => {
      if (execution) throw new Error('private message body group-secret-42 client-secret-99');
      return { ok: true, messageId: 'unused' };
    };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await enqueueBotGroupSend(draft());
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual(['stage=send code=UNKNOWN']);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('leaves materialize failures to the existing logs and failure transition', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    coordinatedBridge();
    mocks.materialize.mockRejectedValueOnce(new Error('materialize failed for /private/path/file.png'));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await enqueueBotGroupSend(draft({}, { files: [imageFile] }));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual([]);
      expect(getBotGroupOutbox('g1').map(row => row.status)).toEqual(['failed']);
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('logs the fail stage when recording a materialize failure is refused', async () => {
    vi.useFakeTimers();
    const { warnings } = captureLogs();
    coordinatedBridge();
    const realCommand = mocks.command!;
    mocks.command = async request => {
      if (request.action === 'fail') throwIpcError('PRECONDITION_FAILED', 'OUTBOX_STALE_EXECUTION');
      return realCommand(request);
    };
    mocks.materialize.mockRejectedValueOnce(new Error('materialize failed for /private/path/file.png'));
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    const stop = startBotGroupOutbox();
    try {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      await enqueueBotGroupSend(draft({}, { files: [imageFile] }));
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(0);
      expect(warnings()).toEqual(['stage=fail code=STALE_EXECUTION']);
      expect(getBotGroupOutbox('g1').map(row => row.status)).toEqual(['sending']);
    } finally {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
});

describe('a head whose attachment cannot be prepared yet', () => {
  const ATTEMPT_CAP = 8;
  const url = 'cindy-media://blobs/recovered.png';
  const clip: AttachedFile = { id: 'clip', name: 'clip.png', path: 'clipboard://paste-1', ext: '.png',
    size: 4, category: 'image', mimeType: 'image/png', base64: 'iVBORw==' };

  async function settle() {
    for (let turn = 0; turn < 200; turn += 1) await new Promise<void>(resolve => setImmediate(resolve));
  }

  async function queueBehindUnpreparedHead() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let cacheReady = false;
    const cacheImageFromBuffer = vi.fn(async () => {
      if (cacheImageFromBuffer.mock.calls.length > ATTEMPT_CAP) return new Promise<never>(() => {});
      if (!cacheReady) throw new Error('cache write failed');
      return { url };
    });
    vi.stubGlobal('window', Object.assign(new EventTarget(), { electronAPI: { cacheImageFromBuffer } }));
    const listeners = new Set<(event: BotGroupOutboxChanged) => void>();
    const bridge = coordinatedBridge(undefined, event => { for (const listener of listeners) listener(event); });
    mocks.onOutboxChanged = listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    mocks.send.mockImplementation(async input => ({ ok: true, messageId: `sent-${input.clientId}` }));
    let stop = startBotGroupOutbox();
    await settle();
    await enqueueBotGroupSend(draft({ clientId: 'head', text: '' }, { files: [clip] }));
    await settle();
    await enqueueBotGroupSend(draft({ clientId: 'follower' }));
    await enqueueBotGroupSend(draft({ groupId: 'g2', clientId: 'other' }));
    await settle();
    return {
      bridge,
      attempts: () => cacheImageFromBuffer.mock.calls.length,
      sent: () => mocks.send.mock.calls.map(([input]) => input.clientId),
      recover: () => { cacheReady = true; },
      stop: () => stop(),
      start: () => { stop = startBotGroupOutbox(); },
      async advance(ms: number) {
        await vi.advanceTimersByTimeAsync(ms);
        await settle();
      },
      dispose() {
        stop();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      },
    };
  }

  it('retries at the polling interval without spinning, then sends the group in order', async () => {
    const queue = await queueBehindUnpreparedHead();
    try {
      expect(queue.attempts()).toBe(1);
      expect(queue.sent()).toEqual(['other']);
      expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'failed', retryable: true });
      expect(getBotGroupOutbox('g1')[0]?.retryAt).toBeUndefined();
      await enqueueBotGroupSend(draft({ clientId: 'later' }));
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      await queue.advance(4_999);
      expect(queue.attempts()).toBe(1);
      await queue.advance(1);
      expect(queue.attempts()).toBe(2);
      queue.recover();
      await queue.advance(5_000);
      expect(queue.attempts()).toBe(3);
      expect(queue.sent()).toEqual(['other', 'head', 'follower', 'later']);
    } finally {
      queue.dispose();
    }
  });

  it('keeps manual retry immediate', async () => {
    const queue = await queueBehindUnpreparedHead();
    try {
      queue.recover();
      retryBotGroupSend('g1', 'head');
      await settle();
      expect(queue.attempts()).toBe(2);
      expect(queue.sent()).toEqual(['other', 'head', 'follower']);
    } finally {
      queue.dispose();
    }
  });

  it('stops retrying when unmounted and tries once right away after a restart', async () => {
    const queue = await queueBehindUnpreparedHead();
    try {
      queue.stop();
      await queue.advance(30_000);
      expect(queue.attempts()).toBe(1);
      queue.start();
      await settle();
      expect(queue.attempts()).toBe(2);
      expect(queue.sent()).toEqual(['other']);
    } finally {
      queue.dispose();
    }
  });

  it('drops the delayed retry when the head is deleted', async () => {
    const queue = await queueBehindUnpreparedHead();
    try {
      await discardFailedBotGroupSend(getBotGroupOutbox('g1')[0]!, (await queue.bridge.snapshot()).owner);
      await settle();
      await queue.advance(10_000);
      expect(queue.attempts()).toBe(1);
      expect(queue.sent()).toEqual(['other', 'follower']);
    } finally {
      queue.dispose();
    }
  });
});

describe('a head whose send just failed', () => {
  const ATTEMPT_CAP = 8;
  const clip: AttachedFile = { id: 'clip', name: 'clip.png', path: '/synthetic/clip.png', ext: '.png',
    size: 4, category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/clip.png' };

  async function settle() {
    for (let turn = 0; turn < 200; turn += 1) await new Promise<void>(resolve => setImmediate(resolve));
  }

  async function failingHead(files: AttachedFile[] = []) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    let online = false;
    let authRequired = false;
    let authChanged: ((state: { isAuthenticated: boolean; dataOwnerId: string; ownerGeneration: number }) => void) | undefined;
    const events = Object.assign(new EventTarget(), { electronAPI: {
      onAuthStateChange: (callback: NonNullable<typeof authChanged>) => { authChanged = callback; return () => { authChanged = undefined; }; },
    } });
    vi.stubGlobal('window', events);
    const listeners = new Set<(event: BotGroupOutboxChanged) => void>();
    const bridge = coordinatedBridge(undefined, event => { for (const listener of listeners) listener(event); });
    mocks.onOutboxChanged = listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    };
    mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
    const headCalls = () => mocks.send.mock.calls.filter(([input]) => input.clientId === 'head');
    mocks.send.mockImplementation(async input => {
      if (input.clientId === 'locked' && authRequired) return { ok: false, errorCode: 'AUTH_REQUIRED', message: '' };
      if (input.clientId !== 'head' || online) return { ok: true, messageId: `sent-${input.clientId}` };
      if (headCalls().length > ATTEMPT_CAP) return new Promise<never>(() => {});
      return { ok: false, errorCode: 'SERVICE_ERROR', message: '' };
    });
    const stop = startBotGroupOutbox();
    await settle();
    await enqueueBotGroupSend(draft({ clientId: 'head' }, { files }));
    await settle();
    return {
      attempts: () => headCalls().length,
      inputs: () => headCalls().map(([input]) => input),
      sent: () => mocks.send.mock.calls.map(([input]) => input.clientId),
      recover: () => { online = true; },
      emit: (type: string) => { events.dispatchEvent(new Event(type)); },
      async expireAuth() {
        authRequired = true;
        await enqueueBotGroupSend(draft({ groupId: 'g3', clientId: 'locked' }));
        await settle();
      },
      login() {
        authRequired = false;
        authChanged?.({ isAuthenticated: true, dataOwnerId: 'account-1', ownerGeneration: 0 });
      },
      async advance(ms: number) {
        await vi.advanceTimersByTimeAsync(ms);
        await settle();
      },
      dispose() {
        stop();
        vi.unstubAllGlobals();
        vi.useRealTimers();
      },
    };
  }

  it.each([['text', []], ['attachment', [clip]]])('keeps the polling interval for a %s message through unrelated activity', async (_label, files) => {
    const queue = await failingHead(files);
    try {
      await enqueueBotGroupSend(draft({ clientId: 'follower' }));
      await enqueueBotGroupSend(draft({ groupId: 'g2', clientId: 'other' }));
      for (let turn = 0; turn < 3; turn += 1) {
        queue.emit('focus');
        queue.emit('online');
        await settle();
      }
      expect(queue.attempts()).toBe(1);
      expect(queue.sent()).toEqual(['head', 'other']);
      await queue.advance(4_999);
      expect(queue.attempts()).toBe(1);
      await queue.advance(1);
      expect(queue.attempts()).toBe(2);
      queue.recover();
      await queue.advance(5_000);
      expect(queue.attempts()).toBe(3);
      expect(queue.sent().slice(-2)).toEqual(['head', 'follower']);
      const [first, ...rest] = queue.inputs();
      for (const input of rest) expect(input).toEqual(first);
    } finally {
      queue.dispose();
    }
  });

  it('retries once when the network really comes back', async () => {
    const queue = await failingHead();
    try {
      queue.emit('offline');
      queue.emit('online');
      await settle();
      expect(queue.attempts()).toBe(2);
      queue.emit('online');
      await settle();
      expect(queue.attempts()).toBe(2);
    } finally {
      queue.dispose();
    }
  });

  it('keeps manual retry immediate', async () => {
    const queue = await failingHead();
    try {
      queue.recover();
      retryBotGroupSend('g1', 'head');
      await settle();
      expect(queue.attempts()).toBe(2);
      expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sent' });
    } finally {
      queue.dispose();
    }
  });

  it('retries at once when sign-in recovers', async () => {
    const queue = await failingHead();
    try {
      await queue.expireAuth();
      expect(queue.attempts()).toBe(1);
      queue.recover();
      queue.login();
      await settle();
      expect(queue.attempts()).toBe(2);
      expect(queue.sent()).toEqual(['head', 'locked', 'head', 'locked']);
    } finally {
      queue.dispose();
    }
  });

});

const drain = async () => {
  for (let turn = 0; turn < 200; turn += 1) await new Promise<void>(resolve => setImmediate(resolve));
};

function controlledOutbox() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const events = new EventTarget();
  vi.stubGlobal('window', events);
  const listeners = new Set<(event: BotGroupOutboxChanged) => void>();
  const deliver = (event: BotGroupOutboxChanged) => { for (const listener of listeners) listener(event); };
  let buffered: BotGroupOutboxChanged[] | undefined;
  const bridge = coordinatedBridge(undefined, event => { if (buffered) buffered.push(event); else deliver(event); });
  const command = mocks.command!;
  const actions: string[] = [];
  let heldReply: Promise<void> | undefined;
  mocks.command = async request => {
    actions.push(request.action);
    const result = await command(request);
    if (request.action === 'enqueue') await heldReply;
    return result;
  };
  mocks.onOutboxChanged = listener => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  };
  mocks.getBotGroup.mockResolvedValue({ ok: true, group: { messages: [] } });
  let stop = startBotGroupOutbox();
  return {
    bridge,
    failedWrites: () => actions.filter(action => action === 'fail').length,
    emit: (type: string) => { events.dispatchEvent(new Event(type)); },
    async enqueue(value: BotGroupOutboxDraft, order: 'notification first' | 'reply first') {
      let release!: () => void;
      await drain();
      if (order === 'notification first') heldReply = new Promise<void>(resolve => { release = resolve; });
      else buffered = [];
      const accepted = enqueueBotGroupSend(value);
      await drain();
      if (order === 'notification first') {
        heldReply = undefined;
        release();
      } else {
        const pending = buffered!;
        buffered = undefined;
        for (const event of pending) deliver(event);
      }
      await accepted;
      await drain();
    },
    async restart() {
      stop();
      stop = startBotGroupOutbox();
      await drain();
    },
    async switchOwner(owner: number) {
      stop();
      mocks.owner = owner;
      mocks.generation += 1;
      stop = startBotGroupOutbox();
      await drain();
    },
    async advance(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
      await drain();
    },
    dispose() {
      stop();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    },
  };
}

const queuedClip: AttachedFile = { id: 'clip', name: 'clip.png', path: '/synthetic/clip.png', ext: '.png',
  size: 4, category: 'image', mimeType: 'image/png', url: 'cindy-media://blobs/clip.png' };

function heldMaterialize() {
  const held: Array<{ succeed(): void; fail(): void }> = [];
  mocks.materialize.mockImplementation(files => new Promise((resolve, reject) => {
    held.push({ succeed: () => resolve([...files]), fail: () => reject(new Error('cache write failed')) });
  }));
  return held;
}

const sendFailure: BotGroupSendResult = { ok: false, errorCode: 'SERVICE_ERROR', message: '' };

describe('an automatic send queued before the failure was recorded', () => {
  it.each(['notification first', 'reply first'] as const)('posts once per interval when the enqueue has its %s', async order => {
    const queue = controlledOutbox();
    try {
      mocks.send.mockResolvedValue(sendFailure);
      await queue.enqueue(draft({ clientId: 'head' }), order);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      await queue.advance(4_999);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      await queue.advance(5_001);
      expect(mocks.send.mock.calls.length).toBeGreaterThanOrEqual(2);
      const attempts = mocks.send.mock.calls.length;
      queue.emit('offline');
      queue.emit('online');
      await drain();
      expect(mocks.send).toHaveBeenCalledTimes(attempts + 1);
      mocks.send.mockResolvedValue({ ok: true, messageId: 'sent' });
      await queue.advance(10_000);
      expect(getBotGroupOutbox('g1')[0]).toMatchObject({ status: 'sent' });
    } finally {
      queue.dispose();
    }
  });

  it.each(['notification first', 'reply first'] as const)('sends once while signed out when the enqueue has its %s', async order => {
    const queue = controlledOutbox();
    try {
      mocks.send.mockResolvedValueOnce({ ok: false, errorCode: 'AUTH_REQUIRED', message: '' })
        .mockResolvedValue({ ok: true, messageId: 'sent' });
      await queue.enqueue(draft({ clientId: 'head' }), order);
      await queue.advance(20_000);
      expect(mocks.send).toHaveBeenCalledTimes(1);
      await queue.enqueue(draft({ groupId: 'g2', clientId: 'other' }), 'reply first');
      expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['head', 'other', 'head']);
    } finally {
      queue.dispose();
    }
  });

  it.each(['notification first', 'reply first'] as const)('writes one attachment failure per interval with its %s', async order => {
    const queue = controlledOutbox();
    try {
      mocks.materialize.mockRejectedValue(new Error('cache write failed'));
      await queue.enqueue(draft({ clientId: 'head' }, { files: [queuedClip] }), order);
      expect(queue.failedWrites()).toBe(1);
      expect(mocks.materialize).toHaveBeenCalledTimes(1);
      await queue.advance(10_000);
      expect(mocks.materialize.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      queue.dispose();
    }
  });

  it('does not repeat a follower that was queued twice', async () => {
    const queue = controlledOutbox();
    try {
      const head = deferred();
      mocks.send.mockReturnValueOnce(head.promise).mockResolvedValue(sendFailure);
      await queue.enqueue(draft({ clientId: 'head' }), 'reply first');
      await queue.enqueue(draft({ clientId: 'follower' }), 'notification first');
      head.resolve({ ok: true, messageId: 'sent-head' });
      await drain();
      expect(mocks.send.mock.calls.map(([input]) => input.clientId)).toEqual(['head', 'follower']);
    } finally {
      queue.dispose();
    }
  });

  it('keeps a retry clicked while the previous attempt is still preparing', async () => {
    const queue = controlledOutbox();
    try {
      const held = heldMaterialize();
      await queue.enqueue(draft({ clientId: 'head' }, { files: [queuedClip] }), 'reply first');
      held[0]!.fail();
      await drain();
      await queue.advance(5_000);
      expect(held).toHaveLength(2);
      retryBotGroupSend('g1', 'head');
      held[1]!.fail();
      await drain();
      expect(held).toHaveLength(3);
    } finally {
      queue.dispose();
    }
  });
});

describe('a send that settles after its scheduler was replaced', () => {
  it('leaves the restarted scheduler its immediate attempt after a late preparation failure', async () => {
    const queue = controlledOutbox();
    try {
      const held = heldMaterialize();
      await queue.enqueue(draft({ clientId: 'head' }, { files: [queuedClip] }), 'reply first');
      await queue.restart();
      held[0]!.fail();
      await drain();
      queue.emit('focus');
      await drain();
      expect(held).toHaveLength(2);
    } finally {
      queue.dispose();
    }
  });

  it('leaves the restarted scheduler its immediate attempt after a late send failure', async () => {
    const queue = controlledOutbox();
    try {
      const first = deferred();
      mocks.send.mockReturnValueOnce(first.promise).mockResolvedValue(sendFailure);
      await queue.enqueue(draft({ clientId: 'head' }), 'reply first');
      await queue.restart();
      first.resolve(sendFailure);
      await drain();
      queue.emit('focus');
      await drain();
      expect(mocks.send).toHaveBeenCalledTimes(2);
      queue.emit('focus');
      await queue.advance(4_999);
      expect(mocks.send).toHaveBeenCalledTimes(2);
    } finally {
      queue.dispose();
    }
  });

  it.each(['delivered', 'unconfirmed'] as const)('does not dispatch a %s message again after a restart', async outcome => {
    const queue = controlledOutbox();
    try {
      const first = deferred();
      mocks.send.mockReturnValue(first.promise);
      await queue.enqueue(draft({ clientId: 'head' }), 'reply first');
      await queue.restart();
      if (outcome === 'delivered') first.resolve({ ok: true, messageId: 'sent-head' });
      else first.reject(Object.assign(new Error('[RESULT_UNKNOWN] no receipt'), { code: 'RESULT_UNKNOWN', name: 'IpcError' }));
      await drain();
      queue.emit('focus');
      await queue.advance(20_000);
      expect(mocks.send).toHaveBeenCalledTimes(1);
    } finally {
      queue.dispose();
    }
  });

  it('holds the row for the old attempt across an account switch and back, then keeps the new interval', async () => {
    const queue = controlledOutbox();
    try {
      const held = heldMaterialize();
      await queue.enqueue(draft({ clientId: 'head' }, { files: [queuedClip] }), 'reply first');
      await queue.switchOwner(2);
      await queue.switchOwner(1);
      expect(held).toHaveLength(1);
      held[0]!.succeed();
      await drain();
      queue.emit('focus');
      await drain();
      expect(held).toHaveLength(2);
      held[1]!.fail();
      await drain();
      queue.emit('focus');
      await drain();
      expect(held).toHaveLength(2);
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      queue.dispose();
    }
  });

  it('keeps the interval of another account after a late preparation success', async () => {
    const queue = controlledOutbox();
    try {
      const held = heldMaterialize();
      await queue.enqueue(draft({ clientId: 'head' }, { files: [queuedClip] }), 'reply first');
      await queue.switchOwner(2);
      await queue.enqueue(draft({ clientId: 'head' }, { files: [queuedClip] }), 'reply first');
      expect(held).toHaveLength(2);
      held[1]!.fail();
      await drain();
      held[0]!.succeed();
      await drain();
      queue.emit('focus');
      await drain();
      expect(held).toHaveLength(2);
      expect(mocks.send).not.toHaveBeenCalled();
    } finally {
      queue.dispose();
    }
  });
});

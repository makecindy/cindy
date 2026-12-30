import AsyncStorage from '@react-native-async-storage/async-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMobileAuthOwner,
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { listBackgroundCacheFlushers } from '@/session/backgroundCacheFlushRegistry';
import {
  attachBotGroupPendingSubmissionAttempt,
  beginBotGroupPendingSubmission,
  clearBotGroupDraft,
  clearPersistedBotGroupDrafts,
  failBotGroupPendingSubmission,
  flushBotGroupDraftWrites,
  getBotGroupComposerDraftEpoch,
  getBotGroupReplyQuoteDraftEpoch,
  isBotGroupDraftHydrated,
  readBotGroupDraft,
  readBotGroupDraftSync,
  resetBotGroupDraftStoreForTest,
  restoreBotGroupComposerDraftIfUnchanged,
  restoreBotGroupReplyQuoteIfUnchanged,
  saveBotGroupComposerDraft,
  saveBotGroupComposerDraftFields,
  saveBotGroupReplyQuoteDraft,
  setBotGroupComposerHasAttachments,
  settleBotGroupPendingSubmission,
  subscribeBotGroupDraft,
} from '@/session/botGroupDraftStore';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
    getAllKeys: vi.fn(async () => [...disk.keys()]),
  },
}));

const sampleQuote = {
  messageId: '11111111-1111-4111-8111-111111111111',
  authorName: '咪咪',
  authorKind: 'bot' as const,
  excerpt: '请确认发布清单',
  attachmentCount: 0,
  attachmentName: null,
  sequence: 5,
};

async function simulateColdRestart() {
  await flushBotGroupDraftWrites();
  resetBotGroupDraftStoreForTest();
}

describe('botGroupDraftStore', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    disk.clear();
    resetBotGroupDraftStoreForTest();
    setMobileAuthOwner('account-a');
  });

  afterEach(() => {
    resetBotGroupDraftStoreForTest();
    setMobileAuthOwner(null);
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('persists and restores text, title, mentions, selection quotes, reply quote, plugin, and alsoSendToMain across cold restart', async () => {
    const scope = { deviceId: '', groupId: 'g-1', topicId: 'topic-1' };
    saveBotGroupComposerDraft(scope, {
      text: '@阿布 看看这版',
      title: '发版核对',
      trackedMentions: [{ botId: 'abu', label: '阿布', start: 0 }],
      selectionQuotes: [{ authorName: '咪咪', text: '接口字段已冻结' }],
      plugin: { pluginId: 'plg-1', name: 'GitHub', organization: false },
      alsoSendToMain: true,
    });
    saveBotGroupReplyQuoteDraft(scope, sampleQuote, { immediate: true });

    await simulateColdRestart();

    expect(readBotGroupDraftSync(scope)).toBeUndefined();
    const restored = await readBotGroupDraft(scope);
    expect(restored).toMatchObject({
      text: '@阿布 看看这版',
      title: '发版核对',
      trackedMentions: [{ botId: 'abu', label: '阿布', start: 0 }],
      selectionQuotes: [{ authorName: '咪咪', text: '接口字段已冻结' }],
      replyTo: sampleQuote,
      plugin: { pluginId: 'plg-1', name: 'GitHub', organization: false },
      alsoSendToMain: true,
    });
  });

  it('isolates drafts across deviceId, groupId, topicId, and accountKey', async () => {
    saveBotGroupComposerDraft({ deviceId: 'mac-1', groupId: 'g-1', topicId: '' }, { text: 'mac-1 main' }, { immediate: true });
    saveBotGroupComposerDraft({ deviceId: 'mac-2', groupId: 'g-1', topicId: '' }, { text: 'mac-2 main' }, { immediate: true });
    saveBotGroupComposerDraft({ deviceId: '', groupId: 'g-1', topicId: '' }, { text: 'direct main' }, { immediate: true });
    saveBotGroupComposerDraft({ deviceId: '', groupId: 'g-1', topicId: 't-1' }, { text: 'direct topic 1' }, { immediate: true });
    saveBotGroupComposerDraft({ deviceId: '', groupId: 'g-1', topicId: 't-2' }, { text: 'direct topic 2' }, { immediate: true });
    saveBotGroupComposerDraft({ deviceId: '', groupId: 'g-2', topicId: '' }, { text: 'group 2 main' }, { immediate: true });

    await simulateColdRestart();

    expect((await readBotGroupDraft({ deviceId: 'mac-1', groupId: 'g-1', topicId: '' }))?.text).toBe('mac-1 main');
    expect((await readBotGroupDraft({ deviceId: 'mac-2', groupId: 'g-1', topicId: '' }))?.text).toBe('mac-2 main');
    expect((await readBotGroupDraft({ deviceId: '', groupId: 'g-1', topicId: '' }))?.text).toBe('direct main');
    expect((await readBotGroupDraft({ deviceId: '', groupId: 'g-1', topicId: 't-1' }))?.text).toBe('direct topic 1');
    expect((await readBotGroupDraft({ deviceId: '', groupId: 'g-1', topicId: 't-2' }))?.text).toBe('direct topic 2');
    expect((await readBotGroupDraft({ deviceId: '', groupId: 'g-2', topicId: '' }))?.text).toBe('group 2 main');

    setMobileAuthOwner('account-b');
    expect(readBotGroupDraftSync({ deviceId: 'mac-1', groupId: 'g-1', topicId: '' })).toBeUndefined();
    expect(await readBotGroupDraft({ deviceId: 'mac-1', groupId: 'g-1', topicId: '' })).toBeUndefined();
    expect(await readBotGroupDraft({ deviceId: '', groupId: 'g-1', topicId: 't-1' })).toBeUndefined();
  });

  it('debounces writes, flushes via background flusher, and clears immediately when emptied', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-debounce', topicId: '' };
    saveBotGroupComposerDraft(scope, { text: '待落盘草稿' });
    expect(readBotGroupDraftSync(scope)?.text).toBe('待落盘草稿');
    expect(disk.size).toBe(0);

    await Promise.all(listBackgroundCacheFlushers().map((flush) => Promise.resolve(flush())));
    expect(disk.size).toBeGreaterThan(0);

    await simulateColdRestart();
    expect((await readBotGroupDraft(scope))?.text).toBe('待落盘草稿');

    saveBotGroupComposerDraft(scope, { text: '' });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();
    expect(await readBotGroupDraft(scope)).toBeUndefined();
  });

  it('does not let a delayed write resurrect a draft cleared immediately afterwards', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-race', topicId: '' };
    let releaseFirstWrite!: () => void;
    const gate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await gate;
      disk.set(key, value);
    });

    saveBotGroupComposerDraft(scope, { text: '旧草稿' }, { immediate: true });
    clearBotGroupDraft(scope);
    releaseFirstWrite();
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    expect(await readBotGroupDraft(scope)).toBeUndefined();
  });

  it('tracks hydration state and notifies subscribers on conditional restore without clobbering newer edits', async () => {
    const scope = { deviceId: '', groupId: 'g-epoch', topicId: '' };
    expect(isBotGroupDraftHydrated(scope)).toBe(false);
    await readBotGroupDraft(scope);
    expect(isBotGroupDraftHydrated(scope)).toBe(true);

    saveBotGroupComposerDraft(scope, { text: '' }, { immediate: true });
    saveBotGroupReplyQuoteDraft(scope, null, { immediate: true });
    const composerEpoch = getBotGroupComposerDraftEpoch(scope);
    const quoteEpoch = getBotGroupReplyQuoteDraftEpoch(scope);

    const events: Array<string | undefined> = [];
    const unsubscribe = subscribeBotGroupDraft(scope, (draft) => {
      events.push(`${draft?.text ?? ''}|${draft?.replyTo?.messageId ?? ''}`);
    });

    expect(restoreBotGroupReplyQuoteIfUnchanged(scope, sampleQuote, quoteEpoch)).toBe(true);
    expect(restoreBotGroupComposerDraftIfUnchanged(scope, { text: '失败恢复正文' }, composerEpoch)).toBe(true);
    expect(events).toEqual([`|${sampleQuote.messageId}`, `失败恢复正文|${sampleQuote.messageId}`]);

    saveBotGroupComposerDraft(scope, { text: '用户新输入' }, { immediate: true });
    expect(restoreBotGroupComposerDraftIfUnchanged(scope, { text: '旧草稿' }, composerEpoch)).toBe(false);
    expect(readBotGroupDraftSync(scope)?.text).toBe('用户新输入');
    unsubscribe();
  });

  it('cancels pending writes on auth owner switch and clears only the specified account on logout', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-auth', topicId: '' };
    saveBotGroupComposerDraft(scope, { text: '账号 A 未落盘' });
    invalidateMobileAuthOwnerForSwitch();
    await vi.advanceTimersByTimeAsync(500);
    expect(disk.size).toBe(0);

    setMobileAuthOwner('account-a');
    const accountAKey = getMobileAuthOwner().accountKey;
    saveBotGroupComposerDraft(scope, { text: '账号 A 草稿' }, { immediate: true });
    await flushBotGroupDraftWrites();

    setMobileAuthOwner('account-b');
    saveBotGroupComposerDraft(scope, { text: '账号 B 草稿' }, { immediate: true });
    await flushBotGroupDraftWrites();

    await clearPersistedBotGroupDrafts(accountAKey);
    resetBotGroupDraftStoreForTest();

    setMobileAuthOwner('account-a');
    expect(await readBotGroupDraft(scope)).toBeUndefined();

    setMobileAuthOwner('account-b');
    expect((await readBotGroupDraft(scope))?.text).toBe('账号 B 草稿');
  });

  it('merges a pre-hydration reply quote update with disk-only composer fields instead of wiping them', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-hydrate-merge', topicId: '' };
    saveBotGroupComposerDraft(scope, {
      text: '磁盘已有正文',
      title: '磁盘已有标题',
      selectionQuotes: [{ authorName: '阿布', text: '已选片段' }],
    }, { immediate: true });
    await simulateColdRestart();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(async (key: string) => {
      await readGate;
      return disk.get(key) ?? null;
    });

    const readPromise = readBotGroupDraft(scope);
    saveBotGroupReplyQuoteDraft(scope, sampleQuote, { immediate: true });
    releaseRead();

    const restored = await readPromise;
    expect(restored).toMatchObject({
      text: '磁盘已有正文',
      title: '磁盘已有标题',
      selectionQuotes: [{ authorName: '阿布', text: '已选片段' }],
      replyTo: sampleQuote,
    });

    await simulateColdRestart();
    expect(await readBotGroupDraft(scope)).toMatchObject({
      text: '磁盘已有正文',
      title: '磁盘已有标题',
      selectionQuotes: [{ authorName: '阿布', text: '已选片段' }],
      replyTo: sampleQuote,
    });
  });

  it('keeps pending submissions durable across cold restart without exposing them to same-process remounts', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-pending', topicId: '' };
    const handle = beginBotGroupPendingSubmission(scope, {
      text: '待确认消息',
      title: '待确认标题',
      replyTo: sampleQuote,
    });
    expect(handle).not.toBeNull();
    expect(readBotGroupDraftSync(scope)).toBeUndefined();
    expect(await readBotGroupDraft(scope)).toBeUndefined();

    await simulateColdRestart();
    expect(await readBotGroupDraft(scope)).toMatchObject({
      text: '待确认消息',
      title: '待确认标题',
      replyTo: sampleQuote,
    });

    const handle2 = beginBotGroupPendingSubmission(scope, { text: '第一条在途' });
    saveBotGroupComposerDraft(scope, { text: '第二条草稿' }, { immediate: true });
    settleBotGroupPendingSubmission(scope, handle2?.submissionId);
    await simulateColdRestart();
    expect((await readBotGroupDraft(scope))?.text).toBe('第二条草稿');

    const events: string[] = [];
    const unsubscribe = subscribeBotGroupDraft(scope, (draft) => {
      events.push(`${draft?.text ?? ''}|${draft?.replyTo?.messageId ?? ''}`);
    });
    const handle3 = beginBotGroupPendingSubmission(scope, { text: '失败回滚正文', replyTo: sampleQuote });
    expect(handle3).not.toBeNull();
    expect(
      failBotGroupPendingSubmission(scope, handle3?.submissionId, {
        composer: { patch: { text: '失败回滚正文' }, expectedEpoch: handle3!.composerEpoch },
        replyTo: { quote: sampleQuote, expectedEpoch: handle3!.replyQuoteEpoch },
      }),
    ).toBe(true);
    expect(events).toEqual([`失败回滚正文|${sampleQuote.messageId}`]);
    unsubscribe();
  });

  it('retains an orphaned pending submission alongside a newer draft across restarts and promotes it once the newer draft settles', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-pending-with-next', topicId: '' };
    const handleA = beginBotGroupPendingSubmission(scope, {
      text: '在途提交 A',
      title: 'A 标题',
      replyTo: sampleQuote,
    });
    expect(handleA).not.toBeNull();
    saveBotGroupComposerDraft(scope, { text: '下一条草稿 B' }, { immediate: true });

    await simulateColdRestart();
    expect((await readBotGroupDraft(scope))?.text).toBe('下一条草稿 B');

    await simulateColdRestart();
    expect((await readBotGroupDraft(scope))?.text).toBe('下一条草稿 B');

    const events: string[] = [];
    const unsubscribe = subscribeBotGroupDraft(scope, (draft) => {
      events.push(`${draft?.text ?? ''}|${draft?.title ?? ''}|${draft?.replyTo?.messageId ?? ''}`);
    });
    const handleB = beginBotGroupPendingSubmission(scope, { text: '下一条草稿 B' });
    settleBotGroupPendingSubmission(scope, handleB?.submissionId);

    expect(events).toEqual([`在途提交 A|A 标题|${sampleQuote.messageId}`]);
    expect(readBotGroupDraftSync(scope)).toMatchObject({
      text: '在途提交 A',
      title: 'A 标题',
      replyTo: sampleQuote,
    });
    unsubscribe();

    await simulateColdRestart();
    expect(await readBotGroupDraft(scope)).toMatchObject({
      text: '在途提交 A',
      title: 'A 标题',
      replyTo: sampleQuote,
    });
  });

  it('merges partial pre-hydration composer field edits without wiping untouched disk fields', async () => {
    const scope = { deviceId: '', groupId: 'g-partial-hydrate', topicId: '' };
    saveBotGroupComposerDraft(scope, {
      text: '磁盘已有正文',
      title: '旧标题',
      selectionQuotes: [{ authorName: '阿布', text: '已选片段' }],
    }, { immediate: true });
    saveBotGroupReplyQuoteDraft(scope, sampleQuote, { immediate: true });
    await simulateColdRestart();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(async (key: string) => {
      await readGate;
      return disk.get(key) ?? null;
    });

    const readPromise = readBotGroupDraft(scope);
    saveBotGroupComposerDraftFields(scope, { title: '仅修改标题' }, { immediate: true });
    releaseRead();

    expect(await readPromise).toMatchObject({
      text: '磁盘已有正文',
      title: '仅修改标题',
      selectionQuotes: [{ authorName: '阿布', text: '已选片段' }],
      replyTo: sampleQuote,
    });

    await simulateColdRestart();
    expect(await readBotGroupDraft(scope)).toMatchObject({
      text: '磁盘已有正文',
      title: '仅修改标题',
      selectionQuotes: [{ authorName: '阿布', text: '已选片段' }],
      replyTo: sampleQuote,
    });
  });

  it('retains multiple concurrent active submissions and persists sendAttempt identity across cold restart', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-multi-sub', topicId: '' };
    const handleA = beginBotGroupPendingSubmission(scope, { text: '并发 A' });
    const handleB = beginBotGroupPendingSubmission(scope, { text: '并发 B' });
    expect(handleA).not.toBeNull();
    expect(handleB).not.toBeNull();

    await attachBotGroupPendingSubmissionAttempt(scope, handleA?.submissionId, {
      text: '并发 A',
      division: false,
      attachmentIds: [],
      clientId: 'cid-a',
    });
    await attachBotGroupPendingSubmissionAttempt(scope, handleB?.submissionId, {
      text: '并发 B',
      division: false,
      attachmentIds: [],
      clientId: 'cid-b',
    });

    await simulateColdRestart();
    const first = await readBotGroupDraft(scope);
    expect(first?.text).toBe('并发 A');
    expect(first?.sendAttempt?.clientId).toBe('cid-a');

    const retryA = beginBotGroupPendingSubmission(scope, { text: '并发 A', sendAttempt: first?.sendAttempt });
    settleBotGroupPendingSubmission(scope, retryA?.submissionId);

    const second = readBotGroupDraftSync(scope);
    expect(second?.text).toBe('并发 B');
    expect(second?.sendAttempt?.clientId).toBe('cid-b');
  });

  it('preserves a failed submission in recoveredSubmissions when newer edits block direct rollback', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-fail-blocked', topicId: '' };
    const handleA = beginBotGroupPendingSubmission(scope, { text: '失败 A', replyTo: sampleQuote });
    expect(handleA).not.toBeNull();
    await attachBotGroupPendingSubmissionAttempt(scope, handleA?.submissionId, {
      text: '失败 A',
      division: false,
      attachmentIds: [],
      quoteMessageId: sampleQuote.messageId,
      clientId: 'cid-fail-a',
    });

    saveBotGroupComposerDraft(scope, { text: '新草稿 B' }, { immediate: true });
    expect(
      failBotGroupPendingSubmission(scope, handleA?.submissionId, {
        composer: { patch: { text: '失败 A' }, expectedEpoch: handleA!.composerEpoch },
        replyTo: { quote: sampleQuote, expectedEpoch: handleA!.replyQuoteEpoch },
      }),
    ).toBe(false);
    expect(readBotGroupDraftSync(scope)?.text).toBe('新草稿 B');
    expect(readBotGroupDraftSync(scope)?.replyTo).toBeUndefined();

    const handleB = beginBotGroupPendingSubmission(scope, { text: '新草稿 B' });
    settleBotGroupPendingSubmission(scope, handleB?.submissionId);
    expect(readBotGroupDraftSync(scope)).toMatchObject({
      text: '失败 A',
      replyTo: sampleQuote,
      sendAttempt: { clientId: 'cid-fail-a' },
    });
  });

  it('persists mandatory sendAttempt writes even when a debounced next-draft edit bumps the epoch behind a delayed storage write', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-mandatory-barrier', topicId: '' };
    let releaseFirstWrite!: () => void;
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await firstWriteGate;
      disk.set(key, value);
    });

    const handleA = beginBotGroupPendingSubmission(scope, { text: '在途提交 A' });
    expect(handleA).not.toBeNull();

    const attachPromise = attachBotGroupPendingSubmissionAttempt(scope, handleA?.submissionId, {
      text: '在途提交 A',
      division: false,
      attachmentIds: [],
      clientId: 'cid-mandatory-a',
    });

    saveBotGroupComposerDraft(scope, { text: '下一条草稿 B' });
    releaseFirstWrite();
    await attachPromise;

    resetBotGroupDraftStoreForTest();
    expect((await readBotGroupDraft(scope))?.text).toBe('下一条草稿 B');

    const handleB = beginBotGroupPendingSubmission(scope, { text: '下一条草稿 B' });
    settleBotGroupPendingSubmission(scope, handleB?.submissionId);
    expect(readBotGroupDraftSync(scope)).toMatchObject({
      text: '在途提交 A',
      sendAttempt: { clientId: 'cid-mandatory-a' },
    });
  });

  it('ignores corrupted storage JSON gracefully', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-bad', topicId: '' };
    saveBotGroupComposerDraft(scope, { text: 'ok' }, { immediate: true });
    await flushBotGroupDraftWrites();
    for (const key of disk.keys()) {
      if (key.includes('g-bad')) disk.set(key, '{broken-json');
    }
    resetBotGroupDraftStoreForTest();

    expect(await readBotGroupDraft(scope)).toBeUndefined();
  });

  it('distinguishes AsyncStorage read failure from an empty draft, keeps scope unhydrated, logs controlled diagnostic, and merges edits once reads recover', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-read-fail', topicId: '' };
    saveBotGroupComposerDraft(
      scope,
      { text: '磁盘原有正文', title: '磁盘原标题' },
      { immediate: true },
    );
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    let failRead = true;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
      if (failRead && key.includes('g-read-fail')) {
        throw new Error('EIO secret-user-body-leak');
      }
      return defaultGetItem(key);
    });
    try {
      await expect(readBotGroupDraft(scope)).rejects.toThrow('DRAFT_READ_FAILED');
      expect(isBotGroupDraftHydrated(scope)).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DRAFT_READ_FAILED'));
      for (const call of warnSpy.mock.calls) {
        expect(call.join(' ')).not.toContain('secret-user-body-leak');
      }

      saveBotGroupComposerDraftFields(scope, { title: '临时新标题' }, { immediate: true });
      await flushBotGroupDraftWrites();
      expect(isBotGroupDraftHydrated(scope)).toBe(false);

      failRead = false;
      const restored = await readBotGroupDraft(scope);
      expect(isBotGroupDraftHydrated(scope)).toBe(true);
      expect(restored).toMatchObject({
        text: '磁盘原有正文',
        title: '临时新标题',
      });
    } finally {
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.getItem).mockImplementation(defaultGetItem);
    }
  });

  it('propagates AsyncStorage write failure from attachBotGroupPendingSubmissionAttempt and logs controlled diagnostic without poisoning subsequent writes', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-attempt-write-fail', topicId: '' };
    const handle = beginBotGroupPendingSubmission(scope, { text: '必落盘消息' });
    expect(handle).not.toBeNull();
    await flushBotGroupDraftWrites();

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultSetItem = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    let failAttemptWrite = true;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      if (failAttemptWrite && key.includes('g-attempt-write-fail') && value.includes('cid-write-fail')) {
        throw new Error('SQLITE_FULL secret-attempt-payload');
      }
      return defaultSetItem(key, value);
    });
    const attempt = {
      text: '必落盘消息',
      division: false,
      attachmentIds: [],
      clientId: 'cid-write-fail',
    };
    try {
      await expect(
        attachBotGroupPendingSubmissionAttempt(scope, handle?.submissionId, attempt),
      ).rejects.toThrow('DRAFT_ATTEMPT_PERSIST_FAILED');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('DRAFT_ATTEMPT_PERSIST_FAILED'));
      for (const call of warnSpy.mock.calls) {
        expect(call.join(' ')).not.toContain('secret-attempt-payload');
      }

      failAttemptWrite = false;
      await attachBotGroupPendingSubmissionAttempt(scope, handle?.submissionId, attempt);
      resetBotGroupDraftStoreForTest();
      expect(await readBotGroupDraft(scope)).toMatchObject({
        text: '必落盘消息',
        sendAttempt: { clientId: 'cid-write-fail' },
      });
    } finally {
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.setItem).mockImplementation(defaultSetItem);
    }
  });

  it('retains failed debounced writes and failed removals so the next flushBotGroupDraftWrites persists them after storage recovers', async () => {
    vi.useFakeTimers();
    const scope = { deviceId: 'mac-1', groupId: 'g-retry-failed-write', topicId: '' };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultSetItem = vi.mocked(AsyncStorage.setItem).getMockImplementation()!;
    const defaultRemoveItem = vi.mocked(AsyncStorage.removeItem).getMockImplementation()!;
    let failWrite = false;
    let failRemove = false;
    vi.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => {
      if (failWrite && key.includes('g-retry-failed-write')) {
        throw new Error('transient disk full');
      }
      return defaultSetItem(key, value);
    });
    vi.mocked(AsyncStorage.removeItem).mockImplementation(async (key) => {
      if (failRemove && key.includes('g-retry-failed-write')) {
        throw new Error('transient remove error');
      }
      return defaultRemoveItem(key);
    });
    try {
      saveBotGroupComposerDraft(scope, { text: '初始已落盘草稿' }, { immediate: true });
      await flushBotGroupDraftWrites();

      failWrite = true;
      saveBotGroupComposerDraft(scope, { text: '防抖写入失败后的最新编辑' });
      await vi.advanceTimersByTimeAsync(250);
      await flushBotGroupDraftWrites();

      failWrite = false;
      await flushBotGroupDraftWrites();

      resetBotGroupDraftStoreForTest();
      expect((await readBotGroupDraft(scope))?.text).toBe('防抖写入失败后的最新编辑');

      failRemove = true;
      saveBotGroupComposerDraft(scope, { text: '' });
      await flushBotGroupDraftWrites();

      failRemove = false;
      await flushBotGroupDraftWrites();

      resetBotGroupDraftStoreForTest();
      expect(await readBotGroupDraft(scope)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.setItem).mockImplementation(defaultSetItem);
      vi.mocked(AsyncStorage.removeItem).mockImplementation(defaultRemoveItem);
    }
  });

  it('promotes and notifies the next recovered submission when the active draft is manually cleared', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-clear-promotes-recovered', topicId: '' };
    const handleA = beginBotGroupPendingSubmission(scope, { text: '待恢复提交 A' });
    expect(handleA).not.toBeNull();
    saveBotGroupComposerDraft(scope, { text: '当前草稿 B' }, { immediate: true });
    expect(failBotGroupPendingSubmission(scope, handleA?.submissionId, {
      composer: { patch: { text: '待恢复提交 A' }, expectedEpoch: handleA!.composerEpoch },
    })).toBe(false);

    const received: Array<string | undefined> = [];
    const unsubscribe = subscribeBotGroupDraft(scope, (draft) => {
      received.push(draft?.text);
    });
    try {
      saveBotGroupComposerDraft(scope, { text: '' }, { immediate: true });
      await flushBotGroupDraftWrites();
      expect(received).toEqual(['待恢复提交 A']);
      expect(readBotGroupDraftSync(scope)?.text).toBe('待恢复提交 A');
    } finally {
      unsubscribe();
    }
  });

  it('retries failed hydration reads during flushBotGroupDraftWrites so queued pre-hydration edits persist after storage recovers', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-flush-retries-failed-read', topicId: '' };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    let failRead = false;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
      if (failRead && key.includes('g-flush-retries-failed-read')) {
        throw new Error('transient storage read error');
      }
      return defaultGetItem(key);
    });
    try {
      saveBotGroupComposerDraft(scope, { text: '磁盘原有草稿', title: '原话题标题' }, { immediate: true });
      await flushBotGroupDraftWrites();
      resetBotGroupDraftStoreForTest();

      failRead = true;
      await expect(readBotGroupDraft(scope)).rejects.toThrow('DRAFT_READ_FAILED');
      saveBotGroupComposerDraftFields(scope, { text: '预水合新正文' });

      failRead = false;
      await flushBotGroupDraftWrites();

      resetBotGroupDraftStoreForTest();
      const restored = await readBotGroupDraft(scope);
      expect(restored).toMatchObject({
        text: '预水合新正文',
        title: '原话题标题',
      });
    } finally {
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.getItem).mockImplementation(defaultGetItem);
    }
  });

  it('retries failed initial hydration during flushBotGroupDraftWrites for active subscribed scopes even without queued edits', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-flush-retries-active-listener', topicId: '' };
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const defaultGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    let failRead = false;
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
      if (failRead && key.includes('g-flush-retries-active-listener')) {
        throw new Error('transient storage read error');
      }
      return defaultGetItem(key);
    });
    const received: Array<string | undefined> = [];
    let unsubscribe: (() => void) | undefined;
    try {
      saveBotGroupComposerDraft(scope, { text: '待恢复的磁盘草稿' }, { immediate: true });
      await flushBotGroupDraftWrites();
      resetBotGroupDraftStoreForTest();

      unsubscribe = subscribeBotGroupDraft(scope, (draft) => {
        received.push(draft?.text);
      });
      failRead = true;
      await expect(readBotGroupDraft(scope)).rejects.toThrow('DRAFT_READ_FAILED');
      expect(isBotGroupDraftHydrated(scope)).toBe(false);

      failRead = false;
      await flushBotGroupDraftWrites();

      expect(isBotGroupDraftHydrated(scope)).toBe(true);
      expect(received).toEqual(['待恢复的磁盘草稿']);
      expect(readBotGroupDraftSync(scope)?.text).toBe('待恢复的磁盘草稿');
    } finally {
      unsubscribe?.();
      warnSpy.mockRestore();
      vi.mocked(AsyncStorage.getItem).mockImplementation(defaultGetItem);
    }
  });

  it('preserves an orphaned pending submission in recoveredSubmissions when pre-hydration edits arrive before cold-start read resolves', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-prehydration-preserves-orphan', topicId: '' };
    const defaultGetItem = vi.mocked(AsyncStorage.getItem).getMockImplementation()!;
    beginBotGroupPendingSubmission(scope, { text: '重启前未确认提交 A' });
    await flushBotGroupDraftWrites();
    resetBotGroupDraftStoreForTest();

    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
      if (key.includes('g-prehydration-preserves-orphan')) {
        await readGate;
      }
      return defaultGetItem(key);
    });
    try {
      const readPromise = readBotGroupDraft(scope);
      saveBotGroupComposerDraftFields(scope, { text: '重启后抢先输入 B' });
      releaseRead();
      const restored = await readPromise;
      await flushBotGroupDraftWrites();

      expect(restored?.text).toBe('重启后抢先输入 B');
      expect(readBotGroupDraftSync(scope)?.text).toBe('重启后抢先输入 B');

      saveBotGroupComposerDraft(scope, { text: '' }, { immediate: true });
      await flushBotGroupDraftWrites();
      expect(readBotGroupDraftSync(scope)?.text).toBe('重启前未确认提交 A');
    } finally {
      vi.mocked(AsyncStorage.getItem).mockImplementation(defaultGetItem);
    }
  });

  it('keeps an attachment-only submission active across handoff attachment clearing until settlement promotes queued recovery', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-attach-only-active-handoff', topicId: '' };
    const token = Symbol('composer-attachments');
    const handleA = beginBotGroupPendingSubmission(scope, { text: '队列中的失败草稿 A' });
    expect(handleA).not.toBeNull();
    setBotGroupComposerHasAttachments(scope, token, true);
    expect(failBotGroupPendingSubmission(scope, handleA?.submissionId, {
      composer: { patch: { text: '队列中的失败草稿 A' }, expectedEpoch: handleA!.composerEpoch },
    })).toBe(false);

    const notified: Array<string | undefined> = [];
    const unsubscribe = subscribeBotGroupDraft(scope, (draft) => {
      notified.push(draft?.text);
    });
    try {
      const handleAttachOnly = beginBotGroupPendingSubmission(scope, { text: '' });
      expect(handleAttachOnly).not.toBeNull();

      setBotGroupComposerHasAttachments(scope, token, false, { promoteIfIdle: true });
      expect(notified).toEqual([]);
      expect(readBotGroupDraftSync(scope)).toBeUndefined();

      settleBotGroupPendingSubmission(scope, handleAttachOnly?.submissionId);
      expect(notified).toEqual(['队列中的失败草稿 A']);
      expect(readBotGroupDraftSync(scope)?.text).toBe('队列中的失败草稿 A');
    } finally {
      unsubscribe();
      setBotGroupComposerHasAttachments(scope, token, false, { promoteIfIdle: false });
    }
  });

  it('restores a failed quoted attachment-only submission atomically without attaching its quote to an older queued recovery draft', async () => {
    const scope = { deviceId: 'mac-1', groupId: 'g-atomic-quoted-attach-fail', topicId: '' };
    const handleA = beginBotGroupPendingSubmission(scope, { text: '较早失败的纯文本 A' });
    expect(handleA).not.toBeNull();
    saveBotGroupReplyQuoteDraft(scope, sampleQuote, { immediate: true });
    expect(failBotGroupPendingSubmission(scope, handleA?.submissionId, {
      composer: { patch: { text: '较早失败的纯文本 A' }, expectedEpoch: handleA!.composerEpoch },
      replyTo: { quote: null, expectedEpoch: handleA!.replyQuoteEpoch },
    })).toBe(false);

    const handleB = beginBotGroupPendingSubmission(scope, { text: '', replyTo: sampleQuote });
    expect(handleB).not.toBeNull();

    expect(failBotGroupPendingSubmission(scope, handleB?.submissionId, {
      composer: { patch: { text: '' }, expectedEpoch: handleB!.composerEpoch },
      replyTo: { quote: sampleQuote, expectedEpoch: handleB!.replyQuoteEpoch },
    })).toBe(true);

    const active = readBotGroupDraftSync(scope);
    expect(active?.text).toBe('');
    expect(active?.replyTo).toEqual(sampleQuote);

    saveBotGroupReplyQuoteDraft(scope, null, { immediate: true });
    await flushBotGroupDraftWrites();
    const promoted = readBotGroupDraftSync(scope);
    expect(promoted?.text).toBe('较早失败的纯文本 A');
    expect(promoted?.replyTo).toBeUndefined();
  });
});

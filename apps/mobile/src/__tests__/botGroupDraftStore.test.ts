import AsyncStorage from '@react-native-async-storage/async-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getMobileAuthOwner,
  invalidateMobileAuthOwnerForSwitch,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import { listBackgroundCacheFlushers } from '@/session/backgroundCacheFlushRegistry';
import {
  clearBotGroupComposerDraftIfUnchanged,
  clearBotGroupDraft,
  clearBotGroupReplyQuoteIfUnchanged,
  clearPersistedBotGroupDrafts,
  flushBotGroupDraftWrites,
  getBotGroupComposerDraftEpoch,
  getBotGroupReplyQuoteDraftEpoch,
  readBotGroupDraft,
  readBotGroupDraftSync,
  resetBotGroupDraftStoreForTest,
  saveBotGroupComposerDraft,
  saveBotGroupReplyQuoteDraft,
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

  it('supports independent composer and reply-quote conditional clears on send completion', async () => {
    const scope = { deviceId: '', groupId: 'g-epoch', topicId: '' };
    saveBotGroupComposerDraft(scope, { text: '草稿正文' }, { immediate: true });
    saveBotGroupReplyQuoteDraft(scope, sampleQuote, { immediate: true });

    const composerEpoch = getBotGroupComposerDraftEpoch(scope);
    const quoteEpoch = getBotGroupReplyQuoteDraftEpoch(scope);

    clearBotGroupReplyQuoteIfUnchanged(scope, quoteEpoch);
    expect(readBotGroupDraftSync(scope)?.replyTo).toBeUndefined();
    expect(readBotGroupDraftSync(scope)?.text).toBe('草稿正文');

    clearBotGroupComposerDraftIfUnchanged(scope, composerEpoch);
    expect(readBotGroupDraftSync(scope)).toBeUndefined();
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
});

import { describe, expect, it, vi } from 'vitest';
import type { BotGroupDetail } from '../botGroupChat.js';
import { BotGroupUnreadWindow, mergeBotGroupReadingFailures, type GroupReadingPage } from '../botGroupUnreadWindow.js';

const samplePage = (seq: number): GroupReadingPage => ({
  messages: [{
    id: `m-${seq}`,
    sequence: seq,
    serverSequence: String(seq),
    kind: 'message',
    authorKind: 'bot',
    authorName: 'Bot',
    content: `Msg ${seq}`,
    createdAt: seq * 1000,
  } as GroupReadingPage['messages'][number]],
  plans: [],
  next: String(seq + 1),
});

describe('BotGroupUnreadWindow reading position', () => {
  const latest = (count: number) => ({
    serverBacked: true, hasMoreBefore: true, serverUnread: { count, mentioned: false },
    messages: samplePage(1101).messages,
  } as BotGroupDetail);

  it('starts before a saved message even if it is read or the receipt is absent', () => {
    const group = latest(0);
    expect(new BotGroupUnreadWindow().start(group, '1200', true)).toBeNull();
    expect(new BotGroupUnreadWindow().start(group, '1200', true, undefined, '289')).toBe('288');
    expect(new BotGroupUnreadWindow().start(group, undefined, true, undefined, '1')).toBe('0');
    expect(new BotGroupUnreadWindow().start(latest(300), '900', true, undefined, '289')).toBe('288');
  });

  it('keeps the latest page when it already contains the anchor and preserves normal unread entry', () => {
    const group = latest(1000);
    expect(new BotGroupUnreadWindow().start(group, '200', true, undefined, '1101')).toBeNull();
    expect(new BotGroupUnreadWindow().start(group, '200', true, '230', '289')).toBeNull();
    expect(new BotGroupUnreadWindow().start(group, '200', true)).toBe('200');
  });
});

describe('BotGroupUnreadWindow prefetch error recovery', () => {
  it('discards an already-rejected prefetch so a subsequent verified load fetches fresh', async () => {
    const win = new BotGroupUnreadWindow();
    const fetch = vi.fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(samplePage(201));
    win.prefetch('200', fetch);
    await Promise.resolve();
    await Promise.resolve();
    await win.load('200', fetch);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(win.getSnapshot().failed).toBe(false);
    expect(win.getSnapshot().loaded).toBe(true);
    expect(win.getSnapshot().messages.map(m => m.id)).toEqual(['m-201']);
  });

  it('retries fresh once when an in-flight speculative prefetch rejects during load()', async () => {
    const win = new BotGroupUnreadWindow();
    let rejectPrefetch!: (error: Error) => void;
    const fetch = vi.fn()
      .mockImplementationOnce(() => new Promise<GroupReadingPage>((_, reject) => { rejectPrefetch = reject; }))
      .mockResolvedValueOnce(samplePage(201));
    win.prefetch('200', fetch);
    const loading = win.load('200', fetch);
    rejectPrefetch(new Error('stale offline socket'));
    await loading;
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(win.getSnapshot().failed).toBe(false);
    expect(win.getSnapshot().loaded).toBe(true);
    expect(win.getSnapshot().messages.map(m => m.id)).toEqual(['m-201']);
  });

  it('drops stale reading-window failures for source messages covered by the latest snapshot and deleted in patchMessages', async () => {
    const win = new BotGroupUnreadWindow();
    const olderFailure = {
      executionId: 'exec-old',
      epoch: 1,
      sourceMessageId: 'm-201',
      botId: 'b1',
      botName: 'Cindy',
      code: 'RATE_LIMITED' as const,
      planId: null,
      updatedAt: 1_000,
    };
    const retriedFailure = {
      executionId: 'exec-retried',
      epoch: 1,
      sourceMessageId: 'm-202',
      botId: 'b1',
      botName: 'Cindy',
      code: 'AUTH_REQUIRED' as const,
      planId: null,
      updatedAt: 2_000,
    };
    await win.load('200', async () => ({
      messages: [samplePage(201).messages[0]!, samplePage(202).messages[0]!],
      plans: [],
      executionFailures: [olderFailure, retriedFailure],
      next: null,
    }));

    expect(mergeBotGroupReadingFailures(
      [{ id: 'm-202' }],
      [],
      win.getSnapshot().executionFailures,
    )).toEqual([olderFailure]);

    win.patchMessages(messages => messages.filter(m => m.id !== 'm-201'));
    expect(win.getSnapshot().executionFailures).toEqual([retriedFailure]);
  });
});

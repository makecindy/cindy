import { describe, expect, it, vi } from 'vitest';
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

    // Once m-202 is in the latest tail snapshot with empty executionFailures (retry succeeded),
    // the stale reading failure for m-202 must disappear while m-201 (outside tail) stays.
    expect(mergeBotGroupReadingFailures(
      [{ id: 'm-202' }],
      [],
      win.getSnapshot().executionFailures,
    )).toEqual([olderFailure]);

    // Deleting m-201 from the reading window prunes its cached execution failure too.
    win.patchMessages(messages => messages.filter(m => m.id !== 'm-201'));
    expect(win.getSnapshot().executionFailures).toEqual([retriedFailure]);
  });
});

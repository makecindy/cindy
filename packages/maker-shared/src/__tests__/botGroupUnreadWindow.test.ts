import { describe, expect, it, vi } from 'vitest';
import { BotGroupUnreadWindow, type GroupReadingPage } from '../botGroupUnreadWindow.js';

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
});

import { describe, expect, it, vi } from 'vitest';
import { createOthersReadOverlay, isReadByOthers, othersReadMap, parseReadReceiptFrame, projectMessageReaders } from '../chatReadReceipts';

const frame = (data: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'ephemeral', scope: 'actor:me', actorId: 'reader', kind: 'receipt', data: typeof data === 'string' ? data : JSON.stringify(data), ...extra });

describe('read receipts', () => {
  it('compares sequences beyond the safe integer range exactly, and thread keys without case', () => {
    const positions = othersReadMap([{ thread_key: 'main', read_seq: '9007199254740993' }, { thread_key: 'ABCDEF', read_seq: '7' }])!;
    expect(isReadByOthers('9007199254740993', null, positions)).toBe(true);
    expect(isReadByOthers('9007199254740994', null, positions)).toBe(false);
    expect(isReadByOthers('5', 'abcdef', positions)).toBe(true);
    expect(isReadByOthers('5', 'AbCdEf', positions)).toBe(true);
    expect(isReadByOthers('5', 'other', positions)).toBe(false);
  });

  it('reads the author\'s private receipt frame and ignores anything else', () => {
    expect(parseReadReceiptFrame(frame({ conversationId: 'room', threadRootId: 'ROOT', readSeq: '4' }), 'me'))
      .toEqual({ readerId: 'reader', conversationId: 'room', advances: [{ key: 'root', seq: 4n }] });
    expect(parseReadReceiptFrame(frame({ conversationId: 'room', threadRootId: null, readSeq: '12' }), 'me'))
      .toEqual({ readerId: 'reader', conversationId: 'room', advances: [{ key: 'main', seq: 12n }] });
    for (const bad of [frame('{broken'), frame({ conversationId: 'room', readSeq: 12 }), frame({ readSeq: '1' }), frame({ conversationId: 'room', threadRootId: 7, readSeq: '1' }),
      frame({ conversationId: 'room', readSeq: '1' }, { kind: 'typing' }), frame({ conversationId: 'room', readSeq: '1' }, { actorId: 7 }),
      frame({ conversationId: 'room', readSeq: '1' }, { scope: 'conversation:room' }), frame({ conversationId: 'room', readSeq: '1' }, { scope: 'actor:other' }), null])
      expect(parseReadReceiptFrame(bad, 'me')).toBeNull();
  });

  it('layers receipts on a snapshot, tells which own message they read, and starts over with the next snapshot', () => {
    const overlay = createOthersReadOverlay();
    const snapshot = [{ thread_key: 'main', read_seq: '5' }];
    const own = [{ seq: '3' }, { seq: '7' }, { seq: '9' }, { seq: '4', threadRootId: 'root' }];
    expect(overlay.positions('r', snapshot, own)?.get('main')).toBe(5n);
    expect(overlay.advance('r', [{ key: 'main', seq: 6n }])).toBe(false);
    expect(overlay.advance('r', [{ key: 'main', seq: 8n }])).toBe(true);
    expect(overlay.advance('r', [{ key: 'main', seq: 8n }])).toBe(false);
    expect(overlay.advance('r', [{ key: 'root', seq: 4n }])).toBe(true);
    expect(overlay.positions('r', snapshot, own)?.get('main')).toBe(8n);
    expect(overlay.positions('r', [{ thread_key: 'main', read_seq: '2' }], own)?.get('main')).toBe(2n);
    expect(overlay.positions('r', undefined, own)).toBeNull();
    expect(overlay.advance('r', [{ key: 'main', seq: 99n }])).toBe(false);
  });

  it('calls a room stale only while my messages are unread in a snapshot that has grown old', () => {
    vi.useFakeTimers();
    try {
      const overlay = createOthersReadOverlay();
      const snapshot = [{ thread_key: 'main', read_seq: '5' }];
      expect(overlay.stale('r', 30_000)).toBe(false);
      overlay.positions('r', snapshot, [{ seq: '7' }]);
      vi.advanceTimersByTime(29_000);
      expect(overlay.stale('r', 30_000)).toBe(false);
      vi.advanceTimersByTime(2_000);
      expect(overlay.stale('r', 30_000)).toBe(true);
      overlay.advance('r', [{ key: 'main', seq: 7n }]);
      expect(overlay.stale('r', 30_000)).toBe(false);
      overlay.positions('r', [{ thread_key: 'main', read_seq: '5' }], [{ seq: '7' }]);
      expect(overlay.stale('r', 30_000)).toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('keeps what an earlier read of the room loaded when another read of it comes after', () => {
    const overlay = createOthersReadOverlay();
    const snapshot = [{ thread_key: 'main', read_seq: '5' }];
    overlay.positions('r', snapshot, [{ seq: '4', threadRootId: 'Root' }]);
    overlay.positions('r', snapshot, [{ seq: '9' }]);
    expect(overlay.advance('r', [{ key: 'root', seq: 4n }])).toBe(true);
    expect(overlay.advance('r', [{ key: 'main', seq: 9n }])).toBe(true);
    overlay.positions('r', [{ thread_key: 'main', read_seq: '5' }], [{ seq: '9' }]);
    expect(overlay.advance('r', [{ key: 'root', seq: 4n }])).toBe(false);
  });

  it('projects large-group relevant readers and unread lists while deduplicating and ignoring relevant when listed', () => {
    const members = [
      { id: 'a', kind: 'human', state: 'joined' },
      { id: 'b', kind: 'human', state: 'joined' },
      { id: 'c', kind: 'human', state: 'left' },
    ];
    const names: Record<string, string> = { a: 'Ada', b: 'Bo', c: 'Cy' };
    const large = projectMessageReaders({
      messageId: 'm1',
      eligibleCount: 180,
      readCount: 37,
      listed: false,
      readers: [],
      relevant: {
        readers: [
          { actorId: 'a', readAt: '2026-12-28T06:00:00.000Z' },
          { actorId: 'a', readAt: '2026-12-28T06:01:00.000Z' },
        ],
        unread: [
          { actorId: 'a' },
          { actorId: 'b' },
          { actorId: 'c' },
        ],
        truncated: true,
      },
    }, members, id => names[id] ?? null);
    expect(large).toEqual({
      messageId: 'm1',
      eligibleCount: 180,
      readCount: 37,
      listed: false,
      readers: [],
      relevant: {
        readers: [{ actorId: 'a', name: 'Ada', readAt: Date.parse('2026-12-28T06:00:00.000Z'), formerMember: false }],
        unread: [
          { actorId: 'b', name: 'Bo', readAt: null, formerMember: false },
          { actorId: 'c', name: 'Cy', readAt: null, formerMember: true },
        ],
        truncated: true,
      },
    });

    const small = projectMessageReaders({
      messageId: 'm2',
      eligibleCount: 5,
      readCount: 1,
      listed: true,
      readers: [{ actorId: 'a', readAt: null }],
      relevant: { readers: [], unread: [{ actorId: 'b' }] },
    }, members, id => names[id] ?? null);
    expect(small.relevant).toBeUndefined();
    expect(small.readers).toHaveLength(1);
  });
});

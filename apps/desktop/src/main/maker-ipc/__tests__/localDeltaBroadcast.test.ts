import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LOCAL_DELTA_IPC_BATCH_MS,
  LocalMakerDeltaBatcher,
  sameTurnOrigin,
} from '../localDeltaBroadcast';

type FakeScope = {
  ownerScopeKey: string;
  ownerStamp: { dataOwnerId: string; ownerGeneration: number };
};

function makeScope(ownerId: string, gen = 1): FakeScope {
  return {
    ownerScopeKey: `${ownerId}:${gen}`,
    ownerStamp: { dataOwnerId: ownerId, ownerGeneration: gen },
  };
}

describe('LocalMakerDeltaBatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('coalesces compatible streaming text deltas and preserves agentMessageId', () => {
    vi.useFakeTimers();
    const batcher = new LocalMakerDeltaBatcher();
    const sent: Array<{ payload: unknown; ownerStamp: unknown }> = [];
    const scope = makeScope('owner-a');
    const send = (payload: unknown, ownerStamp: unknown) => sent.push({ payload, ownerStamp });
    const isCurrent = () => true;

    expect(
      batcher.tryCoalesce({
        payload: {
          sessionId: 'sess-1',
          persistId: 'p-1',
          event: {
            type: 'text',
            source: 'codex',
            data: { text: 'Hel', isFinal: false, agentMessageId: 'msg-42' },
          },
        },
        ownerStamp: scope.ownerStamp,
        ownerScope: scope as never,
        send,
        isOwnerScopeCurrent: isCurrent,
      }),
    ).toBe(true);
    expect(
      batcher.tryCoalesce({
        payload: {
          sessionId: 'sess-1',
          persistId: 'p-1',
          event: {
            type: 'text',
            source: 'codex',
            data: { text: 'lo!', isFinal: false, agentMessageId: 'msg-42' },
          },
        },
        ownerStamp: scope.ownerStamp,
        ownerScope: scope as never,
        send,
        isOwnerScopeCurrent: isCurrent,
      }),
    ).toBe(true);
    expect(sent).toHaveLength(0);

    vi.advanceTimersByTime(LOCAL_DELTA_IPC_BATCH_MS);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({
      ownerStamp: scope.ownerStamp,
      payload: {
        sessionId: 'sess-1',
        persistId: 'p-1',
        event: {
          type: 'text',
          source: 'codex',
          data: { text: 'Hello!', isFinal: false, agentMessageId: 'msg-42' },
        },
      },
    });
  });

  it('does not merge subagent deltas with main-agent deltas or across differing persistId/turnOrigin', () => {
    vi.useFakeTimers();
    const batcher = new LocalMakerDeltaBatcher();
    const sent: unknown[] = [];
    const scope = makeScope('owner-a');
    const send = (payload: unknown) => sent.push(payload);

    batcher.tryCoalesce({
      payload: {
        sessionId: 'sess-1',
        persistId: 'p-1',
        event: {
          type: 'text',
          agentMeta: { parentUuid: 'tool-subagent-1' },
          turnOrigin: 'user',
          data: { text: 'sub', isFinal: false },
        },
      },
      ownerStamp: scope.ownerStamp,
      ownerScope: scope as never,
      send,
      isOwnerScopeCurrent: () => true,
    });
    batcher.tryCoalesce({
      payload: {
        sessionId: 'sess-1',
        persistId: 'p-1',
        event: {
          type: 'text',
          turnOrigin: 'user',
          data: { text: 'main', isFinal: false },
        },
      },
      ownerStamp: scope.ownerStamp,
      ownerScope: scope as never,
      send,
      isOwnerScopeCurrent: () => true,
    });
    batcher.tryCoalesce({
      payload: {
        sessionId: 'sess-1',
        event: {
          type: 'text',
          turnOrigin: 'scheduled',
          data: { text: 'other', isFinal: false },
        },
      },
      ownerStamp: scope.ownerStamp,
      ownerScope: scope as never,
      send,
      isOwnerScopeCurrent: () => true,
    });
    vi.advanceTimersByTime(LOCAL_DELTA_IPC_BATCH_MS);

    expect(sent).toHaveLength(3);
    expect((sent[0] as { event: { agentMeta?: { parentUuid?: string }; data: { text: string } } }).event.agentMeta?.parentUuid).toBe('tool-subagent-1');
    expect((sent[1] as { event: { agentMeta?: { parentUuid?: string }; data: { text: string } } }).event.agentMeta).toBeUndefined();
    expect((sent[2] as { persistId?: string; event: { turnOrigin?: unknown } }).persistId).toBeUndefined();
    expect((sent[2] as { event: { turnOrigin?: unknown } }).event.turnOrigin).toBe('scheduled');
  });

  it('drops buffered deltas when owner scope becomes stale or session is discarded before flush', () => {
    vi.useFakeTimers();
    const batcher = new LocalMakerDeltaBatcher();
    const sent: unknown[] = [];
    let currentOwner = 'owner-a:1';
    const scopeA = makeScope('owner-a', 1);

    batcher.tryCoalesce({
      payload: {
        sessionId: 'sess-owner',
        event: { type: 'text', data: { text: 'secret', isFinal: false } },
      },
      ownerStamp: scopeA.ownerStamp,
      ownerScope: scopeA as never,
      send: (payload) => sent.push(payload),
      isOwnerScopeCurrent: (scope) => (scope as unknown as FakeScope).ownerScopeKey === currentOwner,
    });
    batcher.tryCoalesce({
      payload: {
        sessionId: 'sess-cleared',
        event: { type: 'text', data: { text: 'ghost', isFinal: false } },
      },
      ownerStamp: scopeA.ownerStamp,
      ownerScope: scopeA as never,
      send: (payload) => sent.push(payload),
      isOwnerScopeCurrent: () => true,
    });

    currentOwner = 'owner-b:2';
    batcher.discardSession('sess-cleared');
    vi.advanceTimersByTime(LOCAL_DELTA_IPC_BATCH_MS);

    expect(sent).toHaveLength(0);
  });

  it('keeps another message’s buffered delta and drops only the deleted row', () => {
    vi.useFakeTimers();
    const batcher = new LocalMakerDeltaBatcher();
    const sent: Array<{ persistId?: string; event: { data: { text: string } } }> = [];
    const scope = makeScope('owner-a');
    const enqueue = (persistId: string, text: string) => batcher.tryCoalesce({
      payload: {
        sessionId: 'sess-delete',
        persistId,
        event: { type: 'text', data: { text, isFinal: false } },
      },
      ownerStamp: scope.ownerStamp,
      ownerScope: scope as never,
      send: (payload) => sent.push(payload as (typeof sent)[number]),
      isOwnerScopeCurrent: () => true,
    });

    enqueue('p-new', 'new output');
    batcher.discardMessages('sess-delete', new Set(['p-old']));
    expect(sent).toHaveLength(1);
    expect(sent[0].persistId).toBe('p-new');
    expect(sent[0].event.data.text).toBe('new output');

    enqueue('p-old', 'stale');
    batcher.discardMessages('sess-delete', new Set(['p-old']));
    expect(sent).toHaveLength(1);
  });

  it('coalesces deltas with distinct equal turnOrigin objects and splits differing ones', () => {
    vi.useFakeTimers();
    const batcher = new LocalMakerDeltaBatcher();
    const sent: Array<{ event: { turnOrigin?: unknown; data: { text: string } } }> = [];
    const scope = makeScope('owner-a');
    const enqueue = (turnOrigin: unknown, text: string) =>
      batcher.tryCoalesce({
        payload: {
          sessionId: 'sess-origin',
          event: {
            type: 'text',
            turnOrigin,
            data: { text, isFinal: false },
          },
        },
        ownerStamp: scope.ownerStamp,
        ownerScope: scope as never,
        send: (payload) => sent.push(payload as (typeof sent)[number]),
        isOwnerScopeCurrent: () => true,
      });

    enqueue({ kind: 'scheduler', scheduleId: 's-1', runId: 'r-1' }, 'chunk-1 ');
    enqueue({ runId: 'r-1', kind: 'scheduler', scheduleId: 's-1', scheduleName: undefined }, 'chunk-2');
    enqueue({ kind: 'scheduler', scheduleId: 's-1', runId: 'r-2' }, 'next-run');
    vi.advanceTimersByTime(LOCAL_DELTA_IPC_BATCH_MS);

    expect(sent).toHaveLength(2);
    expect(sent[0].event.data.text).toBe('chunk-1 chunk-2');
    expect(sent[1].event.data.text).toBe('next-run');
  });
});

describe('sameTurnOrigin', () => {
  it('compares primitives, plain objects, key order, and undefined fields without JSON serialization', () => {
    expect(sameTurnOrigin(undefined, undefined)).toBe(true);
    expect(sameTurnOrigin(null, null)).toBe(true);
    expect(sameTurnOrigin('user', 'user')).toBe(true);
    expect(sameTurnOrigin('user', { kind: 'user' })).toBe(false);
    expect(sameTurnOrigin(null, { kind: 'user' })).toBe(false);

    expect(
      sameTurnOrigin(
        { kind: 'user', surface: 'im' },
        { surface: 'im', kind: 'user' },
      ),
    ).toBe(true);
    expect(
      sameTurnOrigin(
        { kind: 'user', surface: undefined },
        { kind: 'user' },
      ),
    ).toBe(true);
    expect(
      sameTurnOrigin(
        { kind: 'user' },
        { kind: 'user', surface: undefined },
      ),
    ).toBe(true);
    expect(
      sameTurnOrigin(
        { kind: 'scheduler', scheduleId: 's-1', runId: 'r-1' },
        { kind: 'scheduler', scheduleId: 's-1', runId: 'r-2' },
      ),
    ).toBe(false);
    expect(
      sameTurnOrigin(
        { kind: 'user' },
        { kind: 'user', surface: 'im' },
      ),
    ).toBe(false);

    const nullProtoA = Object.assign(Object.create(null), { kind: 'goal', goalSessionId: 'g-1' });
    const nullProtoB = Object.assign(Object.create(null), { kind: 'goal', goalSessionId: 'g-1' });
    expect(sameTurnOrigin(nullProtoA, nullProtoB)).toBe(true);
  });

  it('handles arrays, dates, nested values, and cyclic objects safely', () => {
    expect(sameTurnOrigin(['a', 1], ['a', 1])).toBe(true);
    expect(sameTurnOrigin(['a', 1], ['a', 2])).toBe(false);
    expect(sameTurnOrigin(['a'], { 0: 'a' })).toBe(false);
    expect(sameTurnOrigin(new Date(1000), new Date(1000))).toBe(true);
    expect(sameTurnOrigin(new Date(1000), new Date(2000))).toBe(false);
    expect(sameTurnOrigin({ nested: { id: 'x' } }, { nested: { id: 'x' } })).toBe(true);
    expect(sameTurnOrigin({ nested: { id: 'x' } }, { nested: { id: 'y' } })).toBe(false);

    const cyclicA: Record<string, unknown> = { kind: 'user' };
    cyclicA.self = cyclicA;
    const cyclicB: Record<string, unknown> = { kind: 'user' };
    cyclicB.self = cyclicB;
    expect(sameTurnOrigin(cyclicA, cyclicB)).toBe(false);
  });
});

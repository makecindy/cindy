import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LOCAL_DELTA_IPC_BATCH_MS,
  LocalMakerDeltaBatcher,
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
    // Main-agent delta has no parentUuid: must flush subagent first instead of inheriting parentUuid.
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
    // Missing persistId must not merge into defined persistId.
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

    // Account switch + /clear occur inside the 8ms batch window.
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
});

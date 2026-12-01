/**
 * Idle manual compaction from the context ring runs as background work: its
 * status carries `turnScope: 'background'` so it cannot open a product turn,
 * which also keeps `isRunning` false and the composer status bar hidden. The
 * explicit `compacting` flag is then the only thing the ring can observe;
 * without it the ring sat still for the whole compaction (reported 2026-12-01
 * 22:31, ~90s between the click and the first sign of anything happening).
 *
 * The background hook feeds the same reducer the live IPC listener uses; the
 * turn-scoped cases go through the same `__applyStatusUpdateForTest` path other
 * store tests use.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { makerChatStore } from '@/lib/makerChatStore';

const SESSION_ID = 'compacting-flag-session';

afterEach(() => {
  makerChatStore.purgeSession(SESSION_ID);
});

function startIdleCompaction() {
  makerChatStore.__applyBackgroundStatusForTest(SESSION_ID, {
    status: 'Compacting context…',
    isRunning: true,
    compacting: true,
  });
}

describe('context compaction busy flag', () => {
  it('marks the ring busy for a background compaction without opening a turn', () => {
    startIdleCompaction();

    const { agentStatus } = makerChatStore.getSnapshot(SESSION_ID);
    expect(agentStatus.compacting).toBe(true);
    // The background scope deliberately keeps the product turn closed.
    expect(agentStatus.isRunning).toBe(false);
    expect(agentStatus.startedAt).toBeNull();
  });

  it('clears the flag on the terminating background status', () => {
    startIdleCompaction();

    makerChatStore.__applyBackgroundStatusForTest(SESSION_ID, {
      status: 'Done',
      isRunning: false,
      compacting: false,
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.compacting).toBe(false);
  });

  it('clears the flag when only the compact boundary arrives', () => {
    startIdleCompaction();

    makerChatStore.__applyStreamEventForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      type: 'compact_boundary',
      data: { boundaryId: 'idle-compact', trigger: 'manual', preTokens: 100, postTokens: 20 },
      turnScope: 'background',
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.compacting).toBe(false);
  });

  it('tracks a turn-scoped compaction and clears it when the turn ends', () => {
    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'Compacting context…',
      isRunning: true,
      compacting: true,
      tokenUsage: 0,
      costUsd: 0,
      contextTokens: 40_000,
      contextWindow: 200_000,
    });
    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.compacting).toBe(true);

    makerChatStore.__applyStatusUpdateForTest(SESSION_ID, {
      sessionId: SESSION_ID,
      status: 'Done',
      isRunning: false,
      tokenUsage: 0,
      costUsd: 0,
      contextTokens: 12_000,
      contextWindow: 200_000,
    });

    expect(makerChatStore.getSnapshot(SESSION_ID).agentStatus.compacting).toBe(false);
  });
});

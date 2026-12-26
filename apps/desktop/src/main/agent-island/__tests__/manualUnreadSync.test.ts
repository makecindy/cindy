import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acknowledgeAgentIslandSessionRead,
  applyAgentIslandEvent,
  applyAgentIslandInteractionRequest,
  buildAllSessionActivitySnapshots,
  createAgentIslandState,
  getAgentIslandCompletionToken,
  hydrateAgentIslandManualUnread,
  markAgentIslandSessionManualUnread,
} from '../state.js';
import {
  MANUAL_UNREAD_TTL_MS,
  readManualUnreadStore,
  writeManualUnreadStore,
} from '../manualUnreadStore.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-manual-unread-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('manual unread state and persistence', () => {
  it('marks cold and completed sessions unread with a silent completionToken and guards higher-priority states', () => {
    const state = createAgentIslandState();
    const now = 10_000;

    const cold = markAgentIslandSessionManualUnread(state, 's-cold', now);
    expect(cold.marked).toBe(true);
    expect(cold.completionToken).toMatch(/^manual:/);
    const coldSnapshot = buildAllSessionActivitySnapshots(state, now).find(
      (item) => item.sessionId === 's-cold',
    );
    expect(coldSnapshot).toMatchObject({
      sessionId: 's-cold',
      phase: 'completed',
      attention: true,
      completionToken: cold.completionToken,
      completionNotification: 'silent',
    });

    applyAgentIslandEvent(
      state,
      { sessionId: 's-running' },
      { type: 'status', data: { isRunning: true } },
      now,
    );
    expect(markAgentIslandSessionManualUnread(state, 's-running', now)).toEqual({ marked: false });

    applyAgentIslandInteractionRequest(
      state,
      { sessionId: 's-awaiting' },
      { kind: 'permission', requestId: 'req-1', toolName: 'bash', input: {} } as never,
      now,
    );
    expect(markAgentIslandSessionManualUnread(state, 's-awaiting', now)).toEqual({ marked: false });

    applyAgentIslandEvent(
      state,
      { sessionId: 's-error' },
      { type: 'status', data: { isRunning: true } },
      now,
    );
    applyAgentIslandEvent(
      state,
      { sessionId: 's-error' },
      { type: 'error', data: { message: 'boom' } },
      now + 10,
    );
    expect(markAgentIslandSessionManualUnread(state, 's-error', now + 20)).toEqual({ marked: false });
  });

  it('rejects stale expectedCompletionToken read receipts and clears on matching token', () => {
    const state = createAgentIslandState();
    const now = 20_000;

    applyAgentIslandEvent(
      state,
      { sessionId: 's-1' },
      { type: 'status', data: { isRunning: true } },
      now,
    );
    applyAgentIslandEvent(state, { sessionId: 's-1' }, { type: 'done', data: {} }, now + 10);
    const firstToken = getAgentIslandCompletionToken(state, 's-1');
    expect(firstToken).toBeTruthy();

    expect(
      acknowledgeAgentIslandSessionRead(state, 's-1', now + 20, {
        source: 'explicit',
        expectedCompletionToken: firstToken,
      }),
    ).toBe('cleared');

    const manual = markAgentIslandSessionManualUnread(state, 's-1', now + 30);
    expect(manual.marked).toBe(true);
    expect(manual.completionToken).not.toBe(firstToken);

    expect(
      acknowledgeAgentIslandSessionRead(state, 's-1', now + 40, {
        source: 'explicit',
        expectedCompletionToken: firstToken,
      }),
    ).toBe('stale-token');
    expect(
      acknowledgeAgentIslandSessionRead(state, 's-1', now + 42, {
        source: 'explicit',
      }),
    ).toBe('stale-token');
    expect(
      acknowledgeAgentIslandSessionRead(state, 's-1', now + 44, {
        source: 'passive',
      }),
    ).toBe('stale-token');
    expect(getAgentIslandCompletionToken(state, 's-1')).toBe(manual.completionToken);

    expect(
      acknowledgeAgentIslandSessionRead(state, 's-1', now + 50, {
        source: 'explicit',
        expectedCompletionToken: manual.completionToken,
      }),
    ).toBe('cleared');
    expect(getAgentIslandCompletionToken(state, 's-1')).toBeUndefined();

    const coldManual = markAgentIslandSessionManualUnread(state, 's-cold-unversioned', now + 60);
    expect(coldManual.marked).toBe(true);
    expect(
      acknowledgeAgentIslandSessionRead(state, 's-cold-unversioned', now + 65, {
        source: 'explicit',
      }),
    ).toBe('stale-token');
    expect(getAgentIslandCompletionToken(state, 's-cold-unversioned')).toBe(
      coldManual.completionToken,
    );
    expect(
      acknowledgeAgentIslandSessionRead(state, 's-cold-unversioned', now + 70, {
        source: 'explicit',
        allowUnversionedManualUnread: true,
      }),
    ).toBe('cleared');
    expect(getAgentIslandCompletionToken(state, 's-cold-unversioned')).toBeUndefined();
  });

  it('persists owner-scoped manual unread entries across restart and prunes expired entries', () => {
    const userDataDir = createTempDir();
    const now = 5_000_000_000;
    const entries = new Map([
      ['s-keep', { markedAt: now - 1_000, completionToken: 'manual:keep' }],
      ['s-expired', { markedAt: now - MANUAL_UNREAD_TTL_MS - 1_000, completionToken: 'manual:old' }],
    ]);
    writeManualUnreadStore(userDataDir, 'owner-a', entries, now);

    const loadedA = readManualUnreadStore(userDataDir, 'owner-a', now);
    expect([...loadedA.keys()]).toEqual(['s-keep']);
    expect(loadedA.get('s-keep')?.completionToken).toBe('manual:keep');
    expect(readManualUnreadStore(userDataDir, 'owner-b', now).size).toBe(0);

    const restartedState = createAgentIslandState();
    applyAgentIslandEvent(
      restartedState,
      { sessionId: 's-keep' },
      { type: 'status', data: { isRunning: true } },
      now,
    );
    expect(hydrateAgentIslandManualUnread(restartedState, loadedA.entries(), now)).toBe(false);

    const idleRestartState = createAgentIslandState();
    expect(hydrateAgentIslandManualUnread(idleRestartState, loadedA.entries(), now)).toBe(true);
    expect(getAgentIslandCompletionToken(idleRestartState, 's-keep')).toBe('manual:keep');
  });
});

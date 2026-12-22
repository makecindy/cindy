import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { chatServerAssistantSessions } from '../chatServerWorkspaces.js';

const state = vi.hoisted(() => ({ ownerRoot: '' }));
vi.mock('../../appSessionState.js', () => ({
  ownerScopedUserDataPath: (...segments: string[]) => path.join(state.ownerRoot, ...segments),
}));

it('removes main and topic assistant sessions while preserving other groups', () => {
  state.ownerRoot = mkdtempSync(path.join(os.tmpdir(), 'cindy-group-assistant-sessions-'));
  try {
    const room = '10000000-0000-4000-8000-000000000001';
    const otherRoom = '10000000-0000-4000-8000-000000000002';
    const thread = '20000000-0000-4000-8000-000000000001';
    const store = chatServerAssistantSessions('https://chat.example', 'actor', () => true);
    const other = { sessionId: 'other', projectDir: null };
    store.save({
      [room]: { sessionId: 'main', projectDir: null, previousSessionIds: ['shared-old'] },
      [`${room}:thread:${thread}`]: { sessionId: 'topic', projectDir: null, previousSessionIds: ['shared-old', 'topic-old'] },
      [`${otherRoom}:thread:${thread}`]: other,
    });

    expect(store.remove(room).sort()).toEqual(['main', 'shared-old', 'topic', 'topic-old']);
    expect(store.read()).toEqual({ [`${otherRoom}:thread:${thread}`]: other });
    expect(store.remove(room)).toEqual([]);
  } finally {
    rmSync(state.ownerRoot, { recursive: true, force: true });
  }
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createContextOverflowRollover } from '../../../maker-ipc/contextOverflowRollover.js';
import { withholdAccountMemoryIndexInSharedConversation } from '../../../maker-host/shared-conversation-memory.js';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../../ownerContext.js', async () => {
  const nodePath = await import('node:path');
  return {
    ownerScopedPath: (...parts: string[]): string => {
      if (!state.dir) throw new Error('owner context not configured');
      return nodePath.join(state.dir, ...parts);
    },
  };
});

const {
  forgetNotedChannelSessionsForTest,
  isNativeSessionCleanOfAccountIndex,
  isSharedChannelSession,
  isSharedChannelTurn,
  noteSessionStartAccountIndex,
  noteSharedChannelSession,
  sharedNativeSessionNeedsAccountIndexScrub,
  sharedSessionCarriesAccountIndex,
} = await import('../channelSessionLanes');

describe('channel shared sessions', () => {
  beforeEach(() => {
    state.dir = mkdtempSync(path.join(os.tmpdir(), 'cindy-shared-sessions-'));
    forgetNotedChannelSessionsForTest();
  });
  afterEach(() => {
    rmSync(state.dir, { recursive: true, force: true });
    state.dir = '';
  });

  it('counts a group chat, and a turn started by someone other than the owner, as shared', () => {
    expect(isSharedChannelTurn({ channelNoteSource: { chatKind: 'group' } })).toBe(true);
    expect(isSharedChannelTurn({ messageOrigin: { chat: { kind: 'group' } } })).toBe(true);
    expect(isSharedChannelTurn({
      turnPermissionPolicy: { autoReviewContext: { requesterAuthority: 'owner', source: 'group' } },
    })).toBe(true);
    expect(isSharedChannelTurn({
      turnPermissionPolicy: { autoReviewContext: { requesterAuthority: 'guest', source: 'direct' } },
    })).toBe(true);
  });

  it('leaves the owner\'s private chat, and a private chat with an unverified sender, unshared', () => {
    expect(isSharedChannelTurn({})).toBe(false);
    expect(isSharedChannelTurn({ channelNoteSource: { chatKind: 'direct' } })).toBe(false);
    expect(isSharedChannelTurn({
      turnPermissionPolicy: { autoReviewContext: { requesterAuthority: 'unknown', source: 'direct' } },
    })).toBe(false);
  });

  it('keeps the mark across an app restart', async () => {
    expect(isSharedChannelSession('group-task')).toBe(false);
    await noteSharedChannelSession('group-task');
    expect(isSharedChannelSession('group-task')).toBe(true);

    forgetNotedChannelSessionsForTest();

    expect(isSharedChannelSession('group-task')).toBe(true);
    expect(isSharedChannelSession('owner-dm-task')).toBe(false);
  });

  it('holds within the running app when the mark cannot be saved', async () => {
    state.dir = '';
    await noteSharedChannelSession('group-task');
    expect(isSharedChannelSession('group-task')).toBe(true);
  });

  it('still marks a task in the running app when the saved file is damaged, and leaves that file alone', async () => {
    const file = path.join(state.dir, 'channel-shared-sessions.json');
    writeFileSync(file, '{ not json', 'utf8');

    await noteSharedChannelSession('group-task');

    expect(isSharedChannelSession('group-task')).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('treats every task as shared after a restart when the saved file is damaged', async () => {
    await noteSharedChannelSession('group-task');
    await noteSessionStartAccountIndex('group-task', false, { shared: true });
    writeFileSync(path.join(state.dir, 'channel-shared-sessions.json'), '{ not json', 'utf8');
    forgetNotedChannelSessionsForTest();

    expect(isSharedChannelSession('group-task')).toBe(true);
    expect(isSharedChannelSession('owner-dm-task')).toBe(true);
    expect(isNativeSessionCleanOfAccountIndex('group-task')).toBe(false);
  });

  it('flags a running task that carries the account index once its conversation becomes shared', async () => {
    await noteSessionStartAccountIndex('desktop-task', true);
    expect(sharedSessionCarriesAccountIndex('desktop-task')).toBe(false);

    await noteSharedChannelSession('desktop-task');
    expect(sharedSessionCarriesAccountIndex('desktop-task')).toBe(true);

    await noteSessionStartAccountIndex('desktop-task', false, { shared: true });
    expect(sharedSessionCarriesAccountIndex('desktop-task')).toBe(false);
  });

  it('withholds while the account folder is not available yet', () => {
    state.dir = '';
    expect(isSharedChannelSession('any-task')).toBe(true);
    expect(isNativeSessionCleanOfAccountIndex('any-task')).toBe(false);
  });

  it('requires scrubbing shared ACP / Codex native sessions until started fresh without the account index', async () => {
    const acpRow = { agentKind: 'acp', sdkSessionId: 'acp-native-1', remoteHostId: null };
    const codexRow = { agentKind: 'codex', sdkSessionId: 'thread-1', remoteHostId: null };
    const ccRow = { agentKind: 'cc', sdkSessionId: 'cc-1', remoteHostId: null };

    await noteSessionStartAccountIndex('priv-acp', true);
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', acpRow)).toBe(false);

    await noteSharedChannelSession('priv-acp');
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', acpRow)).toBe(true);
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', codexRow)).toBe(true);
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', ccRow)).toBe(false);
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', { ...acpRow, sdkSessionId: null })).toBe(false);

    await noteSessionStartAccountIndex('priv-acp', false, { resumed: true, shared: true });
    expect(isNativeSessionCleanOfAccountIndex('priv-acp')).toBe(false);
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', acpRow)).toBe(true);

    forgetNotedChannelSessionsForTest();
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', acpRow)).toBe(true);

    await noteSessionStartAccountIndex('priv-acp', false, { resumed: false, shared: true });
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', acpRow)).toBe(false);
    forgetNotedChannelSessionsForTest();
    expect(sharedNativeSessionNeedsAccountIndexScrub('priv-acp', acpRow)).toBe(false);
  });

  it('reuses the clean Codex thread of a plugin group across turns and ledger reload', async () => {
    const sessionId = 'plugin-group';
    const row = { agentKind: 'codex', sdkSessionId: 'old-unverified-thread', remoteHostId: null };
    await noteSharedChannelSession(sessionId);
    forgetNotedChannelSessionsForTest();

    const getPromptIndex = vi.fn();
    const commitRebuild = vi.fn(async () => { row.sdkSessionId = ''; });
    const createRollover = () => createContextOverflowRollover({
      getSessionRow: async () => ({ ...row, status: 'active', clearedAt: null }),
      getLiveSession: () => undefined,
      getRuntimeSession: () => undefined,
      listMessages: async () => [
        { role: 'user', clientId: 'u1', content: 'Synthetic group question', createdAt: 1 },
        { role: 'assistant', clientId: 'a1', content: 'Synthetic group answer', createdAt: 2 },
      ],
      needsSharedAccountIndexRebuild: sharedNativeSessionNeedsAccountIndexScrub,
      drainPersistQueue: async () => {},
      closeSession: vi.fn(),
      findLatestRebuildMeta: async () => null,
      commitRebuild,
      setPendingHandoff: vi.fn(),
      replayUserMessage: vi.fn(),
      withCloseSuppressed: async (_, run) => run(),
      log: { info: vi.fn(), warn: vi.fn() },
    });
    const startFresh = async () => {
      const noteStartSucceeded = await withholdAccountMemoryIndexInSharedConversation(sessionId, {
        workingDir: state.dir, makerMemoryEnabled: false, makerMemoryIndexSnapshot: '',
      }, {
        isSharedSession: isSharedChannelSession,
        manager: { getPromptIndex },
        warn: vi.fn(),
        noteStart: noteSessionStartAccountIndex,
      });
      expect(isNativeSessionCleanOfAccountIndex(sessionId)).toBe(false);
      row.sdkSessionId = 'fresh-group-thread';
      await noteStartSucceeded?.();
    };
    let rollover = createRollover();
    const rebuilt: boolean[] = [];
    for (let turn = 0; turn < 4; turn += 1) {
      if (turn === 2) {
        forgetNotedChannelSessionsForTest();
        rollover = createRollover();
      }
      rebuilt.push(await rollover.prepareUnhealthySession(sessionId));
      if (!row.sdkSessionId) await startFresh();
      expect(row.sdkSessionId).toBe('fresh-group-thread');
    }
    expect(rebuilt).toEqual([true, false, false, false]);
    expect(commitRebuild).toHaveBeenCalledExactlyOnceWith(
      sessionId,
      expect.stringContaining('Synthetic group answer'),
      expect.objectContaining({ reason: 'native-session-recovery' }),
      expect.any(AbortSignal),
    );
    expect(getPromptIndex).not.toHaveBeenCalled();

    expect(sharedNativeSessionNeedsAccountIndexScrub('other-group', row, true)).toBe(true);
    expect(sharedNativeSessionNeedsAccountIndexScrub('private-chat', row)).toBe(false);
  });

  it.each([
    { makerMemoryIndexSnapshot: 'untrusted snapshot' },
    { makerMemoryEnabled: true },
    { makerMemoryScopeKey: 'bot:teammate' },
    { workingDir: undefined },
    { resumeSessionId: 'unverified-thread' },
    { remoteHostId: 'remote-host' },
  ])('does not certify a start that fails the empty-index boundary: %j', async (override) => {
    const sessionId = 'plugin-group';
    await noteSharedChannelSession(sessionId);
    const getPromptIndex = vi.fn();
    const noteStartSucceeded = await withholdAccountMemoryIndexInSharedConversation(sessionId, {
      workingDir: state.dir, makerMemoryEnabled: false, makerMemoryIndexSnapshot: '', ...override,
    }, {
      isSharedSession: isSharedChannelSession,
      manager: { getPromptIndex },
      warn: vi.fn(),
      noteStart: noteSessionStartAccountIndex,
    });
    expect(noteStartSucceeded).toBeUndefined();
    expect(isNativeSessionCleanOfAccountIndex(sessionId)).toBe(false);
    expect(getPromptIndex).not.toHaveBeenCalled();
  });

  it('keeps a failed start and a different account out of the clean ledger', async () => {
    const sessionId = 'plugin-group';
    const row = { agentKind: 'codex', sdkSessionId: 'native-thread', remoteHostId: null };
    await noteSharedChannelSession(sessionId);
    const noteStartSucceeded = await withholdAccountMemoryIndexInSharedConversation(sessionId, {
      workingDir: state.dir, makerMemoryEnabled: false, makerMemoryIndexSnapshot: '',
    }, {
      isSharedSession: isSharedChannelSession,
      manager: { getPromptIndex: vi.fn() },
      warn: vi.fn(),
      noteStart: noteSessionStartAccountIndex,
    });
    expect(sharedNativeSessionNeedsAccountIndexScrub(sessionId, row)).toBe(true);
    await noteStartSucceeded?.();
    expect(sharedNativeSessionNeedsAccountIndexScrub(sessionId, row)).toBe(false);

    const firstAccount = state.dir;
    const secondAccount = mkdtempSync(path.join(os.tmpdir(), 'cindy-shared-sessions-'));
    try {
      state.dir = secondAccount;
      expect(isNativeSessionCleanOfAccountIndex(sessionId)).toBe(false);
      expect(sharedNativeSessionNeedsAccountIndexScrub(sessionId, row, true)).toBe(true);
    } finally {
      state.dir = firstAccount;
      rmSync(secondAccount, { recursive: true, force: true });
    }
    writeFileSync(path.join(state.dir, 'channel-shared-sessions.json'), '{ not json', 'utf8');
    expect(sharedNativeSessionNeedsAccountIndexScrub(sessionId, row)).toBe(true);
  });

  it('revokes previous clean evidence for an unverified start and persists the revocation', async () => {
    const row = { agentKind: 'codex', sdkSessionId: 'replacement-thread', remoteHostId: null };
    await noteSessionStartAccountIndex('group', false, { shared: true });
    await noteSessionStartAccountIndex('group', true, { resumed: true });
    expect(sharedNativeSessionNeedsAccountIndexScrub('group', row)).toBe(true);
    forgetNotedChannelSessionsForTest();
    expect(sharedNativeSessionNeedsAccountIndexScrub('group', row)).toBe(true);

    await noteSessionStartAccountIndex('group', false, { shared: true });
    await noteSessionStartAccountIndex('group', false, { shared: false });
    forgetNotedChannelSessionsForTest();
    expect(sharedNativeSessionNeedsAccountIndexScrub('group', row)).toBe(true);
  });

  it('keeps sessions and cleanNativeSessions intact under concurrent atomic updates and ignores orphan clean entries', async () => {
    const acpRow = { agentKind: 'acp', sdkSessionId: 'acp-native-1', remoteHostId: null };
    await noteSessionStartAccountIndex('private-disabled-mem', false, { resumed: false, shared: false });
    expect(isNativeSessionCleanOfAccountIndex('private-disabled-mem')).toBe(false);

    const file = path.join(state.dir, 'channel-shared-sessions.json');
    writeFileSync(
      file,
      JSON.stringify({ sessions: ['existing-shared'], cleanNativeSessions: ['orphan-private', 'existing-shared'] }),
      'utf8',
    );
    forgetNotedChannelSessionsForTest();
    expect(isNativeSessionCleanOfAccountIndex('orphan-private')).toBe(false);
    expect(isNativeSessionCleanOfAccountIndex('existing-shared')).toBe(true);

    await Promise.all([
      noteSharedChannelSession('shared-from-desktop'),
      noteSessionStartAccountIndex('clean-from-host', false, { resumed: false, shared: true }),
    ]);

    forgetNotedChannelSessionsForTest();
    expect(isSharedChannelSession('existing-shared')).toBe(true);
    expect(isSharedChannelSession('shared-from-desktop')).toBe(true);
    expect(isSharedChannelSession('clean-from-host')).toBe(true);
    expect(isNativeSessionCleanOfAccountIndex('existing-shared')).toBe(true);
    expect(isNativeSessionCleanOfAccountIndex('clean-from-host')).toBe(true);
    expect(sharedNativeSessionNeedsAccountIndexScrub('shared-from-desktop', acpRow)).toBe(true);
    expect(sharedNativeSessionNeedsAccountIndexScrub('clean-from-host', acpRow)).toBe(false);
  });
});

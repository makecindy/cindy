import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

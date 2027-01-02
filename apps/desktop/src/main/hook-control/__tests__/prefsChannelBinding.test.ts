import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HookWorkspacePrefs, SlackHookView } from '../../../shared/hookControlIpc.js';

const tmp = vi.hoisted(() => ({ dir: '' }));

vi.mock('../../appSessionState.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(tmp.dir, ...parts),
}));

import { applyPushedWorkspacePrefs } from '../prefsChannelBinding.js';
import { adoptReadyChannels, getSharedProjectPref, setSharedProjectPref, settleSharedProjectPrefs } from '../sharedProjectPrefs.js';
import {
  getWorkspacePref,
  markWorkspacePrefsMigrated,
  reconcileWorkspacePrefsForMirror,
} from '../workspacePrefsStore.js';

const row = (teamId: string | null, model: string): HookWorkspacePrefs => ({
  workspace: 'repo', model, effort: null, agentKind: 'codex', permissionMode: 'ask', teamId,
});

const view = (serverMultiTeam: boolean) => ({
  serverMultiTeam,
  bindings: [
    { teamId: 'T1', teamName: 'one', slackUserId: 'U1', slackUserName: null, displaced: false },
    { teamId: 'T2', teamName: 'two', slackUserId: 'U1', slackUserName: null, displaced: true },
  ],
}) as unknown as SlackHookView;

describe('服务端主动推来的偏好', () => {
  beforeEach(() => {
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pushed-prefs-'));
    reconcileWorkspacePrefsForMirror('slack', [row('T1', 'old'), row('T2', 'old')]);
    markWorkspacePrefsMigrated('slack');
    adoptReadyChannels();
    setSharedProjectPref('repo', { model: 'old' });
  });

  afterEach(() => {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  });

  const push = (rows: HookWorkspacePrefs[], multiTeam = true) =>
    settleSharedProjectPrefs('slack', applyPushedWorkspacePrefs(view(multiTeam), 'slack', rows));

  it('已换到别的设备的团队改了模型，本机的共享选择和已存记录都不变', () => {
    expect(push([row('T1', 'old'), row('T2', 'elsewhere')])).toBe(false);

    expect(getSharedProjectPref('repo')?.model).toBe('old');
    expect(getWorkspacePref('slack', 'T2', 'repo')?.model).toBe('old');
  });

  it('同一次推送里仍在本机的团队照常生效', () => {
    expect(push([row('T1', 'from-slack'), row('T2', 'elsewhere')])).toBe(true);

    expect(getSharedProjectPref('repo')?.model).toBe('from-slack');
    expect(getWorkspacePref('slack', 'T1', 'repo')?.model).toBe('from-slack');
    expect(getWorkspacePref('slack', 'T2', 'repo')?.model).toBe('old');
  });

  it('不支持多团队的旧服务端照旧全部接受', () => {
    expect(push([row('T1', 'from-slack'), row('T2', 'old')], false)).toBe(true);

    expect(getSharedProjectPref('repo')?.model).toBe('from-slack');
  });
});

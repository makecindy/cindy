import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const tmp = vi.hoisted(() => ({ dir: '' }));

vi.mock('../../appSessionState.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../appSessionState.js')>(),
  ownerScopedUserDataPath: (...parts: string[]) => path.join(tmp.dir, ...parts),
}));

import {
  absorbChannelChange,
  adoptChannelPrefs,
  adoptReadyChannels,
  clearLegacyGlobalDefaultsOnce,
  getSharedProjectPref,
  listSharedProjectPrefs,
  projectSharedOntoChannel,
  rowsAfterServerSnapshot,
  setSharedProjectPref,
  stricterPermission,
} from '../sharedProjectPrefs';
import {
  applyIncomingServerWorkspacePrefs,
  clearWorkspacePrefsFor,
  getWorkspacePref,
  isSharedPrefsAdopted,
  listWorkspacePrefs,
  markWorkspacePrefsMigrated,
  moveWorkspacePrefsToRenamed,
  reconcileWorkspacePrefsForMirror,
  setWorkspacePref,
} from '../workspacePrefsStore';
import {
  clearWorkspaceProviderSourcesFor,
  getWorkspaceProviderSource,
  setWorkspaceProviderSource,
} from '../workspaceProviderSourceStore';

describe('sharedProjectPrefs', () => {
  beforeEach(() => {
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-prefs-'));
  });
  afterEach(() => {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  });

  it('并入时同一项目按 飞书 -> Telegram -> Slack -> X 取第一个配置过它的, 连同它的模型来源', () => {
    setWorkspacePref('telegram', null, 'repo', { agentKind: 'codex', model: 'tg-model' });
    setWorkspaceProviderSource('telegram', null, 'repo', 'tg-provider');
    setWorkspacePref('feishu', null, 'repo', { agentKind: 'claude-code', model: 'feishu-model' });
    setWorkspaceProviderSource('feishu', null, 'repo', 'feishu-provider');
    setWorkspacePref('slack', null, 'docs', { model: 'slack-model' });
    for (const channel of ['telegram', 'feishu', 'slack'] as const) markWorkspacePrefsMigrated(channel);

    expect(adoptReadyChannels()).toEqual(['feishu', 'telegram', 'slack']);

    expect(getSharedProjectPref('repo')).toMatchObject({ agentKind: 'claude-code', model: 'feishu-model' });
    expect(getWorkspaceProviderSource('shared', null, 'repo')).toBe('feishu-provider');
    expect(getSharedProjectPref('docs').model).toBe('slack-model');
    expect(isSharedPrefsAdopted('x')).toBe(false);
    setSharedProjectPref('repo', { model: 'edited-here' });
    expect(adoptReadyChannels()).toEqual([]);
    expect(getSharedProjectPref('repo').model).toBe('edited-here');
  });

  it('并入时权限档取各渠道显式填过的里面最严的, 没填的不算', () => {
    setWorkspacePref('feishu', null, 'repo', { model: 'm' });
    setWorkspacePref('telegram', null, 'repo', { permissionMode: 'bypassPermissions' });
    setWorkspacePref('slack', null, 'repo', { permissionMode: 'ask' });
    setWorkspacePref('x', null, 'repo', { permissionMode: 'auto' });
    for (const channel of ['feishu', 'telegram', 'slack', 'x'] as const) markWorkspacePrefsMigrated(channel);

    adoptReadyChannels();

    expect(getSharedProjectPref('repo')).toMatchObject({ model: 'm', permissionMode: 'ask' });
    expect(stricterPermission(null, 'auto')).toBe('auto');
    expect(stricterPermission('acceptEdits', 'bypassPermissions')).toBe('acceptEdits');
    expect(stricterPermission('bypassPermissions', 'some-future-mode')).toBe('some-future-mode');
  });

  it('投影让渠道行与共用那份一致并待镜像; 一致时不再产生写入', () => {
    setWorkspacePref('telegram', null, 'repo', { model: 'old-tg' });
    setWorkspacePref('telegram', null, 'gone', { model: 'cleared-later' });
    markWorkspacePrefsMigrated('telegram');
    adoptChannelPrefs('telegram');
    setSharedProjectPref('repo', { agentKind: 'codex', model: 'shared-model', permissionMode: 'ask' });
    setSharedProjectPref('gone', { model: null });

    expect(projectSharedOntoChannel('telegram', [null])).toBe(true);
    expect(getWorkspacePref('telegram', null, 'repo')).toMatchObject({
      agentKind: 'codex', model: 'shared-model', permissionMode: 'ask',
    });
    expect(getWorkspacePref('telegram', null, 'gone').model).toBeNull();
    const stored = JSON.parse(
      fs.readFileSync(path.join(tmp.dir, 'hook-workspace-prefs.json'), 'utf-8'),
    ) as { entries: Array<{ channel: string; workspace: string }> };
    expect(stored.entries.filter((row) => row.channel === 'shared').map((row) => row.workspace)).toEqual(['repo']);
    const pending = reconcileWorkspacePrefsForMirror('telegram', [
      { workspace: 'repo', model: 'old-tg', effort: null, agentKind: null, permissionMode: null },
    ]).map((candidate) => candidate.prefs.workspace);
    expect(pending).toContain('repo');
    expect(getWorkspacePref('telegram', null, 'repo').model).toBe('shared-model');

    expect(projectSharedOntoChannel('telegram', [null])).toBe(false);
    expect(projectSharedOntoChannel('slack', ['T1', 'T2', 'T1'])).toBe(true);
    expect(getWorkspacePref('slack', 'T2', 'repo').model).toBe('shared-model');
    const projected = JSON.parse(
      fs.readFileSync(path.join(tmp.dir, 'hook-workspace-prefs.json'), 'utf-8'),
    ) as { entries: Array<{ channel: string; rev: number }> };
    expect(projected.entries.filter((row) => row.channel === 'slack').map((row) => row.rev)).toEqual([1, 1]);
  });

  it('Slack team 与项目名含分隔符时仍各自保留完整投影', () => {
    setSharedProjectPref('part::repo', { model: 'm' });
    setSharedProjectPref('repo', { model: 'm' });

    expect(projectSharedOntoChannel('slack', ['T', 'T::part'])).toBe(true);
    const rows = listWorkspacePrefs('slack');
    expect(rows).toHaveLength(4);
    for (const teamId of ['T', 'T::part']) {
      expect(rows.filter((row) => row.teamId === teamId).map((row) => row.workspace)).toEqual(['part::repo', 'repo']);
    }
    expect(projectSharedOntoChannel('slack', ['T', 'T::part'])).toBe(false);
  });

  it('渠道行被服务端改动时并回共用那份并作废旧来源; 整行消失不清空', () => {
    setSharedProjectPref('repo', { agentKind: 'claude-code', model: 'm1', permissionMode: 'ask' });
    setSharedProjectPref('docs', { model: 'docs-model' });
    setWorkspaceProviderSource('shared', null, 'repo', 'provider-for-m1');
    markWorkspacePrefsMigrated('feishu');
    adoptChannelPrefs('feishu');
    projectSharedOntoChannel('feishu', [null]);
    const before = reconcileWorkspacePrefsForMirror('feishu', listWorkspacePrefs('feishu'));
    expect(before.length).toBeGreaterThan(0);
    applyIncomingServerWorkspacePrefs('feishu', listWorkspacePrefs('feishu'));
    const rowsBefore = listWorkspacePrefs('feishu');
    const rowsAfter = [
      { workspace: 'repo', agentKind: 'claude-code', model: 'm2', effort: null, permissionMode: 'ask' },
    ];

    expect(absorbChannelChange(rowsBefore, rowsAfter)).toEqual(['repo']);

    expect(getSharedProjectPref('repo')).toMatchObject({ model: 'm2', permissionMode: 'ask' });
    expect(getWorkspaceProviderSource('shared', null, 'repo')).toBeNull();
    expect(getSharedProjectPref('docs').model).toBe('docs-model');
    setWorkspaceProviderSource('shared', null, 'repo', 'provider-for-m2');
    expect(absorbChannelChange(rowsBefore, rowsAfter)).toEqual([]);
    expect(getWorkspaceProviderSource('shared', null, 'repo')).toBe('provider-for-m2');
  });

  it('排在前面的渠道晚并入时顶替原样并入的行, 但不动用户改过的行', () => {
    setWorkspacePref('telegram', null, 'repo', { agentKind: 'codex', model: 'tg-model', permissionMode: 'ask' });
    setWorkspaceProviderSource('telegram', null, 'repo', 'tg-provider');
    setWorkspacePref('telegram', null, 'edited', { model: 'tg-edited' });
    markWorkspacePrefsMigrated('telegram');
    expect(adoptReadyChannels()).toEqual(['telegram']);
    setSharedProjectPref('edited', { model: 'picked-by-user' });

    setWorkspacePref('feishu', null, 'repo', { agentKind: 'claude-code', model: 'feishu-model' });
    setWorkspacePref('feishu', null, 'edited', { model: 'feishu-edited' });
    markWorkspacePrefsMigrated('feishu');
    expect(adoptReadyChannels()).toEqual(['feishu']);

    expect(getSharedProjectPref('repo')).toMatchObject({
      agentKind: 'claude-code', model: 'feishu-model', permissionMode: 'ask',
    });
    expect(getWorkspaceProviderSource('shared', null, 'repo')).toBeNull();
    expect(getSharedProjectPref('edited').model).toBe('picked-by-user');
  });

  it('用户清空过的项目, 晚并入的渠道不会把旧值带回来', () => {
    setWorkspacePref('telegram', null, 'repo', { model: 'tg-model' });
    markWorkspacePrefsMigrated('telegram');
    adoptReadyChannels();
    setSharedProjectPref('repo', { model: null });
    expect(listSharedProjectPrefs()).toEqual([]);

    setWorkspacePref('feishu', null, 'repo', { model: 'feishu-model', permissionMode: 'ask' });
    markWorkspacePrefsMigrated('feishu');
    adoptReadyChannels();

    expect(getSharedProjectPref('repo')).toMatchObject({ model: null, permissionMode: 'ask' });
  });

  it('只选过来源、没有偏好行的项目, 来源也并入共用那份', () => {
    setWorkspaceProviderSource('telegram', null, 'source-only', 'tg-provider', 'device-1');
    markWorkspacePrefsMigrated('telegram');
    adoptReadyChannels();
    expect(getWorkspaceProviderSource('shared', null, 'source-only')).toBe('tg-provider');
  });

  it('只有来源的项目也按固定顺序归属: 前面的渠道后到会顶替, 后面的渠道后到顶替不了', () => {
    setWorkspaceProviderSource('telegram', null, 'late-feishu', 'tg-provider');
    setWorkspaceProviderSource('feishu', null, 'early-feishu', 'feishu-provider');
    markWorkspacePrefsMigrated('telegram');
    setWorkspacePref('telegram', null, 'early-feishu', { model: 'tg-model', permissionMode: 'ask' });
    expect(adoptReadyChannels()).toEqual(['telegram']);
    expect(getWorkspaceProviderSource('shared', null, 'late-feishu')).toBe('tg-provider');
    expect(getSharedProjectPref('early-feishu').model).toBe('tg-model');

    setWorkspaceProviderSource('feishu', null, 'late-feishu', 'feishu-late-provider');
    markWorkspacePrefsMigrated('feishu');
    expect(adoptReadyChannels()).toEqual(['feishu']);

    expect(getWorkspaceProviderSource('shared', null, 'late-feishu')).toBe('feishu-late-provider');
    expect(getSharedProjectPref('early-feishu')).toMatchObject({ model: null, permissionMode: 'ask' });
    expect(getWorkspaceProviderSource('shared', null, 'early-feishu')).toBe('feishu-provider');
  });

  it('渠道写满后清一个再配一个仍能对齐, 对齐后不再产生写入', () => {
    for (let index = 0; index < 256; index += 1) setSharedProjectPref(`p${index}`, { model: 'm' });
    const read = vi.spyOn(fs, 'readFileSync');
    const write = vi.spyOn(fs, 'writeFileSync');
    const storeReadCount = (): number => read.mock.calls.filter(
      ([file]) => file === path.join(tmp.dir, 'hook-workspace-prefs.json'),
    ).length;
    try {
      expect(projectSharedOntoChannel('telegram', [null])).toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
      expect(storeReadCount()).toBeLessThanOrEqual(3);
      setSharedProjectPref('p0', { model: null });
      setSharedProjectPref('replacement', { model: 'm' });
      read.mockClear();
      write.mockClear();

      expect(projectSharedOntoChannel('telegram', [null])).toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
      expect(storeReadCount()).toBeLessThanOrEqual(3);
      expect(getWorkspacePref('telegram', null, 'replacement').model).toBe('m');
      expect(getWorkspacePref('telegram', null, 'p0').model).toBeNull();
      read.mockClear();
      write.mockClear();
      expect(projectSharedOntoChannel('telegram', [null])).toBe(false);
      expect(write).not.toHaveBeenCalled();
      expect(storeReadCount()).toBeLessThanOrEqual(2);
    } finally {
      read.mockRestore();
      write.mockRestore();
    }
  });

  it('服务端快照里明确清空的行并回共用那份; 快照里没有的行不算', () => {
    setSharedProjectPref('cleared', { model: 'm1', permissionMode: 'ask' });
    setSharedProjectPref('absent', { model: 'm2' });
    const before = listSharedProjectPrefs();
    const server = [
      { workspace: 'cleared', model: null, effort: null, agentKind: null, permissionMode: null },
    ];
    expect(absorbChannelChange(before, rowsAfterServerSnapshot([], server))).toEqual(['cleared']);
    expect(listSharedProjectPrefs().map((row) => row.workspace)).toEqual(['absent']);
  });

  it('Slack 两个 workspace 各写满一百多个项目不会撞上限', () => {
    for (let index = 0; index < 130; index += 1) setSharedProjectPref(`p${index}`, { model: 'm' });
    expect(projectSharedOntoChannel('slack', ['T1', 'T2'])).toBe(true);
    expect(listWorkspacePrefs('slack').filter((row) => row.model === 'm')).toHaveLength(260);
  });

  it('项目改名后合并顺序照旧; 改名期间用户改过的配置改回原名后不会被顶替', () => {
    setWorkspacePref('telegram', null, 'app', { model: 'tg-app' });
    setWorkspacePref('telegram', null, 'tool', { model: 'tg-tool' });
    markWorkspacePrefsMigrated('telegram');
    adoptReadyChannels();

    moveWorkspacePrefsToRenamed([{ from: 'app', to: 'main' }, { from: 'tool', to: 'kit' }]);
    setSharedProjectPref('kit', { model: 'picked-by-user' });
    moveWorkspacePrefsToRenamed([{ from: 'kit', to: 'tool' }]);

    setWorkspacePref('feishu', null, 'main', { model: 'feishu-main' });
    setWorkspacePref('feishu', null, 'tool', { model: 'feishu-tool' });
    markWorkspacePrefsMigrated('feishu');
    adoptReadyChannels();

    expect(getSharedProjectPref('main').model).toBe('feishu-main');
    expect(getSharedProjectPref('tool').model).toBe('picked-by-user');
  });

  it('旧版全局默认只在升级后第一次启动时清一次', () => {
    const reset = vi.fn();
    expect(clearLegacyGlobalDefaultsOnce({ isCustomized: () => true, isUnreadable: () => false, reset })).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);

    expect(clearLegacyGlobalDefaultsOnce({ isCustomized: () => true, isUnreadable: () => false, reset })).toBe(false);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('设置文件暂时读不了时不算清过, 下次启动读到了再清', () => {
    const reset = vi.fn();
    expect(clearLegacyGlobalDefaultsOnce({ isCustomized: () => false, isUnreadable: () => true, reset })).toBe(false);
    expect(reset).not.toHaveBeenCalled();

    expect(clearLegacyGlobalDefaultsOnce({ isCustomized: () => true, isUnreadable: () => false, reset })).toBe(true);
    expect(reset).toHaveBeenCalledTimes(1);
  });

  it('从没改过全局默认的电脑不重置, 之后写入的值也不会被清', () => {
    const reset = vi.fn();
    expect(clearLegacyGlobalDefaultsOnce({ isCustomized: () => false, isUnreadable: () => false, reset })).toBe(false);
    expect(clearLegacyGlobalDefaultsOnce({ isCustomized: () => true, isUnreadable: () => false, reset })).toBe(false);
    expect(reset).not.toHaveBeenCalled();
  });

  it('移除的项目: 共用配置、各渠道行与模型来源一并清掉, 其它项目不动', () => {
    setSharedProjectPref('gone', { model: 'm1', permissionMode: 'bypassPermissions' });
    setSharedProjectPref('kept', { model: 'm2' });
    setWorkspaceProviderSource('shared', null, 'gone', 'p1');
    setWorkspaceProviderSource('telegram', null, 'gone', 'p-old');
    setWorkspaceProviderSource('shared', null, 'kept', 'p2');
    markWorkspacePrefsMigrated('telegram');
    adoptChannelPrefs('telegram');
    projectSharedOntoChannel('telegram', [null]);

    expect(clearWorkspaceProviderSourcesFor(['gone'])?.map((entry) => entry.workspace)).toEqual(['kept']);
    expect(clearWorkspacePrefsFor(['gone'])).toEqual(['telegram']);

    expect(listSharedProjectPrefs().map((row) => row.workspace)).toEqual(['kept']);
    expect(getSharedProjectPref('gone')).toMatchObject({ model: null, permissionMode: null });
    expect(getWorkspacePref('telegram', null, 'gone')).toMatchObject({ model: null, permissionMode: null });
    expect(getWorkspacePref('telegram', null, 'kept').model).toBe('m2');
    const pending = reconcileWorkspacePrefsForMirror('telegram', [
      { workspace: 'gone', model: 'm1', effort: null, agentKind: null, permissionMode: 'bypassPermissions' },
      { workspace: 'kept', model: 'm2', effort: null, agentKind: null, permissionMode: null },
    ]).map((candidate) => candidate.prefs.workspace);
    expect(pending).toContain('gone');
    expect(clearWorkspacePrefsFor(['gone'])).toEqual([]);
    expect(clearWorkspaceProviderSourcesFor(['gone'])).toBeNull();
  });

  it('移除项目之后才并入的渠道, 不会把上一个项目的配置带进同名的新项目', () => {
    setWorkspacePref('telegram', null, 'app', { model: 'tg-app' });
    markWorkspacePrefsMigrated('telegram');
    adoptReadyChannels();
    clearWorkspacePrefsFor(['app']);

    setWorkspacePref('feishu', null, 'app', { model: 'old-feishu-app', permissionMode: 'ask' });
    setWorkspacePref('feishu', null, 'other', { model: 'feishu-other' });
    markWorkspacePrefsMigrated('feishu');
    expect(adoptReadyChannels()).toEqual(['feishu']);

    expect(getSharedProjectPref('app')).toMatchObject({ model: null, permissionMode: null });
    expect(getSharedProjectPref('other').model).toBe('feishu-other');
    expect(projectSharedOntoChannel('feishu', [null])).toBe(true);
    expect(getWorkspacePref('feishu', null, 'app').model).toBeNull();
  });

  it('项目改名时共用那份跟到新名称', () => {
    setSharedProjectPref('old-name', { model: 'm1' });
    moveWorkspacePrefsToRenamed([{ from: 'old-name', to: 'new-name' }]);
    expect(listSharedProjectPrefs().map((row) => [row.workspace, row.model])).toEqual([['new-name', 'm1']]);
  });

  it('worktreeMode stays local-only, survives rename, and clears back to blank when reset', () => {
    setSharedProjectPref('p4repo', { worktreeMode: 'direct' });
    expect(getSharedProjectPref('p4repo').worktreeMode).toBe('direct');
    expect(listSharedProjectPrefs()).toEqual([
      expect.objectContaining({ workspace: 'p4repo', worktreeMode: 'direct' }),
    ]);
    expect(projectSharedOntoChannel('feishu', [null])).toBe(false);
    expect(listWorkspacePrefs('feishu')).toEqual([]);

    moveWorkspacePrefsToRenamed([{ from: 'p4repo', to: 'p4repo-renamed' }]);
    expect(getSharedProjectPref('p4repo-renamed').worktreeMode).toBe('direct');
    expect(getSharedProjectPref('p4repo').worktreeMode).toBeUndefined();

    setSharedProjectPref('p4repo-renamed', { worktreeMode: null });
    expect(getSharedProjectPref('p4repo-renamed').worktreeMode).toBeUndefined();
    expect(listSharedProjectPrefs()).toEqual([]);
  });
});

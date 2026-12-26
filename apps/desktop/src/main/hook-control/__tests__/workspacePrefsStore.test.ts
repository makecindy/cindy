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
  applyIncomingServerWorkspacePrefs,
  clearWorkspacePrefsFor,
  getWorkspacePref,
  importWorkspacePrefsIfNeeded,
  isWorkspacePrefsMirrorCandidateCurrent,
  isWorkspacePrefsMigrated,
  listWorkspacePrefs,
  markWorkspacePrefMirrored,
  moveWorkspacePrefsToRenamed,
  reconcileWorkspacePrefsForMirror,
  replaceChannelWorkspacePrefs,
  resolveWorkspacePrefOverrides,
  setWorkspacePref,
  setWorkspacePrefsBatch,
  getHostWorkspacePrefsStore,
  commitHostWorkspacePrefs,
} from '../workspacePrefsStore';
import {
  getWorkspaceProviderSource,
  moveWorkspaceProviderSourcesToRenamed,
  setWorkspaceProviderSource,
} from '../workspaceProviderSourceStore';

describe('workspacePrefsStore', () => {
  beforeEach(() => {
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wprefs-'));
  });
  afterEach(() => {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  });

  it('Host CAS keeps mirror metadata, preserves other rows, and produces a native reset tombstone', async () => {
    setWorkspacePref('slack', 'team-a', 'repo', { model: 'model-a', agentKind: 'pi' });
    setWorkspacePref('telegram', null, 'repo', { model: 'model-b' });
    const store = getHostWorkspacePrefsStore(); const first = store.inspect();
    if(first.status !== 'ready') throw new Error('fixture');
    const beforeOther = first.value.entries.find(row => row.channel === 'telegram');
    const result = await commitHostWorkspacePrefs([{channel:'slack',teamId:'team-a',workspace:'repo',patch:{effort:'high'}}],{expectedRevision:first.revision});
    expect(result.value.entries.find(row=>row.channel==='telegram')).toEqual(beforeOther);
    expect(result.value.entries.find(row=>row.channel==='slack')).toMatchObject({model:'model-a',effort:'high',dirty:true,dirtyPatch:{model:'model-a',effort:'high'},rev:2});
    await expect(commitHostWorkspacePrefs([{channel:'telegram',teamId:null,workspace:'repo',patch:{model:'stale'}}],{expectedRevision:first.revision})).rejects.toMatchObject({code:'CONFLICT'});
    const reset=await commitHostWorkspacePrefs([{channel:'slack',teamId:'team-a',workspace:'repo',patch:{model:null,agentKind:null,effort:null,permissionMode:null}}],{expectedRevision:result.revision});
    expect(reset.value.entries.find(row=>row.channel==='slack')).toMatchObject({model:null,agentKind:null,effort:null,permissionMode:null,dirty:true,rev:3});
    expect(getWorkspacePref('telegram',null,'repo').model).toBe('model-b');
  });
  it('写读一条偏好；不同渠道/目录互不串', () => {
    setWorkspacePref('slack', null, 'chat', { model: 'claude-opus-4-8', agentKind: 'claude-code' });
    setWorkspacePref('telegram', null, 'chat', { model: 'gpt-5.5', agentKind: 'codex' });
    setWorkspacePref('feishu', null, 'chat', { model: 'gpt-5.5-mini', agentKind: 'codex' });
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('claude-opus-4-8');
    expect(getWorkspacePref('telegram', null, 'chat').model).toBe('gpt-5.5');
    expect(getWorkspacePref('feishu', null, 'chat').model).toBe('gpt-5.5-mini');
    expect(getWorkspacePref('slack', null, 'repo').model).toBeNull();
  });

  it('teamId 精确匹配优先，null 行兜底', () => {
    setWorkspacePref('slack', null, 'repo', { model: 'sonnet' });
    setWorkspacePref('slack', 'T1', 'repo', { model: 'opus' });
    expect(getWorkspacePref('slack', 'T1', 'repo').model).toBe('opus');
    expect(getWorkspacePref('slack', 'T2', 'repo').model).toBe('sonnet');
  });

  it('新建 team 专属行时从 null 兜底继承未改字段', () => {
    setWorkspacePref('slack', null, 'repo', {
      model: 'sonnet',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
    const written = setWorkspacePref('slack', 'T1', 'repo', { model: 'opus' });
    expect(getWorkspacePref('slack', 'T1', 'repo')).toMatchObject({
      model: 'opus',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
    expect(getWorkspacePref('slack', null, 'repo')).toMatchObject({
      model: 'sonnet',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
    expect(written.row).toEqual({
      workspace: 'repo',
      model: 'opus',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
      teamId: 'T1',
    });
  });

  it('新建 team 行继承 dirty null 兜底尚未镜像的本地字段', () => {
    reconcileWorkspacePrefsForMirror('slack', []);
    setWorkspacePref('slack', null, 'repo', { effort: 'high' });
    setWorkspacePref('slack', 'T1', 'repo', { model: 'team-model' });

    const candidates = reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'repo',
        model: 'fallback-model',
        effort: 'low',
        agentKind: 'claude-code',
        permissionMode: 'ask',
        teamId: null,
      },
      {
        workspace: 'repo',
        model: 'old-team-model',
        effort: 'low',
        agentKind: 'codex',
        permissionMode: 'full',
        teamId: 'T1',
      },
    ]);

    expect(candidates.find((candidate) => candidate.prefs.teamId === 'T1')).toMatchObject({
      prefs: {
        workspace: 'repo',
        model: 'team-model',
        effort: 'high',
        agentKind: 'codex',
        permissionMode: 'full',
        teamId: 'T1',
      },
    });
  });

  it('四个字段都清空则保留墓碑，不丢键', () => {
    setWorkspacePref('x', null, 'chat', { model: 'grok-4', agentKind: 'pi' });
    setWorkspacePref('x', null, 'chat', {
      model: null,
      agentKind: null,
      effort: null,
      permissionMode: null,
    });
    expect(listWorkspacePrefs('x')).toEqual([
      {
        workspace: 'chat',
        model: null,
        effort: null,
        agentKind: null,
        permissionMode: null,
        teamId: null,
      },
    ]);
  });

  it('未迁移时按目录合并：本地已写的键保留，其它目录仍从 server 补进', () => {
    importWorkspacePrefsIfNeeded('slack', [
      {
        workspace: 'chat',
        model: 'from-server',
        effort: null,
        agentKind: 'claude-code',
        permissionMode: null,
      },
    ]);
    expect(isWorkspacePrefsMigrated('slack')).toBe(true);
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('from-server');

    setWorkspacePref('telegram', null, 'chat', { model: 'local-first' });
    importWorkspacePrefsIfNeeded('telegram', [
      {
        workspace: 'chat',
        model: 'from-server',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
      {
        workspace: 'repo',
        model: 'server-repo',
        effort: null,
        agentKind: 'codex',
        permissionMode: null,
      },
    ]);
    expect(getWorkspacePref('telegram', null, 'chat').model).toBe('local-first');
    expect(getWorkspacePref('telegram', null, 'repo').model).toBe('server-repo');
    expect(isWorkspacePrefsMigrated('telegram')).toBe(true);
  });

  it('迁移完成后重连仍导入 /model 在远端新增的目录偏好，供 /new 使用', () => {
    reconcileWorkspacePrefsForMirror('slack', []);
    expect(isWorkspacePrefsMigrated('slack')).toBe(true);

    const candidates = reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'repo',
        model: 'from-model-command',
        effort: 'high',
        agentKind: 'claude-code',
        permissionMode: 'ask',
        teamId: 'T1',
      },
    ]);

    const local = getWorkspacePref('slack', 'T1', 'repo');
    expect(local.model).toBe('from-model-command');
    expect(
      resolveWorkspacePrefOverrides(
        local,
        {
          agentKind: null,
          model: null,
          effort: null,
          permissionMode: null,
        },
        true,
      ),
    ).toEqual({
      agentKind: 'claude-code',
      model: 'from-model-command',
      effort: 'high',
      permissionMode: 'ask',
    });
    expect(candidates).toEqual([]);
  });

  it('首次迁移只回写既有本地正本，不回写刚导入的 server clean 行', () => {
    const localWrite = setWorkspacePref('slack', null, 'chat', {
      model: 'local-model',
      agentKind: 'claude-code',
    });

    const candidates = reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'chat',
        model: 'stale-server-model',
        effort: null,
        agentKind: 'codex',
        permissionMode: null,
      },
      {
        workspace: 'repo',
        model: 'server-only-model',
        effort: 'high',
        agentKind: 'codex',
        permissionMode: 'ask',
      },
    ]);

    expect(candidates).toEqual([
      {
        prefs: {
          workspace: 'chat',
          model: 'local-model',
          effort: null,
          agentKind: 'claude-code',
          permissionMode: null,
          teamId: null,
        },
        rev: localWrite.rev,
      },
    ]);
    expect(getWorkspacePref('slack', null, 'repo').model).toBe('server-only-model');
    expect(isWorkspacePrefsMirrorCandidateCurrent('slack', candidates[0]!)).toBe(true);

    markWorkspacePrefMirrored('slack', null, 'chat', localWrite.rev);
    expect(isWorkspacePrefsMirrorCandidateCurrent('slack', candidates[0]!)).toBe(false);
  });

  it('首次迁移导入 server 的 team 清空行，继续遮住 null-team 兜底', () => {
    const candidates = reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'repo',
        model: 'fallback-model',
        effort: 'high',
        agentKind: 'claude-code',
        permissionMode: 'ask',
        teamId: null,
      },
      {
        workspace: 'repo',
        model: null,
        effort: null,
        agentKind: null,
        permissionMode: null,
        teamId: 'T1',
      },
    ]);

    expect(getWorkspacePref('slack', 'T1', 'repo').model).toBeNull();
    expect(getWorkspacePref('slack', 'T2', 'repo').model).toBe('fallback-model');
    expect(candidates).toEqual([]);
  });

  it('server 全量快照不复活本机墓碑，也不丢掉未镜像的本机实值', () => {
    setWorkspacePref('slack', null, 'chat', { model: 'local-chat' });
    setWorkspacePref('slack', null, 'repo', {
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'repo',
        model: 'resurrect-me',
        effort: null,
        agentKind: 'claude-code',
        permissionMode: null,
      },
      {
        workspace: 'other',
        model: 'from-card',
        effort: null,
        agentKind: 'codex',
        permissionMode: null,
      },
    ]);
    expect(getWorkspacePref('slack', null, 'repo').model).toBeNull();
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('local-chat');
    expect(getWorkspacePref('slack', null, 'other').model).toBe('from-card');
  });

  it('过期镜像回执不能清掉更新的墓碑', () => {
    const live = setWorkspacePref('slack', null, 'chat', { model: 'opus' });
    const cleared = setWorkspacePref('slack', null, 'chat', {
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    markWorkspacePrefMirrored('slack', null, 'chat', live.rev);
    expect(listWorkspacePrefs('slack')).toEqual([
      {
        workspace: 'chat',
        model: null,
        effort: null,
        agentKind: null,
        permissionMode: null,
        teamId: null,
      },
    ]);
    markWorkspacePrefMirrored('slack', null, 'chat', cleared.rev);
    expect(listWorkspacePrefs('slack')).toEqual([]);
  });

  it('镜像确认后丢掉墓碑，后续卡片写入可以进本机', () => {
    const written = setWorkspacePref('slack', null, 'repo', {
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    expect(listWorkspacePrefs('slack').map((e) => e.workspace)).toEqual(['repo']);
    markWorkspacePrefMirrored('slack', null, 'repo', written.rev);
    expect(listWorkspacePrefs('slack')).toEqual([]);

    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'repo',
        model: 'from-card',
        effort: null,
        agentKind: 'claude-code',
        permissionMode: null,
      },
    ]);
    expect(getWorkspacePref('slack', null, 'repo').model).toBe('from-card');
  });

  it('team 清空镜像成功后仍保留墓碑，避免重新继承 null 兜底', () => {
    setWorkspacePref('slack', null, 'repo', {
      model: 'sonnet',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
    const cleared = setWorkspacePref('slack', 'T1', 'repo', {
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });

    markWorkspacePrefMirrored('slack', 'T1', 'repo', cleared.rev);

    expect(getWorkspacePref('slack', 'T1', 'repo')).toMatchObject({
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    expect(getWorkspacePref('slack', 'T2', 'repo')).toMatchObject({
      model: 'sonnet',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
  });

  it('server 快照省略已清空的 team 键时仍保留墓碑，直到 null 兜底消失', () => {
    reconcileWorkspacePrefsForMirror('slack', []);
    const fallback = setWorkspacePref('slack', null, 'repo', {
      model: 'sonnet',
      agentKind: 'claude-code',
    });
    markWorkspacePrefMirrored('slack', null, 'repo', fallback.rev);
    const cleared = setWorkspacePref('slack', 'T1', 'repo', {
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    markWorkspacePrefMirrored('slack', 'T1', 'repo', cleared.rev);

    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'repo',
        model: 'sonnet',
        effort: null,
        agentKind: 'claude-code',
        permissionMode: null,
        teamId: null,
      },
    ]);

    expect(getWorkspacePref('slack', 'T1', 'repo').model).toBeNull();
    expect(getWorkspacePref('slack', 'T2', 'repo').model).toBe('sonnet');
    expect(
      reconcileWorkspacePrefsForMirror('slack', [
        {
          workspace: 'repo',
          model: 'sonnet',
          effort: null,
          agentKind: 'claude-code',
          permissionMode: null,
          teamId: null,
        },
      ]),
    ).toEqual([]);

    applyIncomingServerWorkspacePrefs('slack', []);
    expect(listWorkspacePrefs('slack')).toEqual([]);
  });

  it('dirty 墓碑不因快照省略而丢失，直到镜像回执确认', () => {
    const cleared = setWorkspacePref('slack', null, 'repo', {
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    setWorkspacePref('slack', null, 'chat', { model: 'keep-me' });
    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'chat',
        model: 'keep-me',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
    ]);
    expect(
      listWorkspacePrefs('slack')
        .map((e) => e.workspace)
        .sort(),
    ).toEqual(['chat', 'repo']);
    expect(getWorkspacePref('slack', null, 'repo').model).toBeNull();

    markWorkspacePrefMirrored('slack', null, 'repo', cleared.rev);
    expect(listWorkspacePrefs('slack').map((e) => e.workspace)).toEqual(['chat']);

    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'repo',
        model: 'from-card',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
      {
        workspace: 'chat',
        model: 'keep-me',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
    ]);
    expect(getWorkspacePref('slack', null, 'repo').model).toBe('from-card');
  });

  it('全量快照含同一键时，未镜像实值仍保留，不被 server 旧值盖掉', () => {
    setWorkspacePref('slack', null, 'chat', { model: 'offline-edit' });
    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'chat',
        model: 'stale-server',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
      {
        workspace: 'other',
        model: 'from-card',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
    ]);
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('offline-edit');
    expect(getWorkspacePref('slack', null, 'other').model).toBe('from-card');
  });

  it('已同步实值在卡片快照省略该键时删除；未镜像实值保留', () => {
    const synced = setWorkspacePref('slack', null, 'repo', { model: 'old-local' });
    markWorkspacePrefMirrored('slack', null, 'repo', synced.rev);
    setWorkspacePref('slack', null, 'chat', { model: 'dirty-local' });
    applyIncomingServerWorkspacePrefs('slack', [
      {
        workspace: 'other',
        model: 'from-card',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
    ]);
    expect(getWorkspacePref('slack', null, 'repo').model).toBeNull();
    expect(listWorkspacePrefs('slack').map((e) => e.workspace).sort()).toEqual(['chat', 'other']);
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('dirty-local');
  });

  it('远端删除行后 partial patch 只复写本地实际修改的字段', () => {
    reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'repo',
        model: 'old-model',
        effort: 'high',
        agentKind: 'claude-code',
        permissionMode: 'ask',
      },
    ]);
    setWorkspacePref('slack', null, 'repo', { model: 'new-local-model' });

    const candidates = reconcileWorkspacePrefsForMirror('slack', []);

    expect(candidates).toEqual([
      {
        prefs: {
          workspace: 'repo',
          model: 'new-local-model',
          effort: null,
          agentKind: null,
          permissionMode: null,
          teamId: null,
        },
        rev: 1,
      },
    ]);
  });

  it('远端省略 team 行但仍有 null-team 兜底时保留兜底的未改字段', () => {
    reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'repo',
        model: 'old-team-model',
        effort: 'low',
        agentKind: 'codex',
        permissionMode: 'ask',
        teamId: 'T1',
      },
    ]);
    setWorkspacePref('slack', 'T1', 'repo', { model: 'new-team-model' });

    const candidates = reconcileWorkspacePrefsForMirror('slack', [
      {
        workspace: 'repo',
        model: 'fallback-model',
        effort: 'high',
        agentKind: 'claude-code',
        permissionMode: 'full',
        teamId: null,
      },
    ]);

    expect(candidates).toEqual([
      {
        prefs: {
          workspace: 'repo',
          model: 'new-team-model',
          effort: 'high',
          agentKind: 'claude-code',
          permissionMode: 'full',
          teamId: 'T1',
        },
        rev: 1,
      },
    ]);
  });

  it('replaceChannel 只替换该渠道，并丢掉空白/非法别名', () => {
    setWorkspacePref('slack', null, 'keep-me', { model: 'slack-old' });
    setWorkspacePref('x', null, 'chat', { model: 'x-keep' });
    replaceChannelWorkspacePrefs('slack', [
      {
        workspace: 'chat',
        model: 'slack-new',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
      {
        workspace: '/not/a/name',
        model: 'nope',
        effort: null,
        agentKind: null,
        permissionMode: null,
      },
      { workspace: 'empty', model: null, effort: null, agentKind: null, permissionMode: null },
    ]);
    expect(listWorkspacePrefs('slack').map((e) => e.workspace)).toEqual(['chat']);
    expect(getWorkspacePref('x', null, 'chat').model).toBe('x-keep');
  });

  it('项目改名: 偏好挪到新名称并等待镜像, 旧名称收成清空墓碑, 重复执行不再变化', () => {
    setWorkspacePref('feishu', null, 'xdmaker', { model: 'm1', permissionMode: 'default' });
    setWorkspacePref('slack', 'T1', 'xdmaker', { model: 'm2' });
    setWorkspacePref('telegram', null, 'other', { model: 'keep' });

    const touched = moveWorkspacePrefsToRenamed([{ from: 'xdmaker', to: '主仓库' }]);
    expect([...touched].sort()).toEqual(['feishu', 'slack']);
    expect(getWorkspacePref('feishu', null, '主仓库')).toMatchObject({
      model: 'm1',
      permissionMode: 'default',
    });
    expect(getWorkspacePref('slack', 'T1', '主仓库')).toMatchObject({ model: 'm2', teamId: 'T1' });
    expect(getWorkspacePref('feishu', null, 'xdmaker')).toMatchObject({ model: null, permissionMode: null });
    expect(getWorkspacePref('telegram', null, 'other').model).toBe('keep');
    const mirror = reconcileWorkspacePrefsForMirror('feishu', []).map((row) => row.prefs);
    expect(mirror).toContainEqual(expect.objectContaining({ workspace: '主仓库', model: 'm1' }));
    expect(mirror).toContainEqual(expect.objectContaining({ workspace: 'xdmaker', model: null }));

    expect(moveWorkspacePrefsToRenamed([{ from: 'xdmaker', to: '主仓库' }])).toEqual([]);
  });

  it('项目离线改名又改回原名: 偏好回到原名下, 不被残留的清空墓碑挡住', () => {
    setWorkspacePref('feishu', null, 'app', { model: 'm1', permissionMode: 'default' });
    moveWorkspacePrefsToRenamed([{ from: 'app', to: 'main' }]);
    expect(getWorkspacePref('feishu', null, 'app').model).toBeNull();

    moveWorkspacePrefsToRenamed([{ from: 'main', to: 'app' }]);
    expect(getWorkspacePref('feishu', null, 'app')).toMatchObject({
      model: 'm1',
      permissionMode: 'default',
    });
    expect(getWorkspacePref('feishu', null, 'main').model).toBeNull();
  });

  it('项目改名: 用户在新名称下主动清空的设置不被旧名称的值盖回去', () => {
    setWorkspacePref('feishu', null, 'main', { model: 'tmp' });
    setWorkspacePref('feishu', null, 'main', { model: null });
    setWorkspacePref('feishu', null, 'app', { model: 'old', permissionMode: 'default' });

    moveWorkspacePrefsToRenamed([{ from: 'app', to: 'main' }]);
    expect(getWorkspacePref('feishu', null, 'main')).toMatchObject({
      model: null,
      permissionMode: null,
    });
    expect(getWorkspacePref('feishu', null, 'app').model).toBeNull();
  });

  it('偏好表已满时项目改名仍能把偏好挪过去', () => {
    for (let index = 0; index < 256; index += 1) {
      setWorkspacePref('feishu', null, `p${index}`, { model: 'm' });
    }
    expect(moveWorkspacePrefsToRenamed([{ from: 'p0', to: 'renamed' }])).toEqual(['feishu']);
    expect(getWorkspacePref('feishu', null, 'renamed').model).toBe('m');

    expect(setWorkspacePrefsBatch('feishu', [
      { teamId: null, workspace: 'overflow', patch: { model: 'm' } },
      { teamId: null, workspace: 'p1', patch: { model: null } },
      { teamId: null, workspace: 'replacement', patch: { model: 'm' } },
    ])).toBe(true);
    expect(getWorkspacePref('feishu', null, 'overflow').model).toBeNull();
    expect(getWorkspacePref('feishu', null, 'p1').model).toBeNull();
    expect(getWorkspacePref('feishu', null, 'replacement').model).toBe('m');
    const before = fs.readFileSync(path.join(tmp.dir, 'hook-workspace-prefs.json'), 'utf-8');
    expect(() => setWorkspacePrefsBatch('feishu', [
      { teamId: null, workspace: 'overflow', patch: { model: 'm' } },
    ])).toThrow('too many workspace prefs entries');
    expect(fs.readFileSync(path.join(tmp.dir, 'hook-workspace-prefs.json'), 'utf-8')).toBe(before);
  });

  it('批量偏好原子替换失败时不发布任何一行', () => {
    setWorkspacePref('telegram', null, 'repo', { model: 'old' });
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('injected rename failure');
    });
    try {
      expect(() => setWorkspacePrefsBatch('telegram', [
        { teamId: null, workspace: 'repo', patch: { model: 'new' } },
        { teamId: null, workspace: 'another', patch: { model: 'm' } },
      ])).toThrow('injected rename failure');
    } finally {
      rename.mockRestore();
    }
    expect(getWorkspacePref('telegram', null, 'repo').model).toBe('old');
    expect(getWorkspacePref('telegram', null, 'another').model).toBeNull();
  });

  it('项目改名: 新名称下已有偏好时不覆盖; 来源偏好一并挪过去', () => {
    setWorkspacePref('feishu', null, 'xdmaker', { model: 'old' });
    setWorkspacePref('feishu', null, '主仓库', { model: 'new' });
    setWorkspaceProviderSource('feishu', null, 'xdmaker', 'provider-1');

    moveWorkspacePrefsToRenamed([{ from: 'xdmaker', to: '主仓库' }]);
    expect(getWorkspacePref('feishu', null, '主仓库').model).toBe('new');
    expect(getWorkspacePref('feishu', null, 'xdmaker').model).toBeNull();

    expect(moveWorkspaceProviderSourcesToRenamed([{ from: 'xdmaker', to: '主仓库' }])).not.toBeNull();
    expect(getWorkspaceProviderSource('feishu', null, '主仓库')).toBe('provider-1');
    expect(getWorkspaceProviderSource('feishu', null, 'xdmaker')).toBeNull();
    expect(moveWorkspaceProviderSourcesToRenamed([{ from: 'xdmaker', to: '主仓库' }])).toBeNull();
  });

  it('损坏文件宽容为空表', () => {
    fs.writeFileSync(path.join(tmp.dir, 'hook-workspace-prefs.json'), '{broken');
    expect(listWorkspacePrefs('slack')).toEqual([]);
    setWorkspacePref('slack', null, 'chat', { model: 'ok' });
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('ok');
  });
});

describe('resolveWorkspacePrefOverrides', () => {
  const dispatched = {
    agentKind: 'codex',
    model: 'gpt-5.5',
    effort: 'low',
    permissionMode: 'ask',
  };

  it('本机显式字段压过 dispatch', () => {
    expect(
      resolveWorkspacePrefOverrides(
        {
          workspace: 'chat',
          model: 'opus',
          effort: null,
          agentKind: 'claude-code',
          permissionMode: null,
        },
        dispatched,
        true,
      ),
    ).toEqual({
      agentKind: 'claude-code',
      model: 'opus',
      effort: null,
      permissionMode: null,
    });
  });

  it('迁完之后 null 不再回落 dispatch', () => {
    expect(
      resolveWorkspacePrefOverrides(
        {
          workspace: 'chat',
          model: null,
          effort: null,
          agentKind: null,
          permissionMode: null,
        },
        dispatched,
        true,
      ),
    ).toEqual({
      agentKind: null,
      model: null,
      effort: null,
      permissionMode: null,
    });
  });

  it('尚未迁移时允许沿用 dispatch（升级窗口）', () => {
    expect(resolveWorkspacePrefOverrides(null, dispatched, false)).toEqual(dispatched);
  });
});

describe('server 快照改模型时清理配对来源(issue #5912)', () => {
  beforeEach(() => {
    tmp.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wprefs-src-'));
  });
  afterEach(() => {
    fs.rmSync(tmp.dir, { recursive: true, force: true });
  });

  const row = (workspace: string, model: string | null) => ({
    workspace,
    model,
    effort: null,
    agentKind: model === null ? null : 'claude-code',
    permissionMode: null,
  });
  const syncedPref = (workspace: string, model: string) => {
    const saved = setWorkspacePref('x', null, workspace, { model, agentKind: 'codex' });
    markWorkspacePrefMirrored('x', null, workspace, saved.rev);
  };

  it('主动推送清空 / 改掉已同步的目录模型: 同键来源清除, 模型未变的目录来源保留', () => {
    syncedPref('chat', 'gpt-test');
    syncedPref('repo', 'gpt-test');
    syncedPref('same', 'gpt-test');
    setWorkspaceProviderSource('x', null, 'chat', 'openai');
    setWorkspaceProviderSource('x', null, 'repo', 'openai');
    setWorkspaceProviderSource('x', null, 'same', 'openai');

    applyIncomingServerWorkspacePrefs('x', [
      row('repo', 'claude-test'),
      { ...row('same', 'gpt-test'), agentKind: 'codex' },
    ]);

    expect(getWorkspaceProviderSource('x', null, 'chat')).toBeNull();
    expect(getWorkspaceProviderSource('x', null, 'repo')).toBeNull();
    expect(getWorkspaceProviderSource('x', null, 'same')).toBe('openai');
  });

  it('重连镜像(reconcile)落快照同样清理: 离线期间 /model 改了模型', () => {
    reconcileWorkspacePrefsForMirror('x', []);
    syncedPref('chat', 'gpt-test');
    setWorkspaceProviderSource('x', null, 'chat', 'openai');

    reconcileWorkspacePrefsForMirror('x', [row('chat', 'claude-test')]);

    expect(getWorkspacePref('x', null, 'chat').model).toBe('claude-test');
    expect(getWorkspaceProviderSource('x', null, 'chat')).toBeNull();
  });

  it('本机尚未镜像的写入优先, 快照不改模型, 刚选的来源不被清', () => {
    setWorkspacePref('x', null, 'chat', { model: 'gpt-test', agentKind: 'codex' });
    setWorkspaceProviderSource('x', null, 'chat', 'openai');

    applyIncomingServerWorkspacePrefs('x', [row('chat', 'claude-test')]);

    expect(getWorkspacePref('x', null, 'chat').model).toBe('gpt-test');
    expect(getWorkspaceProviderSource('x', null, 'chat')).toBe('openai');
  });

  it('桌面路径读取失败时拒绝覆盖其余项目偏好，恢复后正常写入', () => {
    setWorkspacePref('slack', null, 'chat', { model: 'model-chat' });
    setWorkspacePref('telegram', null, 'repo', { model: 'model-repo' });
    const target = path.join(tmp.dir, 'hook-workspace-prefs.json');
    const beforeBytes = fs.readFileSync(target);
    const orig = fs.readFileSync.bind(fs);
    const spy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (p === target) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return orig(p, opts as never);
    }) as typeof fs.readFileSync);

    try {
      expect(listWorkspacePrefs('slack')).toEqual([]);
      expect(() => setWorkspacePref('slack', null, 'chat', { model: 'changed' })).toThrow(/EMFILE/);
      expect(() => moveWorkspacePrefsToRenamed([{ from: 'repo', to: 'repo2' }])).toThrow(/EMFILE/);
      expect(() => clearWorkspacePrefsFor(['repo'])).toThrow(/EMFILE/);
    } finally {
      spy.mockRestore();
    }

    expect(fs.readFileSync(target).equals(beforeBytes)).toBe(true);
    setWorkspacePref('slack', null, 'chat', { model: 'updated-chat' });
    expect(getWorkspacePref('slack', null, 'chat').model).toBe('updated-chat');
    expect(getWorkspacePref('telegram', null, 'repo').model).toBe('model-repo');
  });
});

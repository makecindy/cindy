import { captureNewSessionOwner } from '@/session/newSessionForm';
import { accountVaultKey } from '@cindy/auth-client';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const store = vi.hoisted(() => new Map<string, string>());

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => store.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      store.delete(key);
    }),
  },
}));

describe('newSessionPreferenceStore', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    store.clear();
    const { clearNewSessionPreferences } = await import('@/session/newSessionPreferenceStore');
    await clearNewSessionPreferences();
    store.clear();
    setMobileAuthOwner('account-a');
  });

  it('isolates directories on the same device across accounts and signed-out reads', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'shared-device', workingDir: '/account-a/private' } });
    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({});
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'shared-device', workingDir: '/account-b/private' } });
    setMobileAuthOwner(null);
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({});
    setMobileAuthOwner('account-a');
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({ 'shared-device': '/account-a/private' });
    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({ 'shared-device': '/account-b/private' });
  });

  it('does not adopt the unowned legacy directory map into a logged-in account', async () => {
    const { __testing, readNewSessionPreferences } = await import('@/session/newSessionPreferenceStore');
    store.set(__testing.storageKey, JSON.stringify({ agentKind: 'codex', workingDirByDevice: { devA: '/previous-owner/private' } }));
    expect(await readNewSessionPreferences()).toMatchObject({ agentKind: 'codex', workingDirByDevice: {} });
  });

  it('does not attribute a queued directory save or late read to the next account', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const saving = saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'shared-device', workingDir: '/account-a/private' } });
    const reading = readNewSessionPreferences();
    setMobileAuthOwner('account-b');
    await saving;
    expect((await reading).workingDirByDevice).toEqual({});
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({});
  });

  it('isolates equal membership IDs across realms and invalidates pending work', async () => {
    const { __testing, readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    store.set(__testing.workingDirStorageKey('shared-member'), JSON.stringify({
      'shared-device': '/unqualified/private',
    }));
    setMobileAuthOwner('shared-member', 'cn');
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({});
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'shared-device', workingDir: '/cn/private' } });
    const cnOwner = getMobileAuthOwner();
    const saving = saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'shared-device', workingDir: '/cn/pending' } });
    const reading = readNewSessionPreferences();
    setMobileAuthOwner('shared-member', 'global');
    expect(isMobileAuthOwnerCurrent(cnOwner)).toBe(false);
    await saving;
    expect((await reading).workingDirByDevice).toEqual({});
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({});
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'shared-device', workingDir: '/global/private' } });
    setMobileAuthOwner('shared-member', 'cn');
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({ 'shared-device': '/cn/private' });
    setMobileAuthOwner('shared-member', 'global');
    expect((await readNewSessionPreferences()).workingDirByDevice).toEqual({ 'shared-device': '/global/private' });
  });

  it('keeps the bare owner ID accepted by both live creation guards and recovery namespaces', () => {
    setMobileAuthOwner('shared-member', 'cn');
    const currentOwner = getMobileAuthOwner();
    const creation = captureNewSessionOwner(currentOwner, 'shared-member');
    expect(creation.isCurrentOwner()).toBe(true);
    expect(creation.worktreeAccountId).toBe('shared-member');
    setMobileAuthOwner('shared-member', 'global');
    expect(creation.isCurrentOwner()).toBe(false);
    expect(captureNewSessionOwner(getMobileAuthOwner(), 'another-member').isCurrentOwner()).toBe(false);
  });

  it('stores the last selected device and agent for new sessions', async () => {
    const {
      __testing,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    await saveNewSessionPreferences({
      device: { deviceId: 'devA', name: 'Mac A' },
    });
    await saveNewSessionPreferences({ agentKind: 'codex' });

    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: 'codex',
      device: { deviceId: 'devA', name: 'Mac A' },
      workspaceKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({
      agentKind: 'codex',
      deviceId: 'devA',
      deviceName: 'Mac A',
    });
  });

  it('normalizes invalid or stale persisted data without blocking the page', async () => {
    const {
      __testing,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    store.set(__testing.storageKey, JSON.stringify({
      agentKind: 'unknown',
      deviceId: '  devB  ',
      deviceName: '',
    }));

    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: null,
      device: { deviceId: 'devB', name: 'devB' },
      workspaceKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });

    store.set(__testing.storageKey, '{broken');
    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: null,
      device: null,
      workspaceKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });

    await saveNewSessionPreferences({
      device: { deviceId: '  devC  ', name: '  ' },
    });
    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: null,
      device: { deviceId: 'devC', name: 'devC' },
      workspaceKind: null,
      permissionModeByAgent: {},
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });
  });

  it('remembers unified lastPermissionMode alongside per-agent entries and drops plan / stale entries', async () => {
    const {
      __testing,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    await saveNewSessionPreferences({
      permissionModeForAgent: { agentKind: 'claude-code', mode: 'bypassPermissions' },
    });
    await saveNewSessionPreferences({
      permissionModeForAgent: { agentKind: 'codex', mode: 'ask' },
    });
    // plan 是计划模式实现细节,不入 built-in per-agent 记忆(忽略而非报错)。
    await saveNewSessionPreferences({
      permissionModeForAgent: { agentKind: 'claude-code', mode: 'plan' },
    });

    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: null,
      device: null,
      workspaceKind: null,
      lastPermissionMode: 'ask',
      permissionModeByAgent: { 'claude-code': 'ask', codex: 'ask' },
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });

    // 插件引擎写入 lastPermissionMode 时同步保留给内置与插件引擎沿用（default -> ask）。
    await saveNewSessionPreferences({ lastPermissionMode: 'bypassPermissions' });
    await expect(readNewSessionPreferences()).resolves.toMatchObject({
      lastPermissionMode: 'bypassPermissions',
      permissionModeByAgent: { 'claude-code': 'bypassPermissions', codex: 'bypassPermissions', pi: 'bypassPermissions' },
    });

    // 落盘的 plan / 非法 agent 键在读取时被清洗。
    store.set(__testing.storageKey, JSON.stringify({
      permissionModeByAgent: { 'claude-code': 'plan', codex: 'auto', other: 'ask' },
    }));
    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: null,
      device: null,
      workspaceKind: null,
      permissionModeByAgent: { codex: 'auto' },
      workingDirByDevice: {},
      workspaceKindByDevice: {},
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });
  });

  it('remembers the last explicitly chosen project directory per device (#4103)', async () => {
    const {
      __testing,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devA', workingDir: '/repo/third' } });
    // 路径原样保存:首尾空格可能是目录名的一部分(review:Greptile P1)
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devB', workingDir: ' /other/app#1? ' } });
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devC', workingDir: '\\\\Server\\Share\\repo' } });
    // 同设备再次选择覆盖上次;空值 / 空设备被忽略,不清掉已有记忆。
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devA', workingDir: '/repo/fourth' } });
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devA', workingDir: '   ' } });
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: '', workingDir: '/nope' } });
    await saveNewSessionPreferences({ workspaceKind: 'dialogue' });

    await expect(readNewSessionPreferences()).resolves.toEqual({
      agentKind: null,
      device: null,
      workspaceKind: 'dialogue',
      permissionModeByAgent: {},
      workingDirByDevice: { devA: '/repo/fourth', devB: ' /other/app#1? ', devC: '\\\\Server\\Share\\repo' },
      workspaceKindByDevice: { devA: 'project', devB: 'project', devC: 'project' },
      remoteAgentByDevice: {},
      pluginEngineByDevice: {},
      runtimeByDevice: {},
      modelGroupByDevice: {},
    });
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({
      workspaceKind: 'dialogue',
    });
    expect(JSON.parse(store.get(__testing.workingDirStorageKey(accountVaultKey('global', 'account-a'))) ?? '{}')).toEqual({
      devA: '/repo/fourth', devB: ' /other/app#1? ', devC: '\\\\Server\\Share\\repo',
    });
    expect(JSON.parse(store.get(__testing.workspaceKindStorageKey(accountVaultKey('global', 'account-a'))) ?? '{}')).toEqual({
      devA: 'project', devB: 'project', devC: 'project',
    });

    // Switching one device explicitly to dialogue records that device without clearing another device's project.
    await saveNewSessionPreferences({ workspaceKindForDevice: { deviceId: 'devB', workspaceKind: 'dialogue' } });
    await expect(readNewSessionPreferences()).resolves.toMatchObject({
      workingDirByDevice: { devA: '/repo/fourth', devB: ' /other/app#1? ' },
      workspaceKindByDevice: { devA: 'project', devB: 'dialogue' },
    });

    // 落盘里的非法条目(非字符串 / 空)在读取时被清洗,旧存储没有该字段也不报错。
    store.set(__testing.workingDirStorageKey(accountVaultKey('global', 'account-a')), JSON.stringify({ devA: '/repo/ok', devB: 42, ' ': '/x', devC: '', devD: ' /keep me ' }));
    store.set(__testing.workspaceKindStorageKey(accountVaultKey('global', 'account-a')), JSON.stringify({ devA: 'project', devB: 'dialogue', devC: 'invalid', ' ': 'project' }));
    await expect(readNewSessionPreferences()).resolves.toMatchObject({
      workingDirByDevice: { devA: '/repo/ok', devD: ' /keep me ' },
      workspaceKindByDevice: { devA: 'project', devB: 'dialogue' },
      remoteAgentByDevice: {},
    });
    store.set(__testing.workingDirStorageKey(accountVaultKey('global', 'account-a')), JSON.stringify('bad'));
    store.set(__testing.workspaceKindStorageKey(accountVaultKey('global', 'account-a')), JSON.stringify('bad'));
    await expect(readNewSessionPreferences()).resolves.toMatchObject({ workingDirByDevice: {}, workspaceKindByDevice: {} });
  });

  // 回归:新建页选了其他电脑 / 分享来的模型，下次打开就回到被控电脑默认。按(账号, 被控电脑, agent)记,
  // 选回被控电脑自己的模型即清掉。
  it('remembers the remote or shared model per controlled device and agent, per account', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const pick = { deviceId: 'share:s1', agentKind: 'codex' as const, model: 'gpt-x', providerId: 'openai', effort: 'high', fastMode: true };
    await saveNewSessionPreferences({ remoteAgentForDevice: { deviceId: 'mac', agentKind: 'codex', pick } });
    await saveNewSessionPreferences({ remoteAgentForDevice: { deviceId: 'mac', agentKind: 'pi', pick: { ...pick, agentKind: 'pi', deviceId: 'studio' } } });
    expect((await readNewSessionPreferences()).remoteAgentByDevice).toEqual({
      mac: { codex: pick, pi: { ...pick, agentKind: 'pi', deviceId: 'studio' } },
    });
    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).remoteAgentByDevice).toEqual({});
    setMobileAuthOwner('account-a');
    await saveNewSessionPreferences({ remoteAgentForDevice: { deviceId: 'mac', agentKind: 'codex', pick: null } });
    await saveNewSessionPreferences({ remoteAgentForDevice: { deviceId: 'mac', agentKind: 'pi', pick: null } });
    expect((await readNewSessionPreferences()).remoteAgentByDevice).toEqual({});
  });

  it('remembers and isolates the selected plugin engine per controlled device and account', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const pick = {
      providerId: 'acp-plugin:dsh:dsh',
      modelId: 'deepseek-v4',
      effort: 'high' as const,
      deviceId: 'share:s1',
    };
    await saveNewSessionPreferences({ pluginEngineForDevice: { deviceId: 'mac', selection: pick } });
    expect((await readNewSessionPreferences()).pluginEngineByDevice).toEqual({ mac: pick });

    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).pluginEngineByDevice).toEqual({});

    setMobileAuthOwner('account-a');
    await saveNewSessionPreferences({ pluginEngineForDevice: { deviceId: 'mac', selection: null } });
    expect((await readNewSessionPreferences()).pluginEngineByDevice).toEqual({});
  });

  it('remembers either workspace mode across reloads without losing other preferences', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');

    await Promise.all([
      saveNewSessionPreferences({ workspaceKind: 'project' }),
      saveNewSessionPreferences({ device: { deviceId: 'devA', name: 'Mac A' } }),
      saveNewSessionPreferences({ agentKind: 'codex' }),
    ]);
    expect(await readNewSessionPreferences()).toMatchObject({
      workspaceKind: 'project',
      device: { deviceId: 'devA', name: 'Mac A' },
      agentKind: 'codex',
    });

    await Promise.all([
      saveNewSessionPreferences({ workspaceKind: 'project' }),
      saveNewSessionPreferences({ workspaceKind: 'dialogue' }),
      saveNewSessionPreferences({ permissionModeForAgent: { agentKind: 'codex', mode: 'ask' } }),
    ]);
    expect(await readNewSessionPreferences()).toMatchObject({
      workspaceKind: 'dialogue',
      agentKind: 'codex',
      permissionModeByAgent: { codex: 'ask' },
      workingDirByDevice: {},
    });
  });

  it('ignores an unknown workspace mode in old or invalid storage', async () => {
    const { __testing, readNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    store.set(__testing.storageKey, JSON.stringify({ workspaceKind: 'unknown', agentKind: 'codex' }));
    expect(await readNewSessionPreferences()).toMatchObject({ workspaceKind: null, agentKind: 'codex' });
  });

  it('restores the latest choice when the page reopens before saving finishes', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const saving = saveNewSessionPreferences({ workspaceKind: 'project' });
    const reopened = readNewSessionPreferences();
    expect(await reopened).toMatchObject({ workspaceKind: 'project' });
    await saving;
  });

  it('clears pending selections without letting them restore cleared preferences', async () => {
    const { clearNewSessionPreferences, readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    await Promise.all([
      saveNewSessionPreferences({ workspaceKind: 'project' }),
      clearNewSessionPreferences(),
    ]);
    expect(await readNewSessionPreferences()).toMatchObject({ workspaceKind: null });
    expect(store.size).toBe(0);
  });

  it('applies in-page remote model and plugin engine patches to the loaded snapshot without touching other devices', async () => {
    const { applyNewSessionModelPreferencePatch, readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const remotePickA = {
      deviceId: 'studio',
      agentKind: 'codex' as const,
      model: 'gpt-5.4',
      providerId: 'openai',
      effort: 'high',
      fastMode: false,
    };
    const pluginSelectionA = { providerId: 'acp-plugin:dsh:a', modelId: 'm-a', effort: 'high' as const };
    const pluginSelectionB = { providerId: 'acp-plugin:dsh:b', modelId: 'm-b', effort: 'medium' as const };
    await saveNewSessionPreferences({
      remoteAgentForDevice: { deviceId: 'pc-a', agentKind: 'codex', pick: remotePickA },
      pluginEngineForDevice: { deviceId: 'pc-a', selection: pluginSelectionA },
    });
    await saveNewSessionPreferences({
      pluginEngineForDevice: { deviceId: 'pc-b', selection: pluginSelectionB },
    });
    const loaded = await readNewSessionPreferences();
    expect(loaded.remoteAgentByDevice['pc-a']?.codex).toEqual(remotePickA);
    expect(loaded.pluginEngineByDevice?.['pc-a']).toEqual(pluginSelectionA);
    expect(loaded.pluginEngineByDevice?.['pc-b']).toEqual(pluginSelectionB);

    // Switching back to a local model on pc-a clears pc-a's remote & plugin memory in the in-page snapshot,
    // so an A -> B -> A switch does not resurrect the cancelled choice while leaving pc-b intact.
    const clearedA = applyNewSessionModelPreferencePatch(loaded, {
      remoteAgentForDevice: { deviceId: 'pc-a', agentKind: 'codex', pick: null },
      pluginEngineForDevice: { deviceId: 'pc-a', selection: null },
    });
    expect(clearedA.remoteAgentByDevice['pc-a']).toBeUndefined();
    expect(clearedA.pluginEngineByDevice?.['pc-a']).toBeUndefined();
    expect(clearedA.pluginEngineByDevice?.['pc-b']).toEqual(pluginSelectionB);

    // Selecting a new plugin engine on pc-a updates the in-page snapshot for subsequent A -> B -> A switches.
    const nextPluginA = { providerId: 'acp-plugin:dsh:c', modelId: 'm-c', effort: 'medium' as const };
    const updatedA = applyNewSessionModelPreferencePatch(clearedA, {
      pluginEngineForDevice: { deviceId: 'pc-a', selection: nextPluginA },
    });
    expect(updatedA.pluginEngineByDevice?.['pc-a']).toEqual(nextPluginA);
    expect(updatedA.pluginEngineByDevice?.['pc-b']).toEqual(pluginSelectionB);
  });

  // 依据：手机端新建页此前把 modelGroupChoice 仅存组件 state，发消息跳页即丢且未清全部 agent 的远程模型记忆。
  // 覆盖缺口：此前无 modelGroupByDevice 持久化、账号隔离、非法 id 过滤及 agentKind='all' 清理的测试。
  // 最小失败输入（unit）：按设备保存自定义路由、切账号读空、过滤 src:/auto: 脏数据，以及选路由时清全量 remoteAgent。
  it('persists custom model groups per controlled device and account, and clears all remote agents on selection', async () => {
    const {
      __testing,
      applyNewSessionModelPreferencePatch,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    await saveNewSessionPreferences({
      modelGroupForDevice: { deviceId: 'mac-a', selection: { id: 'route-fast', name: 'Fast Route' } },
      remoteAgentForDevice: {
        deviceId: 'mac-a',
        agentKind: 'codex',
        pick: { deviceId: 'studio', agentKind: 'codex', model: 'gpt-5.4', providerId: 'openai', effort: 'high', fastMode: false },
      },
    });
    await saveNewSessionPreferences({
      remoteAgentForDevice: {
        deviceId: 'mac-a',
        agentKind: 'pi',
        pick: { deviceId: 'studio', agentKind: 'pi', model: 'kimi', providerId: 'inferx', effort: 'medium', fastMode: false },
      },
      modelGroupForDevice: { deviceId: 'mac-b', selection: { id: 'route-smart', name: 'Smart' } },
    });

    const loaded = await readNewSessionPreferences();
    expect(loaded.modelGroupByDevice).toEqual({
      'mac-a': { id: 'route-fast', name: 'Fast Route' },
      'mac-b': { id: 'route-smart', name: 'Smart' },
    });

    // 账号隔离：切到其他账号看不到 account-a 的路由记忆。
    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).modelGroupByDevice).toEqual({});
    setMobileAuthOwner('account-a');

    // 选自定义路由时同时清掉该设备全部 agent 的 remoteAgentByDevice，不影响其他设备。
    const patched = applyNewSessionModelPreferencePatch(loaded, {
      remoteAgentForDevice: { deviceId: 'mac-a', agentKind: 'all', pick: null },
      modelGroupForDevice: { deviceId: 'mac-a', selection: { id: 'route-updated', name: 'Updated' } },
    });
    expect(patched.remoteAgentByDevice['mac-a']).toBeUndefined();
    expect(patched.modelGroupByDevice?.['mac-a']).toEqual({ id: 'route-updated', name: 'Updated' });
    expect(patched.modelGroupByDevice?.['mac-b']).toEqual({ id: 'route-smart', name: 'Smart' });

    await saveNewSessionPreferences({
      remoteAgentForDevice: { deviceId: 'mac-a', agentKind: 'all', pick: null },
      modelGroupForDevice: { deviceId: 'mac-a', selection: null },
    });
    const afterClear = await readNewSessionPreferences();
    expect(afterClear.remoteAgentByDevice['mac-a']).toBeUndefined();
    expect(afterClear.modelGroupByDevice).toEqual({
      'mac-b': { id: 'route-smart', name: 'Smart' },
    });

    // 清洗落盘中的 src:/auto: 等非本机自定义路由脏条目。
    store.set(
      __testing.modelGroupStorageKey(accountVaultKey('global', 'account-a')),
      JSON.stringify({
        'mac-a': { id: 'src:merged:opus', name: 'Bad Expanded' },
        'mac-b': { id: 'auto:openai', name: 'Bad Auto' },
        'mac-c': { id: 'route-ok', name: 'Valid Route' },
      }),
    );
    expect((await readNewSessionPreferences()).modelGroupByDevice).toEqual({
      'mac-c': { id: 'route-ok', name: 'Valid Route' },
    });
  });
});

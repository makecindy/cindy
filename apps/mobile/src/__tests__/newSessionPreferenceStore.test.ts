import { remoteWorktreeProjectKey } from '@cindy/maker-shared/worktree-paths';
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

  it('remembers project modes per device and account and forgets them on reset', async () => {
    const { readNewSessionPreferences, saveNewSessionPreferences, clearNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const a = remoteWorktreeProjectKey('device-1', '/project/a')!;
    const b = remoteWorktreeProjectKey('device-1', '/project/b')!;
    const c = remoteWorktreeProjectKey('device-2', '/project/a')!;
    await saveNewSessionPreferences({ worktreeForProject: { key: a, mode: 'main' } });
    await saveNewSessionPreferences({ worktreeForProject: { key: b, mode: 'on-demand' } });
    await saveNewSessionPreferences({ worktreeForProject: { key: c, mode: 'immediate' } });
    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).worktreeModeByProject?.[a]).toBeUndefined();
    setMobileAuthOwner('account-a');
    expect((await readNewSessionPreferences()).worktreeModeByProject).toEqual({
      [a]: 'main', [b]: 'on-demand', [c]: 'immediate',
    });
    await clearNewSessionPreferences();
    expect((await readNewSessionPreferences()).worktreeModeByProject?.[b]).toBeUndefined();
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

  describe('account-scoped last choices', () => {
    const device = { deviceId: 'devA', name: 'Computer A' };
    const choice = { device, lastPermissionMode: 'bypassPermissions' };
    const empty = { device: null, permissionModeByAgent: {} };

    it.each(['other account', 'other region'])('keeps the device and permission separate for the %s', async target => {
      const { peekNewSessionPreferences, readNewSessionPreferences, saveNewSessionPreferences, clearNewSessionPreferences } =
        await import('@/session/newSessionPreferenceStore');
      await saveNewSessionPreferences(choice);
      if (target === 'other account') setMobileAuthOwner('account-b');
      else setMobileAuthOwner('account-a', 'cn');
      expect(peekNewSessionPreferences()).toBeNull();
      const initial = await readNewSessionPreferences();
      expect(initial).toMatchObject(empty);
      expect(initial.lastPermissionMode).toBeUndefined();
      const other = { device: { deviceId: 'devB', name: 'Computer B' }, lastPermissionMode: 'ask' };
      await saveNewSessionPreferences(other);
      expect(await readNewSessionPreferences()).toMatchObject(other);
      setMobileAuthOwner('account-a');
      expect(await readNewSessionPreferences()).toMatchObject(choice);
      await clearNewSessionPreferences();
      expect(await readNewSessionPreferences()).toMatchObject(empty);
      if (target === 'other account') setMobileAuthOwner('account-b');
      else setMobileAuthOwner('account-a', 'cn');
      expect(await readNewSessionPreferences()).toMatchObject(other);
    });

    it('ignores unowned device and permission fields while retaining agent and workspace', async () => {
      const { __testing, readNewSessionPreferences } = await import('@/session/newSessionPreferenceStore');
      store.set(__testing.storageKey, JSON.stringify({
        agentKind: 'codex', workspaceKind: 'dialogue', deviceId: device.deviceId,
        lastPermissionMode: 'bypassPermissions', permissionModeByAgent: { codex: 'bypassPermissions' },
      }));
      const initial = await readNewSessionPreferences();
      expect(initial).toMatchObject({ ...empty, agentKind: 'codex', workspaceKind: 'dialogue' });
      expect(initial.lastPermissionMode).toBeUndefined();
    });

    it('does not return a stale device or permissions when the account changes during a read', async () => {
      const { readNewSessionPreferences, saveNewSessionPreferences } = await import('@/session/newSessionPreferenceStore');
      await saveNewSessionPreferences(choice);
      const reading = readNewSessionPreferences();
      setMobileAuthOwner('account-b');
      expect(await reading).toMatchObject({ ...empty, lastPermissionMode: 'auto', defaultPermissionMode: 'unreadable' });
    });

    it('does not apply a queued save to the next account', async () => {
      const { readNewSessionPreferences, saveNewSessionPreferences } = await import('@/session/newSessionPreferenceStore');
      const saving = saveNewSessionPreferences(choice);
      setMobileAuthOwner('account-b');
      await saving;
      const initial = await readNewSessionPreferences();
      expect(initial).toMatchObject(empty);
      expect(initial.lastPermissionMode).toBeUndefined();
    });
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
    expect(JSON.parse(store.get(__testing.storageKey) ?? '{}')).toEqual({ agentKind: 'codex' });
    expect(JSON.parse(store.get(__testing.lastChoiceStorageKey(getMobileAuthOwner().accountKey)) ?? '{}')).toEqual({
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

    store.set(__testing.storageKey, JSON.stringify({ agentKind: 'unknown' }));
    const choiceKey = __testing.lastChoiceStorageKey(getMobileAuthOwner().accountKey);
    store.set(choiceKey, JSON.stringify({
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
    store.set(choiceKey, '{broken');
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

    await saveNewSessionPreferences({ lastPermissionMode: 'bypassPermissions' });
    await expect(readNewSessionPreferences()).resolves.toMatchObject({
      lastPermissionMode: 'bypassPermissions',
      permissionModeByAgent: { 'claude-code': 'bypassPermissions', codex: 'bypassPermissions', pi: 'bypassPermissions' },
    });

    store.set(__testing.lastChoiceStorageKey(getMobileAuthOwner().accountKey), JSON.stringify({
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

  it('keeps a fixed default permission per account without touching the last selection', async () => {
    const { clearNewSessionPreferences, peekNewSessionPreferences, readNewSessionPreferences, saveNewSessionPreferences, saveNewTaskDefaultPermission } =
      await import('@/session/newSessionPreferenceStore');
    await saveNewSessionPreferences({ lastPermissionMode: 'ask' });
    await saveNewTaskDefaultPermission('bypassPermissions');
    expect(peekNewSessionPreferences()).toMatchObject({ defaultPermissionMode: 'bypassPermissions', lastPermissionMode: 'ask' });
    await saveNewSessionPreferences({ lastPermissionMode: 'auto' });
    expect(peekNewSessionPreferences()).toMatchObject({ defaultPermissionMode: 'bypassPermissions', lastPermissionMode: 'auto' });

    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).defaultPermissionMode).toBeUndefined();
    setMobileAuthOwner('account-a');
    expect((await readNewSessionPreferences()).defaultPermissionMode).toBe('bypassPermissions');

    await saveNewTaskDefaultPermission(null);
    expect(peekNewSessionPreferences()?.defaultPermissionMode).toBeUndefined();
    expect(await readNewSessionPreferences()).toMatchObject({ lastPermissionMode: 'auto' });

    await saveNewTaskDefaultPermission('auto');
    await clearNewSessionPreferences();
    expect((await readNewSessionPreferences()).defaultPermissionMode).toBeUndefined();
  });

  it('never offers a superseded default permission while the new one is being saved', async () => {
    const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
    const { peekNewSessionPreferences, readNewSessionPreferences, saveNewSessionPreferences, saveNewTaskDefaultPermission } =
      await import('@/session/newSessionPreferenceStore');
    await saveNewSessionPreferences({ lastPermissionMode: 'ask' });
    await saveNewTaskDefaultPermission('bypassPermissions');

    let finishWrite = () => {};
    const earlierSave = saveNewSessionPreferences({ agentKind: 'codex' });
    const saving = saveNewTaskDefaultPermission('auto');
    expect(peekNewSessionPreferences()).toBeNull();
    await earlierSave;
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce((key, value) => new Promise<void>((resolve) => {
      finishWrite = () => { store.set(key, value); resolve(); };
    }));
    expect(peekNewSessionPreferences()).toBeNull();
    const reading = readNewSessionPreferences();
    await vi.waitFor(() => expect(AsyncStorage.setItem).toHaveBeenLastCalledWith(expect.any(String), 'auto'));
    finishWrite();
    await saving;
    expect(peekNewSessionPreferences()).toMatchObject({ agentKind: 'codex', defaultPermissionMode: 'auto' });
    expect((await reading).defaultPermissionMode).toBe('auto');

    vi.mocked(AsyncStorage.setItem).mockRejectedValueOnce(new Error('disk full'));
    await expect(saveNewTaskDefaultPermission('bypassPermissions')).rejects.toThrow('disk full');
    expect(peekNewSessionPreferences()?.defaultPermissionMode).toBe('auto');
  });

  it('re-reads preferences when the default permission changes during a read', async () => {
    const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
    const { peekNewSessionPreferences, readNewSessionPreferences, saveNewTaskDefaultPermission } =
      await import('@/session/newSessionPreferenceStore');
    await saveNewTaskDefaultPermission('bypassPermissions');
    const permissionKey = [...store.keys()].find((key) => key.includes('.default-permission.'))!;
    let finishRead = () => {};
    vi.mocked(AsyncStorage.getItem).mockImplementation((key) => {
      const value = store.get(key) ?? null;
      if (key !== permissionKey || value !== 'bypassPermissions') return Promise.resolve(value);
      return new Promise((resolve) => { finishRead = () => resolve(value); });
    });
    const reading = readNewSessionPreferences();
    await vi.waitFor(() => expect(AsyncStorage.getItem).toHaveBeenCalledWith(permissionKey));
    await saveNewTaskDefaultPermission('auto');
    finishRead();
    expect((await reading).defaultPermissionMode).toBe('auto');
    expect(peekNewSessionPreferences()?.defaultPermissionMode).toBe('auto');
    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => store.get(key) ?? null);
  });

  it('waits for saves queued while the read was still waiting', async () => {
    const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
    const { peekNewSessionPreferences, readNewSessionPreferences, saveNewSessionPreferences, saveNewTaskDefaultPermission } =
      await import('@/session/newSessionPreferenceStore');
    const older = saveNewSessionPreferences({ lastPermissionMode: 'ask' });
    const reading = readNewSessionPreferences();
    const first = saveNewTaskDefaultPermission('bypassPermissions');
    const second = saveNewTaskDefaultPermission('auto');
    let finishSecond: (() => void) | undefined;
    vi.mocked(AsyncStorage.setItem).mockImplementation((key, value) => {
      if (value === 'auto') return new Promise((resolve) => { finishSecond = () => { store.set(key, value); resolve(); }; });
      store.set(key, value);
      return Promise.resolve();
    });
    try {
      await Promise.all([older, first]);
      await vi.waitFor(() => expect(finishSecond).toBeDefined());
      finishSecond?.();
      await second;
      expect((await reading).defaultPermissionMode).toBe('auto');
      expect(peekNewSessionPreferences()?.defaultPermissionMode).toBe('auto');
    } finally {
      vi.mocked(AsyncStorage.setItem).mockImplementation(async (key, value) => { store.set(key, value); });
    }
  });

  it.each([
    { last: 'bypassPermissions', starts: 'auto' },
    { last: 'auto', starts: 'auto' },
    { last: 'ask', starts: 'ask' },
  ])('never gains access when the default permission cannot be read: %j', async ({ last, starts }) => {
    const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
    const { startNewTaskWithDefaultPermission } = await import('@/session/newSession');
    const { readNewSessionPreferences, saveNewSessionPreferences, saveNewTaskDefaultPermission } =
      await import('@/session/newSessionPreferenceStore');
    await saveNewSessionPreferences({ lastPermissionMode: last });
    await saveNewTaskDefaultPermission('auto');
    const permissionKey = [...store.keys()].find((key) => key.includes('.default-permission.'))!;
    const readable = async (key: string) => store.get(key) ?? null;
    const startingPermission = async () => startNewTaskWithDefaultPermission(await readNewSessionPreferences()).lastPermissionMode;

    vi.mocked(AsyncStorage.getItem).mockImplementation(async (key) => {
      if (key === permissionKey) throw new Error('disk unreadable');
      return readable(key);
    });
    expect(await startingPermission()).toBe(starts);
    await saveNewSessionPreferences({ agentKind: 'codex' });
    vi.mocked(AsyncStorage.getItem).mockImplementation(readable);

    store.set(permissionKey, 'something-newer');
    expect(await startingPermission()).toBe(starts);
    await saveNewTaskDefaultPermission(null);
    expect(await startingPermission()).toBe(last);
  });

  it.each([
    { change: 'relay', starts: 'auto' },
    { change: 'relay and default', starts: 'ask' },
    { change: 'account', starts: 'auto' },
  ])('keeps the fixed permission or lowers access when the $change changes during a read', async ({ change, starts }) => {
    const { default: AsyncStorage } = await import('@react-native-async-storage/async-storage');
    const relay = await import('@/device-link/selfHostedRelayRouting');
    const { startNewTaskWithDefaultPermission } = await import('@/session/newSession');
    const { readNewSessionPreferences, saveNewSessionPreferences, saveNewTaskDefaultPermission } =
      await import('@/session/newSessionPreferenceStore');
    await saveNewSessionPreferences({ lastPermissionMode: starts === 'ask' ? 'ask' : 'bypassPermissions' });
    await saveNewTaskDefaultPermission('auto');
    const generation = vi.spyOn(relay, 'getSelfHostedRelayRouteGeneration');
    let release: (() => void) | undefined;
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce((key) => new Promise((resolve) => {
      release = () => resolve(store.get(key) ?? null);
    }));
    const reading = readNewSessionPreferences();
    await vi.waitFor(() => expect(release).toBeDefined());
    if (change === 'account') setMobileAuthOwner('account-b');
    else generation.mockReturnValue(relay.getSelfHostedRelayRouteGeneration() + 1);
    if (change === 'relay and default') await saveNewTaskDefaultPermission(null);
    release?.();
    expect(startNewTaskWithDefaultPermission(await reading).lastPermissionMode).toBe(starts);
    generation.mockRestore();
  });

  it('rejects a default permission save when signed out or when the account changes first', async () => {
    const { readNewSessionPreferences, saveNewTaskDefaultPermission } = await import('@/session/newSessionPreferenceStore');
    const saving = saveNewTaskDefaultPermission('bypassPermissions');
    setMobileAuthOwner('account-b');
    await expect(saving).rejects.toThrow('NEW_TASK_DEFAULT_PERMISSION_ACCOUNT_CHANGED');
    expect((await readNewSessionPreferences()).defaultPermissionMode).toBeUndefined();
    setMobileAuthOwner(null);
    await expect(saveNewTaskDefaultPermission('auto')).rejects.toThrow('NEW_TASK_DEFAULT_PERMISSION_ACCOUNT_CHANGED');
  });

  it('remembers the last explicitly chosen project directory per device (#4103)', async () => {
    const {
      __testing,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devA', workingDir: '/repo/third' } });
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devB', workingDir: ' /other/app#1? ' } });
    await saveNewSessionPreferences({ workingDirForDevice: { deviceId: 'devC', workingDir: '\\\\Server\\Share\\repo' } });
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

    await saveNewSessionPreferences({ workspaceKindForDevice: { deviceId: 'devB', workspaceKind: 'dialogue' } });
    await expect(readNewSessionPreferences()).resolves.toMatchObject({
      workingDirByDevice: { devA: '/repo/fourth', devB: ' /other/app#1? ' },
      workspaceKindByDevice: { devA: 'project', devB: 'dialogue' },
    });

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

    const clearedA = applyNewSessionModelPreferencePatch(loaded, {
      remoteAgentForDevice: { deviceId: 'pc-a', agentKind: 'codex', pick: null },
      pluginEngineForDevice: { deviceId: 'pc-a', selection: null },
    });
    expect(clearedA.remoteAgentByDevice['pc-a']).toBeUndefined();
    expect(clearedA.pluginEngineByDevice?.['pc-a']).toBeUndefined();
    expect(clearedA.pluginEngineByDevice?.['pc-b']).toEqual(pluginSelectionB);

    const nextPluginA = { providerId: 'acp-plugin:dsh:c', modelId: 'm-c', effort: 'medium' as const };
    const updatedA = applyNewSessionModelPreferencePatch(clearedA, {
      pluginEngineForDevice: { deviceId: 'pc-a', selection: nextPluginA },
    });
    expect(updatedA.pluginEngineByDevice?.['pc-a']).toEqual(nextPluginA);
    expect(updatedA.pluginEngineByDevice?.['pc-b']).toEqual(pluginSelectionB);
  });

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

    setMobileAuthOwner('account-b');
    expect((await readNewSessionPreferences()).modelGroupByDevice).toEqual({});
    setMobileAuthOwner('account-a');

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

    store.set(
      __testing.modelGroupStorageKey(accountVaultKey('global', 'account-a')),
      JSON.stringify({
        'mac-a': { id: 'src:merged:opus', name: 'Expanded Route' },
        'mac-b': { id: 'auto:openai', name: 'Bad Auto' },
        'mac-c': { id: 'route-ok', name: 'Valid Route' },
      }),
    );
    expect((await readNewSessionPreferences()).modelGroupByDevice).toEqual({
      'mac-a': { id: 'src:merged:opus', name: 'Expanded Route' },
      'mac-c': { id: 'route-ok', name: 'Valid Route' },
    });
  });

  it('keeps the synchronous snapshot current when only a project worktree mode is saved', async () => {
    const { peekNewSessionPreferences, readNewSessionPreferences, saveNewSessionPreferences } =
      await import('@/session/newSessionPreferenceStore');
    const key = remoteWorktreeProjectKey('device-1', '/project/a')!;
    await readNewSessionPreferences();
    await saveNewSessionPreferences({ worktreeForProject: { key, mode: 'on-demand' } });
    expect(peekNewSessionPreferences()?.worktreeModeByProject).toEqual({ [key]: 'on-demand' });
    await saveNewSessionPreferences({ agentKind: 'codex', worktreeForProject: { key, mode: 'main' } });
    expect(peekNewSessionPreferences()).toMatchObject({ agentKind: 'codex', worktreeModeByProject: { [key]: 'main' } });
  });

  it('hydrates peekNewSessionPreferences synchronously after read or save and clears on owner change or reset', async () => {
    const {
      clearNewSessionPreferences,
      peekNewSessionPreferences,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    expect(peekNewSessionPreferences()).toBeNull();
    await saveNewSessionPreferences({
      device: { deviceId: 'mac-sync', name: 'Mac Sync' },
      agentKind: 'codex',
      workingDirForDevice: { deviceId: 'mac-sync', workingDir: '/account-a/repo' },
    });
    expect(peekNewSessionPreferences()).toMatchObject({
      device: { deviceId: 'mac-sync', name: 'Mac Sync' },
      agentKind: 'codex',
      workingDirByDevice: { 'mac-sync': '/account-a/repo' },
    });

    setMobileAuthOwner('account-b');
    expect(peekNewSessionPreferences()).toBeNull();
    await readNewSessionPreferences();
    expect(peekNewSessionPreferences()).toMatchObject({
      workingDirByDevice: {},
    });

    await clearNewSessionPreferences();
    expect(peekNewSessionPreferences()).toBeNull();
  });

  it('does not let a slow read overwrite a newer save in the synchronous cache', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      peekNewSessionPreferences,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    await saveNewSessionPreferences({ lastPermissionMode: 'default' });
    let releaseSlowRead!: (value: string | null) => void;
    const oldRaw = store.get('xdt-maker.mobile.new-session.preferences.v1') ?? null;
    vi.mocked(AsyncStorage.getItem).mockImplementationOnce(
      () => new Promise<string | null>((resolve) => { releaseSlowRead = resolve; }),
    );

    const slowRead = readNewSessionPreferences();
    await vi.waitFor(() => {
      expect(releaseSlowRead).toBeTypeOf('function');
    });
    const newerSave = saveNewSessionPreferences({ lastPermissionMode: 'plan' });
    await newerSave;
    releaseSlowRead(oldRaw);

    await expect(slowRead).resolves.toMatchObject({ lastPermissionMode: 'plan' });
    expect(peekNewSessionPreferences()?.lastPermissionMode).toBe('plan');
  });

  it('waits for a save queued while an earlier write is still draining before reading', async () => {
    const AsyncStorage = (await import('@react-native-async-storage/async-storage')).default;
    const {
      peekNewSessionPreferences,
      readNewSessionPreferences,
      saveNewSessionPreferences,
    } = await import('@/session/newSessionPreferenceStore');

    let releaseFirstSet!: () => void;
    vi.mocked(AsyncStorage.setItem).mockImplementationOnce(async (key, value) => {
      await new Promise<void>((resolve) => { releaseFirstSet = resolve; });
      store.set(key, value);
    });

    const firstSave = saveNewSessionPreferences({ lastPermissionMode: 'default' });
    await vi.waitFor(() => {
      expect(releaseFirstSet).toBeTypeOf('function');
    });

    const reading = readNewSessionPreferences();
    const secondSave = saveNewSessionPreferences({ lastPermissionMode: 'plan' });
    releaseFirstSet();

    await Promise.all([firstSave, secondSave]);
    await expect(reading).resolves.toMatchObject({ lastPermissionMode: 'plan' });
    expect(peekNewSessionPreferences()?.lastPermissionMode).toBe('plan');
  });
});

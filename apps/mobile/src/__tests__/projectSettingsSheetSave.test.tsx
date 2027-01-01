// @vitest-environment jsdom
import { act, createElement as el, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  refreshRemoteProjectAliases,
  remoteProjectAliasesSnapshot,
  removeRemoteProjectAliases,
  setRemoteProjectAliasesAccount,
  suspendRemoteProjectAliases,
  useRemoteDeviceProjectAliasSnapshot,
  useRemoteProjectAliases,
} from '@/session/remoteProjectAliases';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  upsertImport: vi.fn((_deviceId: string, job: unknown) => job),
  trailingAction: null as null | { onPress: () => void; busy?: boolean; disabled?: boolean },
  nameInput: null as null | { value: string; onChangeText: (v: string) => void },
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: unknown }) => el('div', null, children as any),
  Pressable: ({ children, onPress, disabled, accessibilityLabel }: any) =>
    el('button', { onClick: onPress, disabled, 'aria-label': accessibilityLabel }, children),
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Keyboard: { dismiss: vi.fn() },
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
}));
vi.mock('lucide-react-native', () => ({
  Archive: () => null,
  ArchiveRestore: () => null,
  ChevronDown: () => null,
  FolderMinus: () => null,
  Pencil: () => null,
  Check: () => null,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: vi.fn() }));
vi.mock('react-native-svg', () => ({
  default: () => null,
  Circle: () => null,
  Defs: () => null,
  LinearGradient: () => null,
  Stop: () => null,
}));
vi.mock('@/theme/tokens', () => ({ projectIconGradientStops: { light: {}, dark: {} } }));
vi.mock('@/theme', () => ({
  useTheme: () => ({
    colors: {
      textPrimary: '#111',
      textSecondary: '#666',
      textPlaceholder: '#999',
      surfaceChip: '#eee',
      border: '#ddd',
    },
    mode: 'light',
  }),
  radius: { sm: 4, md: 8, lg: 12, xl: 16, full: 999 },
  spacing: { xs: 4, sm: 8, md: 12, lg: 16, xl: 20 },
  typeScale: { xs: 11, sm: 12, md: 14, lg: 16 },
  lineHeight: { sm: 16, md: 20, lg: 24 },
  fontWeight: { regular: '400', medium: '500', semibold: '600', bold: '700' },
  iconSize: { xs: 12, sm: 14, md: 16, lg: 20 },
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityRole }: any) => el('span', { role: accessibilityRole }, children),
  TextInput: (props: any) => {
    if (props.accessibilityLabel === 'settings.projectInfo.name') h.nameInput = props;
    return el('input', { 'aria-label': props.accessibilityLabel, value: props.value, readOnly: true });
  },
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ label, onPress, disabled }: any) => el('button', { onClick: onPress, disabled }, label),
  MainWindowOptionButton: ({ label, onPress, disabled }: any) => el('button', { onClick: onPress, disabled }, label),
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => ({ invoke: h.invoke }),
}));
vi.mock('@/device-link/MobileDeviceIcon', () => ({ LinkedMobileDeviceIcon: () => null }));
vi.mock('@/device-link/mobileMakerTransport', () => ({ createMobileMakerTransport: () => ({}) }));
vi.mock('@/session/useOrcaWorkerDirectoryPicker', () => ({
  useOrcaWorkerDirectoryPicker: () => ({ openDirectoryPicker: vi.fn(), visible: false }),
}));
vi.mock('@/session/OrcaWorkerDirectoryPicker', () => ({ OrcaWorkerDirectoryPicker: () => null }));
vi.mock('@/session/ProjectDirectoriesEditor', () => ({ ProjectDirectoriesEditor: () => null }));
vi.mock('@/session/SettingsGroupRows', () => ({
  SettingsGroup: ({ children }: any) => el('div', null, children),
  SettingsSwitchRow: ({ label, value, onValueChange, disabled }: any) =>
    el('button', { 'aria-label': label, 'data-checked': String(value), disabled, onClick: () => onValueChange(!value) }, label),
}));
vi.mock('@/session/ProjectIcon', () => ({
  ProjectIcon: () => null,
  projectIconColor: () => '#111',
  useAutomaticProjectIcon: () => ({ loading: false, result: null }),
}));
vi.mock('@/session/useProjectArchiveAction', () => ({
  useProjectArchiveAction: () => ({ busy: false, run: vi.fn() }),
}));
vi.mock('@/session/remoteRecentWorkdirs', () => ({ removeRemoteRecentWorkdir: vi.fn() }));
vi.mock('@/session/projectImportStore', () => ({
  upsertMobileProjectImport: (...args: unknown[]) => h.upsertImport(...(args as [string, unknown])),
}));
vi.mock('@/session/FormSheet', () => ({
  FormSheet: ({ children, trailingAction }: any) => {
    h.trailingAction = trailingAction;
    return el('div', null, children);
  },
}));

import { ProjectSettingsSheet } from '@/session/ProjectSettingsSheet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let accountGen = 0;

function makeSnapshot(
  alias: string,
  extra: Partial<HostProjectAliasesSnapshot> = {},
): HostProjectAliasesSnapshot {
  return {
    aliases: [{ projectKey: 'local:/repo/app', alias }],
    icons: { 'local:/repo/app': 'symbol:Folder:default' },
    mutedProjects: [],
    settingsSupported: true,
    settingsVersion: 12,
    creationRoot: '/repo',
    platform: 'darwin',
    ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
    ...extra,
  };
}

const pendingCleanup: Array<() => void> = [];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  pendingCleanup.push(() => resolve(undefined as T));
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

type SheetProps = Parameters<typeof ProjectSettingsSheet>[0] & { key?: string };

describe('ProjectSettingsSheet save behavior', () => {
  let container: HTMLDivElement;
  let root: Root;

  async function renderSheet(overrides: Partial<SheetProps> = {}) {
    const onClose = overrides.onClose ?? vi.fn();
    const props: SheetProps = {
      deviceId: 'mac-1',
      projectKey: 'local:/repo/app',
      title: '旧名称',
      directory: '/repo/app',
      visible: true,
      ...overrides,
      onClose,
    };
    await act(async () => {
      root.render(el(ProjectSettingsSheet, props));
    });
    await flushMicrotasks();
    return { onClose };
  }

  async function editAndSave(nextName: string) {
    await act(async () => {
      h.nameInput!.onChangeText(nextName);
    });
    await act(async () => {
      h.trailingAction!.onPress();
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    h.trailingAction = null;
    h.nameInput = null;
    h.upsertImport.mockClear();
    accountGen += 1;
    setMobileAuthOwner('user-a', 'global');
    setRemoteProjectAliasesAccount('user-a', accountGen);
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(async () => {
    while (pendingCleanup.length) pendingCleanup.pop()?.();
    await flushMicrotasks(4);
    await act(async () => {
      root.unmount();
    });
    setMobileAuthOwner(null);
  });

  it('closes immediately while follow-up read hangs, renders only new name on both hooks, preserves full snapshot, and ignores background refresh failure', async () => {
    const initialSnap = makeSnapshot('旧名称', {
      creationRootSource: 'setting',
      directories: { 'local:/repo/app': [{ path: '/repo/extra', access: 'write' }] },
    });
    const savedSnap = makeSnapshot('新名称', {
      icons: { 'local:/repo/app': 'symbol:Rocket:blue' },
      mutedProjects: ['local:/repo/app'],
      creationRootSource: 'setting',
      directories: { 'local:/repo/app': [{ path: '/repo/extra', access: 'read' }] },
    });
    await refreshRemoteProjectAliases('mac-1', async () => initialSnap);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      let getCount = 0;
      let aliasWhenBgReadStarted: string | undefined;
      const hangingRefresh = deferred<HostProjectAliasesSnapshot>();
      h.invoke.mockImplementation((_deviceId: string, channel: string) => {
        if (channel === PROJECT_ALIASES_GET_CHANNEL) {
          getCount += 1;
          if (getCount === 1) return Promise.resolve(initialSnap);
          aliasWhenBgReadStarted = remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias;
          return hangingRefresh.promise;
        }
        if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.resolve(savedSnap);
        return Promise.resolve(null);
      });

      let saveTriggered = false;
      const rendersAfterSave: Array<{ open: boolean; mapAlias: string; deviceAlias: string }> = [];
      const onCloseSpy = vi.fn();
      function Harness() {
        const [open, setOpen] = useState(true);
        const mapAlias = useRemoteProjectAliases().get('mac-1')?.aliases[0]?.alias ?? '';
        const deviceAlias = useRemoteDeviceProjectAliasSnapshot('mac-1')?.aliases[0]?.alias ?? '';
        if (saveTriggered) rendersAfterSave.push({ open, mapAlias, deviceAlias });
        return el('div', null, [
          el('span', { key: 'label' }, mapAlias),
          open
            ? el(ProjectSettingsSheet, {
                key: 'sheet',
                deviceId: 'mac-1',
                projectKey: 'local:/repo/app',
                title: '旧名称',
                directory: '/repo/app',
                visible: true,
                onClose: () => {
                  onCloseSpy();
                  setOpen(false);
                },
              })
            : null,
        ]);
      }

      await act(async () => { root.render(el(Harness)); });
      await flushMicrotasks();

      await act(async () => { h.nameInput!.onChangeText('新名称'); });
      saveTriggered = true;
      await act(async () => { h.trailingAction!.onPress(); });
      await flushMicrotasks();

      const closedRenders = rendersAfterSave.filter((r) => !r.open);
      expect(onCloseSpy).toHaveBeenCalledTimes(1);
      expect(rendersAfterSave.some((r) => r.mapAlias === '' || r.deviceAlias === '')).toBe(false);
      expect(closedRenders.length).toBeGreaterThan(0);
      expect(closedRenders.every((r) => r.mapAlias === '新名称' && r.deviceAlias === '新名称')).toBe(true);
      expect(aliasWhenBgReadStarted).toBe('新名称');
      expect(remoteProjectAliasesSnapshot().get('mac-1')).toMatchObject({
        aliases: [{ projectKey: 'local:/repo/app', alias: '新名称' }],
        icons: { 'local:/repo/app': 'symbol:Rocket:blue' },
        mutedProjects: ['local:/repo/app'],
        directories: { 'local:/repo/app': [{ path: '/repo/extra', access: 'read' }] },
        settingsSupported: true,
        settingsVersion: 12,
        creationRoot: '/repo',
        creationRootSource: 'setting',
        platform: 'darwin',
        ownerStamp: { dataOwnerId: 'user-a', ownerGeneration: 1 },
      });
      expect(getCount).toBe(2);

      hangingRefresh.reject(new Error('network timeout'));
      await flushMicrotasks();
      expect(unhandled).toEqual([]);
      expect(container.querySelector('[role="alert"]')).toBeNull();
      expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('新名称');
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('invokes onCreated before onClose immediately for new local project while background read hangs', async () => {
    const initialSnap = makeSnapshot('已有项目');
    const createdSnap = makeSnapshot('已有项目', {
      aliases: [
        { projectKey: 'local:/repo/app', alias: '已有项目' },
        { projectKey: 'local:/repo/new-app', alias: '新本地项目' },
      ],
      createdProjectKey: 'local:/repo/new-app',
    });
    await refreshRemoteProjectAliases('mac-1', async () => initialSnap);

    let getCount = 0;
    const hangingRefresh = deferred<HostProjectAliasesSnapshot>();
    h.invoke.mockImplementation((_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) {
        if (args[0] && typeof args[0] === 'object' && 'previewName' in args[0]) {
          return Promise.resolve({
            ...initialSnap,
            folderAvailability: {
              requestedPath: '/repo/new-app',
              existingKind: null,
              suggestedName: 'new-app',
            },
          });
        }
        getCount += 1;
        return getCount === 1 ? Promise.resolve(initialSnap) : hangingRefresh.promise;
      }
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.resolve(createdSnap);
      return Promise.resolve(null);
    });

    const events: string[] = [];
    const onCreated = vi.fn((dir: string) => events.push(`created:${dir}`));
    const onClose = vi.fn(() => events.push('close'));
    await renderSheet({
      create: true,
      projectKey: 'local:',
      title: '',
      directory: '',
      onCreated,
      onClose,
    });

    await editAndSave('新本地项目');
    await flushMicrotasks();

    expect(events).toEqual(['created:/repo/new-app', 'close']);
    expect(
      remoteProjectAliasesSnapshot()
        .get('mac-1')
        ?.aliases.find((row) => row.projectKey === 'local:/repo/new-app')?.alias,
    ).toBe('新本地项目');
  });

  it('keeps original wait-for-refresh behavior when an older host returns an incomplete save reply', async () => {
    const initialSnap = makeSnapshot('旧名称');
    const refreshedSnap = makeSnapshot('旧宿主刷新后名称');
    await refreshRemoteProjectAliases('mac-1', async () => initialSnap);

    let getCount = 0;
    const followUp = deferred<HostProjectAliasesSnapshot>();
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) {
        getCount += 1;
        return getCount === 1 ? Promise.resolve(initialSnap) : followUp.promise;
      }
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.resolve({});
      return Promise.resolve(null);
    });

    const { onClose } = await renderSheet();
    await editAndSave('旧宿主刷新后名称');
    await flushMicrotasks();

    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { followUp.resolve(refreshedSnap); });
    await flushMicrotasks();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('旧宿主刷新后名称');
  });

  it('still records repository import progress and normal save snapshot after unmount without firing callbacks', async () => {
    const initialSnap = makeSnapshot('旧名称');
    await refreshRemoteProjectAliases('mac-1', async () => initialSnap);

    const lateImportReply = deferred<{ importJob: Record<string, unknown> }>();
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return Promise.resolve(initialSnap);
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return lateImportReply.promise;
      return Promise.resolve(null);
    });

    const onCreated = vi.fn();
    const onImportStarted = vi.fn();
    const onClose = vi.fn();
    await renderSheet({
      create: true,
      projectKey: 'local:',
      title: '',
      directory: '',
      onCreated,
      onImportStarted,
      onClose,
    });
    await editAndSave('https://github.com/example/demo-repo.git');
    await act(async () => { root.unmount(); });

    const importJob = {
      id: 'job-late-1',
      name: 'demo-repo',
      directory: '/repo/demo-repo',
      status: 'cloning',
    };
    await act(async () => { lateImportReply.resolve({ importJob }); });
    await flushMicrotasks();

    expect(h.upsertImport).toHaveBeenCalledWith('mac-1', importJob);
    expect(onImportStarted).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    root = createRoot(container);
    const lateEditReply = deferred<HostProjectAliasesSnapshot>();
    const editedSnap = makeSnapshot('卸载后仍写入的新名称');
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return Promise.resolve(editedSnap);
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return lateEditReply.promise;
      return Promise.resolve(null);
    });
    await renderSheet({ onCreated, onClose });
    await editAndSave('卸载后仍写入的新名称');
    await act(async () => { root.unmount(); });
    await act(async () => { lateEditReply.resolve(editedSnap); });
    await flushMicrotasks();

    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('卸载后仍写入的新名称');
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('does not let an earlier late save overwrite a newer applied save and still refreshes in background', async () => {
    const snap0 = makeSnapshot('原始名称');
    const snap1 = makeSnapshot('第一次保存');
    const snap2 = makeSnapshot('第二次保存');
    await refreshRemoteProjectAliases('mac-1', async () => snap0);

    const save1 = deferred<HostProjectAliasesSnapshot>();
    const bgRefresh1 = deferred<HostProjectAliasesSnapshot>();
    const bgRefresh2 = deferred<HostProjectAliasesSnapshot>();
    let setCalls = 0;
    let getCalls = 0;
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) {
        getCalls += 1;
        if (getCalls <= 2) return Promise.resolve(snap0);
        if (getCalls === 3) return bgRefresh1.promise;
        return bgRefresh2.promise;
      }
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        setCalls += 1;
        return setCalls === 1 ? save1.promise : Promise.resolve(snap2);
      }
      return Promise.resolve(null);
    });

    const { onClose: onClose1 } = await renderSheet({ key: 'late-s1', title: '原始名称' });
    await editAndSave('第一次保存');
    await act(async () => { root.unmount(); });

    root = createRoot(container);
    const { onClose: onClose2 } = await renderSheet({ key: 'late-s2', title: '原始名称' });
    await editAndSave('第二次保存');
    await flushMicrotasks();

    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第二次保存');
    const getCallsAfterSave2 = getCalls;

    await act(async () => { save1.resolve(snap1); });
    await flushMicrotasks();

    expect(onClose1).not.toHaveBeenCalled();
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第二次保存');
    await act(async () => { bgRefresh1.resolve(snap2); });
    await flushMicrotasks();
    expect(getCalls).toBeGreaterThan(getCallsAfterSave2);
    await act(async () => { bgRefresh2.resolve(snap1); });
    await flushMicrotasks();
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第一次保存');
  });

  it('applies and closes immediately on a second consecutive save and ignores the first slow background read', async () => {
    const snap0 = makeSnapshot('原始名称');
    const snap1 = makeSnapshot('第一次保存');
    const snap2 = makeSnapshot('第二次保存');
    await refreshRemoteProjectAliases('mac-1', async () => snap0);

    const read1 = deferred<HostProjectAliasesSnapshot>();
    const read2 = deferred<HostProjectAliasesSnapshot>();
    let setCalls = 0;
    let getCalls = 0;
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) {
        getCalls += 1;
        if (getCalls === 1) return Promise.resolve(snap0);
        if (getCalls === 2) return read1.promise;
        return read2.promise;
      }
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        setCalls += 1;
        return Promise.resolve(setCalls === 1 ? snap1 : snap2);
      }
      return Promise.resolve(null);
    });

    const { onClose: onClose1 } = await renderSheet({ key: 'seq-s1', title: '原始名称' });
    await editAndSave('第一次保存');
    await flushMicrotasks();
    expect(onClose1).toHaveBeenCalledTimes(1);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第一次保存');

    const { onClose: onClose2 } = await renderSheet({ key: 'seq-s2', title: '第一次保存' });
    await editAndSave('第二次保存');
    await flushMicrotasks();
    expect(onClose2).toHaveBeenCalledTimes(1);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第二次保存');

    read1.resolve(snap1);
    await flushMicrotasks();
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第二次保存');

    read2.resolve(snap2);
    await flushMicrotasks();
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('第二次保存');
  });

  it('closes normally with a single save when projectKey changes mid-save on the same device', async () => {
    const initialSnap = makeSnapshot('旧名称');
    const savedSnap = makeSnapshot('新名称');
    await refreshRemoteProjectAliases('mac-1', async () => initialSnap);

    const pendingSave = deferred<HostProjectAliasesSnapshot>();
    let setCalls = 0;
    let saved = false;
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return Promise.resolve(saved ? savedSnap : initialSnap);
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) {
        setCalls += 1;
        return pendingSave.promise;
      }
      return Promise.resolve(null);
    });

    const onClose = vi.fn();
    await renderSheet({ projectKey: 'local:/repo/app', onClose });
    await editAndSave('新名称');

    await renderSheet({ projectKey: 'remote:ssh-1:/repo/app', onClose });
    saved = true;
    await act(async () => { pendingSave.resolve(savedSnap); });
    await flushMicrotasks();

    expect(setCalls).toBe(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('新名称');
  });

  it('ignores late save after switching device with revoked source and ignores late read after account switch', async () => {
    const snapA = makeSnapshot('电脑A旧名');
    const snapASaved = makeSnapshot('电脑A新名');
    await refreshRemoteProjectAliases('mac-1', async () => snapA);

    const lateSet = deferred<HostProjectAliasesSnapshot>();
    let mac1Revoked = false;
    h.invoke.mockImplementation((deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) {
        if (deviceId === 'mac-1' && mac1Revoked) return Promise.reject(new Error('REMOTE_DISABLED'));
        return Promise.resolve(snapA);
      }
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return lateSet.promise;
      return Promise.resolve(null);
    });

    const onClose = vi.fn();
    const onCreated = vi.fn();
    await renderSheet({ deviceId: 'mac-1', title: '电脑A旧名', onCreated, onClose });
    await editAndSave('电脑A新名');

    await renderSheet({ deviceId: 'mac-2', title: '电脑B', onCreated, onClose });
    await act(async () => {
      mac1Revoked = true;
      suspendRemoteProjectAliases('mac-1');
      removeRemoteProjectAliases('mac-1');
      lateSet.resolve(snapASaved);
    });
    await flushMicrotasks();

    expect(onClose).not.toHaveBeenCalled();
    expect(onCreated).not.toHaveBeenCalled();
    expect(remoteProjectAliasesSnapshot().has('mac-1')).toBe(false);

    const snapB = makeSnapshot('账号A保存');
    const lateBgRead = deferred<HostProjectAliasesSnapshot>();
    let getCount = 0;
    await refreshRemoteProjectAliases('mac-2', async () => snapA);
    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) {
        getCount += 1;
        return getCount === 1 ? Promise.resolve(snapA) : lateBgRead.promise;
      }
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.resolve(snapB);
      return Promise.resolve(null);
    });
    await renderSheet({ key: 'acct-switch', deviceId: 'mac-2', title: '电脑A旧名' });
    await editAndSave('账号A保存');
    await flushMicrotasks();

    await act(async () => {
      accountGen += 1;
      setMobileAuthOwner('user-b', 'global');
      setRemoteProjectAliasesAccount('user-b', accountGen);
      lateBgRead.resolve(snapB);
    });
    await flushMicrotasks();
    expect(remoteProjectAliasesSnapshot().size).toBe(0);
  });

  it('keeps sheet open and preserves edited form values when save itself fails', async () => {
    const initialSnap = makeSnapshot('原始名称');
    await refreshRemoteProjectAliases('mac-1', async () => initialSnap);

    h.invoke.mockImplementation((_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return Promise.resolve(initialSnap);
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return Promise.reject(new Error('save rejected'));
      return Promise.resolve(null);
    });

    const { onClose } = await renderSheet({ title: '原始名称' });
    await editAndSave('用户未保存的新名称');
    await flushMicrotasks();

    expect(onClose).not.toHaveBeenCalled();
    expect(h.trailingAction?.busy).toBe(false);
    expect(h.nameInput?.value).toBe('用户未保存的新名称');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('settings.projectInfo.');
    expect(remoteProjectAliasesSnapshot().get('mac-1')?.aliases[0]?.alias).toBe('原始名称');
  });
});

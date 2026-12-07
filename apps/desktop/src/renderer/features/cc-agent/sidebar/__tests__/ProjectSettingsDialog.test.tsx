// @vitest-environment jsdom

// 测试价值
// - 生产入口与可观察结果：渲染真实 ProjectSettingsDialog，经真实 useProjectInfo 与
//   remoteProjectAliases 快照加载项目信息，模拟用户在名称输入框改名并点击保存，断言
//   sidebar-settings:set-project-info 请求体中的 value.name、旧 device: 覆盖清理与关闭回调。
// - 规则依据：docs/product-rules/project-settings.md「显示名可编辑」、
//   docs/dev-rules/engineering-conventions.md §3.2。
// - 现有覆盖缺口：ProjectSettingsDialog 原无单测，同类测试未覆盖「把消歧路径名或已有别名
//   改回目录 basename」被误当成清空别名的回归。
// - 最小失败输入：同名消歧项目 displayName="ubuntu/source/smg"（workingDir="/home/ubuntu/source/smg"）
//   或已别名项目 displayName="smg-host"，用户输入 "smg" 并保存。
// - tier：unit（jsdom，进程内，无真实 IO/网络）。

import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { remoteProjectAliases } from '@/features/device-link/remoteProjectAliases';
import {
  PROJECT_ALIASES_GET_CHANNEL,
  PROJECT_SETTINGS_SET_CHANNEL,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import type { ProjectNode } from '../../lib/projectGrouping';
import { ProjectSettingsDialog } from '../ProjectSettingsDialog';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const OWNER_STAMP = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
const DEVICE_ID = 'device-host-1';

function makeProject(overrides: Partial<ProjectNode> = {}): ProjectNode {
  return {
    projectKey: `device:${DEVICE_ID}:/home/ubuntu/source/smg`,
    scope: 'remote',
    workingDir: '/home/ubuntu/source/smg',
    remoteHostId: null,
    deviceLinkDeviceId: DEVICE_ID,
    deviceLinkDeviceName: 'dev-host',
    deviceLinkConnectionStatus: 'connected',
    displayName: 'ubuntu/source/smg',
    segments: 3,
    sessions: [],
    latestActivityAt: '2026-12-02T00:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(
  aliases: HostProjectAliasesSnapshot['aliases'] = [],
): HostProjectAliasesSnapshot {
  return {
    aliases,
    icons: {},
    directories: {},
    settingsSupported: true,
    settingsVersion: 7,
    platform: 'linux',
    ownerStamp: OWNER_STAMP,
  };
}

describe('ProjectSettingsDialog', () => {
  const invoke = vi.fn();
  const deleteLocalAlias = vi.fn();
  const updateLocalInfo = vi.fn();

  beforeEach(() => {
    invoke.mockReset();
    deleteLocalAlias.mockReset().mockResolvedValue(undefined);
    updateLocalInfo.mockReset().mockResolvedValue({});
    setDataOwnerGeneration(OWNER_STAMP.dataOwnerId, OWNER_STAMP.ownerGeneration);
    remoteProjectAliases.clear();
    Object.assign(window, {
      electronAPI: {
        deviceLink: { invoke },
        localDb: {
          projectAliases: {
            delete: deleteLocalAlias,
            updateInfo: updateLocalInfo,
            snapshot: vi.fn().mockResolvedValue(makeSnapshot()),
            onChanged: vi.fn(() => () => {}),
            iconImage: vi.fn().mockResolvedValue(null),
          },
          recentWorkdirs: {
            list: vi.fn().mockResolvedValue([]),
          },
        },
        dialog: {
          showOpenDirectory: vi.fn(),
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    remoteProjectAliases.clear();
  });

  async function seedRemoteSnapshot(aliases: HostProjectAliasesSnapshot['aliases'] = []) {
    const snap = makeSnapshot(aliases);
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snap;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return {};
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);
  }

  async function renderDialog(project: ProjectNode, onClose: () => void) {
    let view!: ReturnType<typeof render>;
    await act(async () => {
      view = render(<ProjectSettingsDialog project={project} onClose={onClose} />);
      await Promise.resolve();
    });
    return view;
  }

  // #15174, unit: a Windows host may allocate a numbered folder after the preview renders.
  it('previews the target location and opens the actual directory from the remote creation receipt', async () => {
    const snap = { ...makeSnapshot(), platform: 'win32', settingsVersion: 8, creationRoot: 'D:\\Projects\\' };
    const candidate = 'D:\\Projects\\Demo-3';
    const actual = 'D:\\Projects\\Demo-4';
    invoke.mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) =>
      channel === PROJECT_ALIASES_GET_CHANNEL
        ? args?.length ? { ...snap, folderAvailability: { requestedPath: 'D:\\Projects\\Demo', existingKind: 'directory', availablePath: candidate } } : snap
        : { createdProjectKey: `local:${actual}` },
    );
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);
    const onCreated = vi.fn();
    const view = render(
      <ProjectSettingsDialog
        project={makeProject({ workingDir: '', displayName: '' })}
        create
        onClose={vi.fn()}
        onCreated={onCreated}
      />,
    );
    const input = view.getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'Demo' } });
    expect(view.getByText('D:\\Projects\\Demo')).toBeTruthy();
    expect(view.getByText('projectSettings.automaticMain')).toBeTruthy();
    expect(view.getByRole('button', { name: 'projectSettings.chooseExistingFolder' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createAction' }));
    expect(await view.findByText(candidate)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    expect(view.getByRole('button', { name: 'projectSettings.useExistingFolder' })).toBeTruthy();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.changeIcon' }));
    fireEvent.click(view.getByRole('button', { name: 'Folder' }));
    const applyIcon = view.getByRole('button', { name: 'projectSettings.applyIcon' }) as HTMLButtonElement;
    expect(applyIcon.disabled).toBe(false);
    fireEvent.click(applyIcon);
    expect((view.getByRole('button', { name: 'projectSettings.createAction' }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.getByText(candidate)).toBeTruthy();
    expect(onCreated).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole('button', { name: 'projectSettings.createNamedFolder' }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(actual));
    expect(invoke).toHaveBeenCalledWith(DEVICE_ID, PROJECT_SETTINGS_SET_CHANNEL, [
      expect.objectContaining({ projectKey: 'local:', create: true }),
    ]);
  });

  it('saves explicit basename alias when renaming a disambiguated project back to its folder name', async () => {
    await seedRemoteSnapshot([]);
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = await renderDialog(makeProject(), onClose);

    const input = getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'smg' } });

    const saveButton = getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          create: false,
          projectKey: 'local:/home/ubuntu/source/smg',
          field: 'profile',
          value: { name: 'smg' },
        }),
      ],
    );
    expect(deleteLocalAlias).toHaveBeenCalledWith(`device:${DEVICE_ID}:/home/ubuntu/source/smg`);
  });

  it('saves explicit basename alias when renaming an already-aliased colliding project to its folder name', async () => {
    await seedRemoteSnapshot([{ projectKey: 'local:/home/ubuntu/source/smg', alias: 'smg-host' }]);
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = await renderDialog(
      makeProject({ displayName: 'smg-host', segments: 0 }),
      onClose,
    );

    const input = getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: 'smg' } });

    const saveButton = getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          value: { name: 'smg' },
        }),
      ],
    );
  });

  it('clears the alias when the user empties the name field', async () => {
    await seedRemoteSnapshot([{ projectKey: 'local:/home/ubuntu/source/smg', alias: 'smg-host' }]);
    const onClose = vi.fn();
    const { getByLabelText, getByRole } = await renderDialog(
      makeProject({ displayName: 'smg-host', segments: 0 }),
      onClose,
    );

    const input = getByLabelText('projectSettings.name') as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(false));
    fireEvent.change(input, { target: { value: '   ' } });

    const saveButton = getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });

    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          value: { name: '' },
        }),
      ],
    );
  });

  it('shows and saves project notification mute toggle only when host supports settingsVersion >= 9', async () => {
    // Old host (settingsVersion: 7): toggle hidden.
    await seedRemoteSnapshot([]);
    const oldView = await renderDialog(makeProject(), vi.fn());
    expect(oldView.queryByRole('switch', { name: 'projectSettings.muteNotifications' })).toBeNull();
    oldView.unmount();

    // New host (settingsVersion: 9): toggle shown and saved inside profile payload.
    const snapV9: HostProjectAliasesSnapshot = {
      ...makeSnapshot([]),
      settingsVersion: 9,
      mutedProjects: [],
    };
    invoke.mockImplementation(async (_deviceId: string, channel: string) => {
      if (channel === PROJECT_ALIASES_GET_CHANNEL) return snapV9;
      if (channel === PROJECT_SETTINGS_SET_CHANNEL) return { ...snapV9, mutedProjects: ['local:/home/ubuntu/source/smg'] };
      return null;
    });
    await remoteProjectAliases.refresh(DEVICE_ID, () => true, true);

    const onClose = vi.fn();
    const view = await renderDialog(makeProject(), onClose);
    const muteSwitch = await view.findByRole('switch', { name: 'projectSettings.muteNotifications' });
    expect(muteSwitch.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(muteSwitch);
    expect(muteSwitch.getAttribute('aria-checked')).toBe('true');

    const saveButton = view.getByRole('button', { name: 'projectSettings.save' });
    await act(async () => {
      fireEvent.click(saveButton);
    });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(invoke).toHaveBeenCalledWith(
      DEVICE_ID,
      PROJECT_SETTINGS_SET_CHANNEL,
      [
        expect.objectContaining({
          create: false,
          projectKey: 'local:/home/ubuntu/source/smg',
          field: 'profile',
          value: { notificationsMuted: true },
        }),
      ],
    );
  });
});

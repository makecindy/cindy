// @vitest-environment jsdom
// #16387: exercise the mobile form's preview, reuse action, and creation payload.
// The transport supplies the target computer's spelling and a stale-target failure.
import { act, createElement, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProjectSettingsSheet } from '../session/ProjectSettingsSheet';

const host = vi.hoisted(() => ({
  snapshot: { aliases: [], platform: 'darwin', settingsVersion: 8, creationRoot: '/Projects',
    ownerStamp: { dataOwnerId: 'test', ownerGeneration: 1 } },
  invoke: vi.fn(),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ invoke: host.invoke }) }));
vi.mock('../session/remoteProjectAliases', () => ({
  useRemoteProjectAliases: () => new Map([['mac', host.snapshot]]),
  refreshRemoteProjectAliases: vi.fn(),
}));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => 'test', isMobileAuthOwnerCurrent: () => true }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native', () => ({
  View: ({ children }: { children: ReactNode }) => createElement('section', {}, children),
  Pressable: ({ children }: { children: ReactNode }) => createElement('div', {}, children), ActivityIndicator: () => null, Alert: {}, Keyboard: { dismiss() {} },
  StyleSheet: { create: (value: unknown) => value },
}));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), radius: {}, spacing: {}, typeScale: {}, lineHeight: {}, fontWeight: {}, iconSize: {} }));
vi.mock('lucide-react-native', () => ({ Archive: () => null, ArchiveRestore: () => null, ChevronDown: () => null, FolderMinus: () => null, Pencil: () => null, Check: () => null }));
vi.mock('expo-clipboard', () => ({}));
vi.mock('@/device-link/mobileMakerTransport', () => ({ createMobileMakerTransport: () => ({}) }));
vi.mock('../session/useOrcaWorkerDirectoryPicker', () => ({ useOrcaWorkerDirectoryPicker: () => ({}) }));
vi.mock('../session/OrcaWorkerDirectoryPicker', () => ({ OrcaWorkerDirectoryPicker: () => null }));
vi.mock('../session/useProjectArchiveAction', () => ({ useProjectArchiveAction: () => ({}) }));
vi.mock('../session/remoteRecentWorkdirs', () => ({}));
vi.mock('../session/SettingsGroupRows', () => ({ SettingsGroup: 'section', SettingsSwitchRow: () => null }));
vi.mock('@/device-link/MobileDeviceIcon', () => ({ LinkedMobileDeviceIcon: () => null }));
vi.mock('../session/ProjectIcon', () => ({ useAutomaticProjectIcon: () => ({}), ProjectIcon: () => null }));
vi.mock('../session/ProjectDirectoriesEditor', () => ({
  ProjectDirectoriesEditor: ({ mainDirectory }: { mainDirectory: string }) => createElement('output', {}, mainDirectory),
}));
type Action = { label: string; onPress(): void; disabled?: boolean };
function button(action: Action) {
  return createElement('button', { disabled: action.disabled, onClick: action.onPress }, action.label);
}
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: Action }) => button(action), MainWindowOptionButton: () => null,
}));
vi.mock('../session/FormSheet', () => ({
  FormSheet: ({ trailingAction, children }: { trailingAction?: Action; children: ReactNode }) =>
    createElement('section', {}, trailingAction && button(trailingAction), children),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => createElement('span', {}, children),
  TextInput: ({ onChangeText }: { onChangeText(text: string): void }) =>
    createElement('input', { onInput: (event) => onChangeText(event.currentTarget.value) }),
}));

it('submits the chosen disk spelling, offers reselection on a changed target, and reports the created directory', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const onCreated = vi.fn();
  const selected = '/Projects/demo';
  const click = async (suffix: string) => {
    const action = [...container.querySelectorAll('button')].find((item) => item.textContent?.endsWith(suffix));
    expect(action?.disabled).toBe(false);
    await act(async () => action!.click());
  };
  try {
    await act(async () => root.render(createElement(ProjectSettingsSheet, {
      deviceId: 'mac', projectKey: '', title: '', directory: '', visible: true, create: true, onCreated, onClose: vi.fn(),
    })));
    const input = container.querySelector('input')!;
    await act(async () => {
      input.value = 'Demo';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    host.invoke.mockResolvedValueOnce({ ...host.snapshot, folderAvailability: {
      requestedPath: selected, existingKind: 'directory', availablePath: '/Projects/Demo-2',
    } });
    await click('createAction');
    await click('useExistingFolder');
    expect(container.querySelector('output')?.textContent).toBe(selected);
    host.invoke.mockRejectedValueOnce(new Error('[WRITABLE_DIRECTORY_TARGET_CHANGED] target changed'));
    await click('createAction');
    expect(container.textContent).toContain('session.new.worktreeDetectFailed');
    expect(onCreated).not.toHaveBeenCalled();
    host.invoke.mockResolvedValueOnce({ createdProjectKey: 'local:' + selected });
    await click('createAction');
    expect(host.invoke.mock.lastCall?.[2][0]).toMatchObject({ create: true, projectKey: 'local:' + selected, value: { name: 'Demo' } });
    expect(onCreated).toHaveBeenCalledWith(selected);
  } finally {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  }
});

// @vitest-environment jsdom
import { act, type PropsWithChildren } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PROJECT_SETTINGS_SET_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { ProjectSettingsSheet } from '@/session/ProjectSettingsSheet';

const h = vi.hoisted(() => ({ invoke: vi.fn(), close: vi.fn(), version: 12 }));
vi.mock('react-native', () => ({
  View: ({ children }: PropsWithChildren) => children,
  Pressable: ({ children }: PropsWithChildren) => children,
  Keyboard: { dismiss: vi.fn() }, StyleSheet: { create: (v: unknown) => v },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('expo-clipboard', () => ({}));
vi.mock('react-native-svg', () => ({}));
vi.mock('lucide-react-native', () => ({ Pencil: () => null }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {}, mode: 'light' }) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: PropsWithChildren) => <span>{children}</span>,
  TextInput: (p: { accessibilityLabel: string; value: string; onChangeText(text: string): void }) =>
    <input aria-label={p.accessibilityLabel} value={p.value} onInput={e => p.onChangeText(e.currentTarget.value)} onChange={() => {}} />,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowOptionButton: (p: { label: string; onPress(): void }) => <button onClick={p.onPress}>{p.label}</button>,
}));
vi.mock('@/session/FormSheet', () => ({
  FormSheet: ({ trailingAction, children }: PropsWithChildren<{ trailingAction: { disabled: boolean; onPress(): void } }>) =>
    <><button disabled={trailingAction.disabled} onClick={trailingAction.onPress}>Create</button>{children}</>,
}));
vi.mock('@/session/SettingsGroupRows', () => ({ SettingsGroup: () => null, SettingsSwitchRow: () => null }));
vi.mock('@/session/ProjectDirectoriesEditor', () => ({ ProjectDirectoriesEditor: () => null }));
vi.mock('@/session/ProjectIcon', () => ({ ProjectIcon: () => null, useAutomaticProjectIcon: () => ({}) }));
vi.mock('@/session/useProjectArchiveAction', () => ({ useProjectArchiveAction: () => ({}) }));
vi.mock('@/session/remoteRecentWorkdirs', () => ({}));
vi.mock('@/session/OrcaWorkerDirectoryPicker', () => ({ OrcaWorkerDirectoryPicker: () => null }));
vi.mock('@/session/useOrcaWorkerDirectoryPicker', () => ({ useOrcaWorkerDirectoryPicker: () => ({}) }));
vi.mock('@/session/projectImportStore', () => ({}));
vi.mock('@/device-link/mobileMakerTransport', () => ({ createMobileMakerTransport: () => ({}) }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({ invoke: h.invoke }) }));
vi.mock('@/device-link/MobileDeviceIcon', () => ({ LinkedMobileDeviceIcon: () => null }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => 'fixture', isMobileAuthOwnerCurrent: () => true }));
vi.mock('@/session/remoteProjectAliases', () => ({
  refreshRemoteProjectAliases: vi.fn(),
  useRemoteProjectAliases: () => new Map([['host', { settingsVersion: h.version, aliases: [], platform: 'linux',
    ownerStamp: { dataOwnerId: 'fixture', ownerGeneration: 3 } }]]),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
let container: HTMLDivElement;
const first = 'https://example.invalid/team/first.git';
const second = 'https://example.invalid/team/second.git';
const click = (label: string) => [...container.querySelectorAll('button')].find(node => node.textContent === label)!.click();
function edit(value: string, field = 'repository') {
  const input = container.querySelector<HTMLInputElement>(`input[aria-label="settings.projectInfo.${field}"]`)!;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
beforeEach(() => {
  vi.clearAllMocks();
  h.version = 12;
  h.invoke.mockResolvedValue({ createdProjectKey: 'local:/second' });
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(() => act(() => root.unmount()));

async function openRepository() {
  await act(async () => root.render(<ProjectSettingsSheet visible create deviceId="host" projectKey="local:" title="" directory="" onClose={h.close} />));
  await act(async () => click('settings.projectInfo.sourceShort_repository'));
  await act(async () => edit(first));
}

it.each([11, 12])('creates from the last repository edit in the same batch on host version %i', async version => {
  h.version = version;
  await openRepository();
  await act(async () => { edit(second); click('Create'); });
  expect(h.invoke).toHaveBeenCalledOnce();
  expect(h.invoke).toHaveBeenCalledWith('host', PROJECT_SETTINGS_SET_CHANNEL, [expect.objectContaining({
    repositoryUrl: second, value: expect.objectContaining({ name: 'second' }),
  })]);
  expect(h.invoke.mock.calls[0][2][0].asyncImport).toBe(version === 12 ? true : undefined);
});

it.each(['', 'not a repository'])('does not import the previous repository after replacing its address with "%s"', async value => {
  await openRepository();
  await act(async () => { edit(value); click('Create'); });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.close).not.toHaveBeenCalled();
  expect(container.textContent).toContain('settings.projectInfo.invalidRepository');
});

it('keeps a custom name while replacing the repository address', async () => {
  await openRepository();
  await act(async () => { edit('Notebook', 'name'); edit(second); click('Create'); });
  expect(h.invoke.mock.calls[0][2][0]).toMatchObject({ repositoryUrl: second, value: { name: 'Notebook' } });
});

it('does not import a repository after changing the source to a local folder', async () => {
  await openRepository();
  await act(async () => { click('settings.projectInfo.sourceShort_local'); click('Create'); });
  expect(h.invoke).not.toHaveBeenCalled();
  expect(h.close).not.toHaveBeenCalled();
});

it('uses the confirmed address when editing and creating in separate batches', async () => {
  await openRepository();
  await act(async () => edit(second, 'name'));
  await act(async () => click('Create'));
  expect(h.invoke.mock.calls[0][2][0]).toMatchObject({ repositoryUrl: second, value: { name: 'second' } });
  expect(h.close).toHaveBeenCalledOnce();
});

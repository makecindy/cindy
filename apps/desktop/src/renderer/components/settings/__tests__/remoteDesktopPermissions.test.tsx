// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import remoteDesktopIcon from '@/assets/system-settings/remote-desktop.png';
import { RemoteDesktopPermissions } from '../RemoteDesktopPermissions';
const t = vi.hoisted(() => vi.fn((key: string) => key));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
afterEach(() => {
  cleanup();
  t.mockClear();
  vi.useRealTimers();
});
it('shows independent permission rows, opens only the selected permission, and refreshes automatically', async () => {
  vi.useFakeTimers();
  const permissions = vi.fn(async () => ({ screenRecording: 'missing', accessibility: 'granted' }));
  const openPermission = vi.fn(async () => {});
  Object.assign(window, { electronAPI: { remoteDesktop: { permissions, openPermission } } });
  render(<RemoteDesktopPermissions />);
  await act(async () => {});
  expect(openPermission).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole('button', {
      name: /remoteDesktop.screenRecording\s*remoteDesktop.openPermissionSettings/,
    }),
  );
  await act(async () => {});
  expect(openPermission).toHaveBeenCalledExactlyOnceWith('screenRecording');
  permissions.mockResolvedValue({ screenRecording: 'granted', accessibility: 'granted' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1500);
  });
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.permissionsReady');
  cleanup();
  const count = permissions.mock.calls.length;
  await vi.advanceTimersByTimeAsync(3000);
  expect(permissions).toHaveBeenCalledTimes(count);
});
it('asks KDE for one approval that covers both viewing and control', async () => {
  const openPermission = vi.fn(async () => {});
  const permissions = vi.fn(async () => ({
    screenRecording: 'missing',
    accessibility: 'missing',
    kdeRemoteControl: true,
  }));
  Object.assign(window, {
    electronAPI: { platform: 'linux', remoteDesktop: { permissions, openPermission } },
  });
  render(<RemoteDesktopPermissions />);
  const buttons = await screen.findAllByRole('button', {
    name: /remoteDesktop.openPermissionSettings/,
  });
  expect(buttons).toHaveLength(1);
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.kdePermissionIntro');
  expect(screen.getByText('remoteDesktop.kdePermissionHelp')).toBeTruthy();
  expect(screen.queryByText('remoteDesktop.screenRecordingHelp')).toBeNull();
  fireEvent.click(buttons[0]);
  await act(async () => {});
  expect(openPermission).toHaveBeenCalledExactlyOnceWith('screenRecording');
});
it('keeps KDE wording away from other Linux desktops', async () => {
  const permissions = vi.fn(async () => ({ screenRecording: 'missing', accessibility: 'missing' }));
  Object.assign(window, { electronAPI: { platform: 'linux', remoteDesktop: { permissions } } });
  render(<RemoteDesktopPermissions />);
  await screen.findAllByRole('button', { name: /remoteDesktop.openPermissionSettings/ });
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.permissionsIntro');
  expect(screen.queryByText('remoteDesktop.kdePermissionHelp')).toBeNull();
});
it('offers a separate system window only for the pane the host could not finish', async () => {
  const openPermission = vi.fn();
  const permissions = vi.fn(async () => ({
    screenRecording: 'missing', accessibility: 'missing', separateWindowRetries: ['accessibility'],
  }));
  Object.assign(window, { electronAPI: { remoteDesktop: { permissions, openPermission } } });
  render(<RemoteDesktopPermissions />);
  fireEvent.click(await screen.findByRole('button', { name: /remoteDesktop.accessibility\s*remoteDesktop.openPermissionInNewWindow/ }));
  await act(async () => {});
  expect(openPermission).toHaveBeenCalledExactlyOnceWith('accessibility');
});

it('names the independent service in both permission instructions when the main app is already authorized', async () => {
  const app = 'Cindy Remote Desktop';
  const status = { screenRecording: 'missing', accessibility: 'missing', permissionAppName: app, appBundlePath: '/state/CindyRemoteDaemon.app' } as const;
  const permissionResponse = Promise.withResolvers<typeof status>();
  Object.assign(window, { electronAPI: { platform: 'darwin', osRelease: '27.3.0', macPermissionAppName: 'Cindy', remoteDesktop: {
    permissions: vi.fn(() => permissionResponse.promise),
  } } });
  render(<RemoteDesktopPermissions />);
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.permissionChecking');
  expect(screen.queryByText('remoteDesktop.permissionsIntro')).toBeNull();
  await act(async () => { permissionResponse.resolve(status); });
  expect(screen.getByTestId('permission-listed-app').textContent).toContain(app);
  expect(screen.getByTestId('permission-listed-app').querySelector('img')?.getAttribute('src')).toBe(remoteDesktopIcon);
  expect(screen.getByText('remoteDesktop.standbyFullControl')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.standbyIntro');
  expect(screen.queryByText('remoteDesktop.permissionsIntro')).toBeNull();
  const details = screen.getByText('remoteDesktop.standbySteps').closest('details')!;
  expect(details.open).toBe(false);
  fireEvent.click(screen.getByText('remoteDesktop.standbySteps'));
  expect(details.open).toBe(true);
  expect(screen.getByText('macControlPermission.reviewWholeMac')).toBeTruthy();
  expect(t).toHaveBeenCalledWith('remoteDesktop.standbyPickerHint', { app });
  expect(t).toHaveBeenCalledWith('remoteDesktop.revealCurrentApp', { app });
  expect(t).toHaveBeenCalledWith('remoteDesktop.screenRecordingHelp', { app });
  expect(t).toHaveBeenCalledWith('macControlPermission.reviewWholeMac', { app });
});

it.each([
  ['27.2.9', '27.3.0', false],
  ['27.3', '26.3.0', true],
  ['27.10.0', '26.0.0', true],
  ['28.0', '26.0.0', true],
])('follows the controlled Mac running %s through both permission steps', async (macSystemVersion, osRelease, modern) => {
  const status = {
    macSystemVersion, appBundlePath: '/state/CindyRemoteDaemon.app',
    permissionAppName: 'Cindy Remote Desktop', screenRecording: 'missing', accessibility: 'missing',
  };
  const permissions = vi.fn().mockResolvedValue(status);
  Object.assign(window, { electronAPI: { platform: 'darwin', osRelease, remoteDesktop: { permissions } } });
  render(<RemoteDesktopPermissions />);
  await screen.findByText(modern ? 'remoteDesktop.standbyPickerHint' : 'remoteDesktop.standbyDragHint');
  expect(screen.queryByText('remoteDesktop.standbyControlHint')).toBeNull();
  expect(screen.queryByText(modern ? 'remoteDesktop.standbyDragHint' : 'remoteDesktop.standbyPickerHint')).toBeNull();

  permissions.mockResolvedValue({ ...status, screenRecording: 'granted' });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText(modern ? 'remoteDesktop.standbyControlHint' : 'remoteDesktop.standbyDragHint')).toBeTruthy();
  expect(screen.queryByText('remoteDesktop.standbyPickerHint')).toBeNull();
  expect(screen.queryByText(modern ? 'remoteDesktop.standbyDragHint' : 'remoteDesktop.standbyControlHint')).toBeNull();

  permissions.mockResolvedValue({ ...status, screenRecording: 'granted', accessibility: 'granted' });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText('remoteDesktop.permissionsReady')).toBeTruthy();
  expect(screen.queryByText(/remoteDesktop\.standby(Drag|Picker|Control)Hint/)).toBeNull();
});

it('follows a user who opens keyboard and mouse control before recording', async () => {
  const status = {
    permissionAppName: 'Cindy Remote Desktop', appBundlePath: '/state/CindyRemoteDaemon.app',
    screenRecording: 'missing', accessibility: 'missing', macSystemVersion: '27.3',
  };
  const permissions = vi.fn().mockResolvedValue(status);
  const openPermission = vi.fn();
  Object.assign(window, { electronAPI: { platform: 'darwin', remoteDesktop: { permissions, openPermission } } });
  render(<RemoteDesktopPermissions />);
  await screen.findByText('remoteDesktop.standbyPickerHint');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /remoteDesktop.accessibility/ })); });
  expect(openPermission).toHaveBeenCalledWith('accessibility');
  expect(screen.getByText('remoteDesktop.standbyControlHint')).toBeTruthy();
  expect(screen.queryByText('remoteDesktop.standbyPickerHint')).toBeNull();
  permissions.mockResolvedValue({ ...status, accessibility: 'granted' });
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText('remoteDesktop.standbyPickerHint')).toBeTruthy();
  expect(screen.queryByText('remoteDesktop.standbyControlHint')).toBeNull();
});

it('shows the list icon of the app that needs the permission', async () => {
  const permissionAppIcon = 'data:image/png;base64,AAAA';
  Object.assign(window, { electronAPI: { platform: 'darwin', osRelease: '25.1.0', remoteDesktop: {
    permissions: vi.fn().mockResolvedValue({
      screenRecording: 'missing', accessibility: 'missing', appBundlePath: '/state/CindyRemoteDaemon.app',
      permissionAppName: 'CindyRemoteDaemon', permissionAppIcon,
    }),
  } } });
  render(<RemoteDesktopPermissions />);
  const listed = await screen.findByTestId('permission-listed-app');
  expect(within(listed).getByText('CindyRemoteDaemon', { exact: true })).toBeTruthy();
  expect(listed.querySelector('img')?.getAttribute('src')).toBe(permissionAppIcon);
});

it('reveals the exact local installation only when requested', async () => {
  const appBundlePath = '/Users/test/Applications/Cindy Personal.app';
  const showItemInFolder = vi.fn().mockResolvedValue({ success: true });
  Object.assign(window, { electronAPI: { showItemInFolder, remoteDesktop: {
    permissions: vi.fn().mockResolvedValue({ screenRecording: 'missing', accessibility: 'missing', appBundlePath }),
  } } });
  render(<RemoteDesktopPermissions />);
  const reveal = await screen.findByRole('button', { name: 'remoteDesktop.revealInFinder' });
  expect(showItemInFolder).not.toHaveBeenCalled();
  fireEvent.click(reveal);
  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: appBundlePath });
});

it.each([
  ['26.4.0', {}, 'remoteDesktop.accessibilityHelp'],
  ['27.3.0', {}, 'macControlPermission.reviewWholeMac'],
  ['27.3.0', { accessibilityChosenAppsOnly: true }, 'macControlPermission.chosenAppsOnly'],
  ['27.2.0', { accessibilityChosenAppsOnly: true }, 'remoteDesktop.accessibilityHelp'],
])('on macOS %s %j explains the keyboard and mouse permission with %s', async (osRelease, extra, help) => {
  Object.assign(window, { electronAPI: { platform: 'darwin', osRelease, remoteDesktop: {
    permissions: vi.fn().mockResolvedValue({ screenRecording: 'granted', accessibility: 'missing', ...extra }),
  } } });
  render(<RemoteDesktopPermissions />);
  expect(await screen.findByText(help)).toBeTruthy();
  expect(screen.queryByText('macControlPermission.review')).toBeNull();
});

it('keeps the granted row inactive and removes drag instructions when the service is ready', async () => {
  const appBundlePath = '/state/CindyRemoteDaemon.app';
  const identity = { appBundlePath, permissionAppName: 'Cindy Remote Desktop' };
  const permissions = vi.fn().mockResolvedValue({ ...identity, screenRecording: 'granted', accessibility: 'missing' });
  const showItemInFolder = vi.fn().mockResolvedValue({ success: true });
  const openPermission = vi.fn();
  Object.assign(window, { electronAPI: { showItemInFolder, remoteDesktop: { permissions, openPermission } } });
  render(<RemoteDesktopPermissions />);
  await screen.findByText('remoteDesktop.standbyDragHint');
  expect(screen.queryByText('remoteDesktop.standbyPickerHint')).toBeNull();
  expect(screen.queryByRole('button', { name: /remoteDesktop.screenRecording/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.revealCurrentApp' }));
  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: appBundlePath });
  permissions.mockResolvedValue({ ...identity, screenRecording: 'granted', accessibility: 'granted' });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /remoteDesktop.accessibility/ })); });
  expect(openPermission).toHaveBeenCalledExactlyOnceWith('accessibility');
  expect(screen.getByRole('status').textContent).toBe('remoteDesktop.permissionsReady');
  expect(screen.queryByText('remoteDesktop.standbyDragHint')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('suspends permission checks while hidden and reflects changes on return', async () => {
  vi.useFakeTimers();
  const permissions = vi.fn(async () => ({ screenRecording: 'missing', accessibility: 'granted' }));
  Object.assign(window, { electronAPI: { platform: 'darwin', remoteDesktop: { permissions } } });
  const root = document.documentElement;
  try {
    render(<RemoteDesktopPermissions />);
    await act(async () => {});
    expect(permissions).toHaveBeenCalledTimes(1);
    await act(async () => { root.setAttribute('data-app-hidden', ''); });
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(permissions).toHaveBeenCalledTimes(1);
    permissions.mockResolvedValue({ screenRecording: 'granted', accessibility: 'granted' });
    await act(async () => { root.removeAttribute('data-app-hidden'); });
    expect(permissions).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: /remoteDesktop.screenRecording/ })).toBeNull();
  } finally {
    root.removeAttribute('data-app-hidden');
  }
});

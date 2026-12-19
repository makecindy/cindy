// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RemoteDesktopPermissions } from '../RemoteDesktopPermissions';
const t = vi.hoisted(() => vi.fn((key: string) => key));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
afterEach(() => {
  cleanup();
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
  await act(async () => { permissionResponse.resolve(status); });
  expect(screen.getByText('macControlPermission.reviewWholeMac')).toBeTruthy();
  expect(screen.getByTestId('permission-listed-app').textContent).toBe(app);
  expect(t).toHaveBeenCalledWith('remoteDesktop.permissionsIntro', { app });
  expect(t).toHaveBeenCalledWith('macControlPermission.reviewWholeMac', { app });
  expect(screen.queryByText('remoteDesktop.standbyDragHint')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /settings.computerUse.directControl.permissions.moreDetails/ }));
  expect(t).toHaveBeenCalledWith('remoteDesktop.standbyDragHint', { app });
  expect(t).toHaveBeenCalledWith('remoteDesktop.screenRecordingHelp', { app });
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
  expect(listed.textContent).toBe('CindyRemoteDaemon');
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
  if (help === 'remoteDesktop.accessibilityHelp')
    fireEvent.click(await screen.findByRole('button', { name: /settings.computerUse.directControl.permissions.moreDetails/ }));
  expect(await screen.findByText(help)).toBeTruthy();
  expect(screen.queryByText('macControlPermission.review')).toBeNull();
});

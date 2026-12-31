// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  local: [{ path: '/work/local-app', name: 'local-app' }],
  remote: {
    studio: [{ path: '/srv/remote-app', name: 'remote-app', remoteDevice: { deviceId: 'studio' } }],
    linux: [{ path: '/srv/linux-app', name: 'linux-app', remoteDevice: { deviceId: 'linux' } }],
  } as Record<string, { path: string; name: string; remoteDevice: { deviceId: string } }[]>,
  removeRemote: vi.fn(async () => {}),
  removeLocal: vi.fn(async () => {}),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { exists: () => true } }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));
vi.mock('@/lib/recentWorkdirsStore', () => ({
  recentWorkdirsStore: { remove: state.removeLocal },
}));
vi.mock('@/hooks/useProjectPickerOptions', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useProjectPickerOptions: () => state.local,
}));
vi.mock('@/hooks/useDeviceLinkProjects', () => ({
  useDeviceLinkProjects: (deviceId: string | null) => ({
    projects: deviceId ? state.remote[deviceId] : [],
    status: 'ready',
    error: null,
    retry: vi.fn(),
    removeProject: state.removeRemote,
  }),
}));
vi.mock('@/hooks/useFeishuBot', () => ({ useFeishuBot: () => ({ status: 'disconnected' }) }));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useModelGroups: () => ({ config: { routes: [] } }),
}));
vi.mock('@/hooks/useWecomGroupNotificationSettings', () => ({
  useWecomGroupNotificationSettings: () => ({}),
}));
vi.mock('@radix-ui/react-dialog', () => {
  const Pass = ({ children }: { children?: ReactNode }) => <>{children}</>;
  return {
    Root: Pass,
    Portal: Pass,
    Overlay: () => null,
    Content: Pass,
    Title: Pass,
    Description: Pass,
    Close: Pass,
  };
});
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children?: ReactNode }) => children,
}));

import { ScheduleFormDialog } from '../ScheduleFormDialog';

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.stubGlobal('electronAPI', {
    maker: {
      schedule: {
        webhookReceiver: async () => 'none',
        scriptCapabilityStatus: async () => ({ statuses: [] }),
      },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openProjectPicker(targetDeviceId: string | null) {
  const onSubmit = vi.fn(async () => {});
  render(
    <ScheduleFormDialog
      open
      initial={null}
      targetDeviceId={targetDeviceId}
      selectableDevices={[
        { deviceId: 'studio', name: 'Studio', platform: 'darwin', online: true },
        { deviceId: 'linux', name: 'Linux Box', platform: 'linux', online: true },
      ]}
      onOpenChange={() => {}}
      onSubmit={onSubmit}
      initialValues={{
        name: 'Script job',
        executionMode: 'script',
        scriptCommand: 'node check.mjs',
      }}
    />,
  );
  await click(screen.getByRole('button', { name: 'newChat.folderPicker.selectProject' }));
  return onSubmit;
}

const click = (element: HTMLElement) => act(async () => void fireEvent.click(element));

it('lists the remote device projects for a remote script automation and submits the chosen one', async () => {
  const onSubmit = await openProjectPicker('studio');
  expect(screen.queryByText('local-app')).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByText('remote-app'));
  });
  fireEvent.click(screen.getByRole('button', { name: 'scheduler.editor.promptDialog.createAria' }));
  await waitFor(() =>
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ executionMode: 'script', workingDir: '/srv/remote-app' }),
      false,
      'studio',
    ),
  );
});

it('removes a remote script project from the device without touching local recents', async () => {
  await openProjectPicker('studio');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.removeFromList' }));
  });
  expect(state.removeRemote).toHaveBeenCalledExactlyOnceWith(state.remote.studio[0]);
  expect(state.removeLocal).not.toHaveBeenCalled();
});

it('still lists local projects for a local script automation', async () => {
  await openProjectPicker(null);
  expect(screen.getByText('local-app')).toBeTruthy();
  expect(screen.queryByText('remote-app')).toBeNull();
});

it('relists the projects when the target device is switched in the open dialog', async () => {
  await openProjectPicker('studio');
  const projectButton = () =>
    screen.getByRole('button', { name: 'newChat.folderPicker.selectProject' });
  const devicePill = () => screen.getByTestId('create-agent-device-pill');
  const toggle = () => click(projectButton());
  const focusReturnsTo = (button: () => HTMLElement) =>
    waitFor(() => expect(document.activeElement).toBe(button()));
  const switchTo = async (name: string) => {
    await toggle();
    await focusReturnsTo(projectButton);
    await click(devicePill());
    await click(screen.getByText(name));
    await focusReturnsTo(devicePill);
    await toggle();
  };

  await switchTo('Linux Box');
  expect(screen.getByText('linux-app')).toBeTruthy();
  expect(screen.queryByText('remote-app')).toBeNull();

  await switchTo('ccAgent.sidebar.machineSwitcher.localMachine');
  expect(screen.getByText('local-app')).toBeTruthy();
  expect(screen.queryByText('linux-app')).toBeNull();
});

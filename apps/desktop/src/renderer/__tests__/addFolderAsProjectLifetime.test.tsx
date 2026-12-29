// @vitest-environment jsdom
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Sidebar } from '@/components/sidebar/Sidebar';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { __testing as ownerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { AddFolderAsProjectDialog } from '@/features/cc-agent/sidebar/AddFolderAsProject';
import { HeaderProjectDropdown } from '@/features/cc-agent/sidebar/HeaderProjectDropdown';
import type { ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import type { Session } from '@/lib/ccAgent.types';
import { recentWorkdirsStore } from '@/lib/recentWorkdirsStore';
import {
  getProjectFolderRegistration,
  setHeaderProjectMenu,
  setProjectFolderRegistration,
  setProjectSettings,
  useHeaderProjectMenu,
} from '@/state/headerProjectMenu';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/hooks/useSidebarMaterial', () => ({ useSidebarMaterial: () => {} }));
vi.mock('@/hooks/useMacFullscreen', () => ({ useMacFullscreen: () => ({ isMac: true, isFullscreen: false }) }));
vi.mock('@/lib/secondaryWindow', () => ({ isSecondaryWindow: () => true }));
vi.mock('@/features/feature-context', () => ({
  useFeatureSidebarUpper: () => <FeatureOwner />,
  useOwnsTopNavScrollableRows: () => true,
}));
vi.mock('@/features/cc-agent/sidebar/conversationSearchContext', () => ({
  ConversationSearchProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('@/components/sidebar/SidebarTopNav', () => ({ SidebarTopNav: () => null }));
vi.mock('@/components/sidebar/TaskListModeToggle', () => ({ TaskListModeToggle: () => null }));
vi.mock('@/components/sidebar/UpdateBanner', () => ({ UpdateBanner: () => null }));
vi.mock('@/components/sidebar/DatabaseSizeWarningBanner', () => ({ DatabaseSizeWarningBanner: () => null }));
vi.mock('@/components/sidebar/NativeBuildBanner', () => ({ NativeBuildBanner: () => null }));
vi.mock('@/features/peer-inbox/usePeerInbox', () => ({ usePeerInbox: () => ({ snapshot: null }) }));
vi.mock('@/components/sidebar/LocalNetworkBanner', () => ({ LocalNetworkBanner: () => null }));
vi.mock('@/components/sidebar/UserInfoSection', () => ({ UserInfoSection: () => null }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({ PluginUiSidebarSections: () => null }));

const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 4 };
const FOLDER = '/Users/me/Imported';
const ITEM = 'ccAgent.sidebar.projectAction.addFolderAsProject';

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

const project: ProjectNode = {
  projectKey: `local:${FOLDER}`,
  scope: 'local',
  workingDir: FOLDER,
  remoteHostId: null,
  deviceLinkDeviceId: null,
  deviceLinkDeviceName: null,
  deviceLinkConnectionStatus: null,
  displayName: 'Imported',
  segments: 1,
  sessions: [{
    id: 'task-1',
    workingDir: FOLDER,
    projectDir: null,
    workspaceKind: 'project',
    remoteHostId: null,
    deviceLinkDeviceId: null,
  } as unknown as Session],
  latestActivityAt: '2026-12-01T00:00:00.000Z',
};

function FeatureOwner() {
  const menu = useHeaderProjectMenu();
  return (
    <div data-testid="feature-owner">
      <ConfirmDialogProvider>
        {menu && (
          <HeaderProjectDropdown
            project={menu.project}
            request={menu}
            statusFilter="active"
            onSettings={vi.fn()}
            onCreateInProject={vi.fn()}
            onOpenConversationSearch={vi.fn()}
            onBrowseFiles={vi.fn()}
            onOpenInExplorer={vi.fn()}
            onArchiveAll={vi.fn()}
          />
        )}
        <AddFolderAsProjectDialog navigate={vi.fn()} />
      </ConfirmDialogProvider>
    </div>
  );
}

function installHost() {
  const grants = new Map<string, string>();
  const recent: Array<{ path: string; lastUsedAt: string; exists: boolean }> = [];
  let resolvePicker: (path: string | null) => void = () => {};
  let resolveFirst: typeof resolvePicker | undefined;
  const showOpenDirectory = vi.fn((params?: { projectGrantScope?: string }) =>
    new Promise<{ success: boolean; path: string | null }>((resolve) => {
      resolvePicker = (path) => {
        if (path && params?.projectGrantScope) grants.set(params.projectGrantScope, path);
        resolve({ success: true, path });
      };
      resolveFirst ??= resolvePicker;
    }));
  const snapshot = {
    aliases: [], icons: {}, directories: {}, settingsSupported: true, settingsVersion: 7,
    platform: 'darwin', ownerStamp: OWNER,
  };
  const updateInfo = vi.fn(async (input: Record<string, unknown>) => {
    const path = String(input.projectKey).slice('local:'.length);
    const scope = String(input.projectGrantScope);
    if (!input.create || grants.get(scope) !== path) throw new Error('WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED');
    grants.delete(scope);
    recent.unshift({ path, lastUsedAt: '2026-12-15T00:00:00.000Z', exists: true });
    return { ...snapshot, createdProjectKey: `local:${path}` };
  });
  Object.assign(window, {
    electronAPI: {
      platform: 'darwin',
      logToMain: vi.fn(),
      deviceLink: { invoke: vi.fn() },
      dialog: { showOpenDirectory },
      localDb: {
        recentWorkdirs: { list: vi.fn(async () => recent.map((entry) => ({ ...entry }))) },
        projectAliases: {
          snapshot: vi.fn().mockResolvedValue(snapshot),
          onChanged: vi.fn(() => () => {}),
          iconImage: vi.fn().mockResolvedValue(null),
          autoIcon: vi.fn().mockResolvedValue(null),
          updateInfo,
          delete: vi.fn(),
        },
      },
      sidebarSettings: {
        loadSnapshot: vi.fn(() => ({
          ...OWNER, pinnedOrderIsAuthoritative: false, pinnedOrder: [],
          hiddenProjectKeys: [], hiddenMainViewGhostIds: [],
        })),
      },
    },
  });
  return { recent, updateInfo, showOpenDirectory, resolveFirst: (path: string | null) => resolveFirst!(path), resolve: (path: string | null) => resolvePicker(path) };
}

async function chooseFromTitleBarMenuAndCloseIt(host: ReturnType<typeof installHost>) {
  await act(async () => {
    await recentWorkdirsStore.forceRefresh();
  });
  render(<Sidebar isCollapsed />, { wrapper: MemoryRouter });
  expect(screen.queryByTestId('feature-owner')).toBeNull();
  act(() => setHeaderProjectMenu({ project, anchor: document.createElement('button') }));
  fireEvent.click(await screen.findByRole('menuitem', { name: ITEM }));
  await waitFor(() => expect(host.showOpenDirectory).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(screen.queryByTestId('feature-owner')).toBeNull());
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  Element.prototype.scrollIntoView ??= () => {};
  localStorage.setItem('featureIntro.project.seen', '1');
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
});

afterEach(() => {
  cleanup();
  setHeaderProjectMenu(null);
  setProjectSettings(null);
  setProjectFolderRegistration(null);
  vi.unstubAllGlobals();
  recentWorkdirsStore.reset();
  ownerTesting.reset();
  localStorage.clear();
});

it('opens the create form in a collapsed secondary window after the title-bar menu has unmounted, and releases it after creating', async () => {
  const host = installHost();
  await chooseFromTitleBarMenuAndCloseIt(host);

  await act(async () => host.resolve(FOLDER));

  expect(await screen.findByText('projectSettings.createTitle')).toBeTruthy();
  expect(screen.getByTestId('feature-owner')).toBeTruthy();
  await waitFor(() =>
    expect((screen.getByLabelText('projectSettings.name') as HTMLInputElement).value).toBe('Imported'),
  );
  expect(host.updateInfo).not.toHaveBeenCalled();

  const create = screen.getByRole('button', { name: 'projectSettings.createAction' });
  await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
  await act(async () => {
    fireEvent.click(create);
  });

  await waitFor(() => expect(screen.queryByTestId('feature-owner')).toBeNull());
  expect(getProjectFolderRegistration()).toBeNull();
  expect(host.updateInfo).toHaveBeenCalledTimes(1);
  expect(host.recent.map((entry) => entry.path)).toEqual([FOLDER]);
});

it('keeps the late form mounted until it is cancelled, then releases the hidden sidebar content', async () => {
  const host = installHost();
  await chooseFromTitleBarMenuAndCloseIt(host);

  await act(async () => host.resolve(FOLDER));
  expect(await screen.findByText('projectSettings.createTitle')).toBeTruthy();
  await waitFor(() =>
    expect((screen.getByLabelText('projectSettings.name') as HTMLInputElement).value).toBe('Imported'),
  );

  fireEvent.click(screen.getAllByRole('button', { name: 'projectSettings.cancel' }).at(-1)!);
  fireEvent.click(await screen.findByRole('button', { name: 'projectSettings.discard' }));

  await waitFor(() => expect(screen.queryByTestId('feature-owner')).toBeNull());
  expect(getProjectFolderRegistration()).toBeNull();
  expect(host.updateInfo).not.toHaveBeenCalled();
});

it('mounts nothing when the picker returns after an account switch or is cancelled', async () => {
  const host = installHost();
  await chooseFromTitleBarMenuAndCloseIt(host);

  act(() => setDataOwnerGeneration('owner-2', 1));
  await act(async () => host.resolve(FOLDER));
  expect(screen.queryByTestId('feature-owner')).toBeNull();
  expect(screen.queryByText('projectSettings.createTitle')).toBeNull();
  expect(getProjectFolderRegistration()).toBeNull();

  cleanup();
  setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration);
  const again = installHost();
  await chooseFromTitleBarMenuAndCloseIt(again);
  await act(async () => again.resolve(null));
  expect(screen.queryByTestId('feature-owner')).toBeNull();
  expect(again.updateInfo).not.toHaveBeenCalled();
});

it('releases a pending form whose account changed after it was mounted', async () => {
  const host = installHost();
  await chooseFromTitleBarMenuAndCloseIt(host);
  await act(async () => host.resolve(FOLDER));
  expect(await screen.findByText('projectSettings.createTitle')).toBeTruthy();

  act(() => setDataOwnerGeneration('owner-2', 1));

  await waitFor(() => expect(screen.queryByTestId('feature-owner')).toBeNull());
  expect(getProjectFolderRegistration()).toBeNull();
  act(() => setDataOwnerGeneration(OWNER.dataOwnerId, OWNER.ownerGeneration));
  expect(screen.queryByTestId('feature-owner')).toBeNull();
  expect(host.updateInfo).not.toHaveBeenCalled();
});

it('does not reopen the picker result when a new sidebar replaces the one that started it', async () => {
  const host = installHost();
  await chooseFromTitleBarMenuAndCloseIt(host);
  cleanup();
  render(<Sidebar isCollapsed />, { wrapper: MemoryRouter });
  await act(async () => host.resolve(FOLDER));
  expect(getProjectFolderRegistration()).toBeNull();
  expect(screen.queryByTestId('feature-owner')).toBeNull();
  expect(host.updateInfo).not.toHaveBeenCalled();
});

it('keeps the later selection when a previous picker returns after the new form is open', async () => {
  const host = installHost();
  await chooseFromTitleBarMenuAndCloseIt(host);
  act(() => setHeaderProjectMenu({ project, anchor: document.createElement('button') }));
  fireEvent.click(await screen.findByRole('menuitem', { name: ITEM }));
  await waitFor(() => expect(host.showOpenDirectory).toHaveBeenCalledTimes(2));
  await act(async () => host.resolve('/workspace/current'));
  await screen.findByText('projectSettings.createTitle');
  const form = getProjectFolderRegistration();
  expect(form?.directory).toBe('/workspace/current');
  await act(async () => host.resolveFirst(FOLDER));
  expect(getProjectFolderRegistration()).toBe(form);
  expect(host.updateInfo).not.toHaveBeenCalled();
});

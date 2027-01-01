// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { i18n } from '@/i18n';
import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

const invoke = vi.fn();

beforeEach(() => {
  invoke.mockReset();
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      invoke, subscribe: vi.fn(async () => undefined), unsubscribe: vi.fn(async () => undefined),
      onRemotePush: () => () => {}, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
    },
    fileBrowser: { onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
});

afterEach(() => {
  cleanup();
  revokedDevicesStore.clearAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mountSidebar(workdir: string, projects?: Pick<ComponentProps<typeof WorkdirBrowseSidebar>, 'projectKey' | 'switchProjects'>) {
  render(
    <ConfirmDialogProvider>
      <MemoryRouter>
        <WorkdirBrowseSidebar sessionId="s" workdir={workdir} deviceId="peer" displayName="Peer"
          projectKey={projects?.projectKey ?? null} switchProjects={projects?.switchProjects ?? []} />
      </MemoryRouter>
    </ConfirmDialogProvider>,
  );
}

const emptyText = () => i18n.t('ccAgent.workdirBrowse.treeEmpty');
const failedText = () => i18n.t('rightSidebar.fileBrowser.loadFailed');

it('shows a revoked project folder as failed and lists it once access returns', async () => {
  revokedDevicesStore.markRevoked('peer');
  mountSidebar('/sidebar-revoked');
  expect(await screen.findByText(failedText())).toBeTruthy();
  expect(screen.queryByText(emptyText())).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  invoke.mockResolvedValue([{ name: 'a.txt', relPath: 'a.txt', type: 'file', size: 1, mtimeMs: 1 }]);
  act(() => revokedDevicesStore.clearRevoked('peer'));
  expect(await screen.findByText('a.txt')).toBeTruthy();
  expect(screen.queryByText(failedText())).toBeNull();
});

it('offers a retry after a failed read and still calls a readable empty folder empty', async () => {
  invoke.mockRejectedValue(new Error('offline'));
  mountSidebar('/sidebar-offline');
  const error = await screen.findByText(failedText());
  expect(screen.queryByText(emptyText())).toBeNull();
  invoke.mockResolvedValue([]);
  fireEvent.click(error.parentElement!.querySelector('button')!);
  expect(await screen.findByText(emptyText())).toBeTruthy();
  expect(screen.queryByText(failedText())).toBeNull();
});

it('announces which project is open in the project switcher', async () => {
  invoke.mockResolvedValue([]);
  mountSidebar('/project-b', {
    projectKey: '/project-b',
    switchProjects: ['a', 'b', 'c'].map((name) => ({
      projectKey: `/project-${name}`, displayName: `Project ${name}`, sessionId: `session-${name}`, activeSessionCount: 1,
    })),
  });
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.switchProject') }), { key: 'Enter' });
  const options = await screen.findAllByRole('menuitemradio');
  expect(options.map((option) => [option.firstElementChild?.textContent, option.getAttribute('aria-checked')])).toEqual([
    ['Project a', 'false'], ['Project b', 'true'], ['Project c', 'false'],
  ]);
});

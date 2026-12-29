// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ProjectCopyReport } from '@cindy/device-link';
import ProjectCompanionTransfer from '../ProjectCompanionTransfer';

const cloud = vi.hoisted(() => ({
  enabled: true, selfDeviceId: 'new', demotedBotIds: [],
  actors: [
    { externalId: 'qa', id: 'a1', name: 'Ada', homeDeviceId: 'old' },
    { externalId: 'idle', id: 'a2', name: 'Ben', homeDeviceId: 'old', homeDevice: { online: false } },
    { externalId: 'other', id: 'a3', name: 'Cam', homeDeviceId: 'third' },
  ],
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, options?: { names?: string }) =>
    options?.names ? key + ' ' + options.names : key }),
}));
vi.mock('../../bots/companionCloudStore', () => ({
  useCompanionCloud: () => cloud,
  refreshCompanionCloudSettled: async () => {},
}));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar: () => {} }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function fixture(accepted = true) {
  const plan = {
    botId: 'qa', projects: ['/project'], workspace: true, unavailable: 0,
    connectionCount: 1, mcp: ['Calendar'], models: ['Neon'],
  };
  const taskMigration = vi.fn(async () => ({ deviceId: 'old', projectCompanion: plan }));
  const switchCompanionHome = vi.fn(async () => ({ ok: false, code: 'BUSY' }));
  vi.stubGlobal('electronAPI', {
    deviceLink: { taskMigration },
    maker: {
      getCompanionMigrationState: async () => cloud,
      getCompanionCloudState: async () => cloud,
      switchCompanionHome,
      getCompanionHomeChoices: async () => ({
        homeDeviceId: 'old', mode: 'remote',
        targets: [{ deviceId: 'new', isSelf: true, online: true }],
      }),
    },
  });
  const onBusy = vi.fn();
  const onSelect = vi.fn(() => accepted);
  const props = { source: 'old', target: 'new', onBusy, onSelect, busy: false };
  const report: ProjectCopyReport = {
    source: '/project', destination: '/new/project', complete: true, verification: 'verified',
    conflicts: [], skipped: [], missing: 1, added: 1, identical: 0, localOnly: 0, sessions: 1,
    restored: 1, unchanged: 0, workers: 0, memory: 1, worktrees: 0, repositoryConflict: false,
  };
  const view = render(<ProjectCompanionTransfer {...props} reports={[]} />);
  const show = (reports: ProjectCopyReport[]) =>
    view.rerender(<ProjectCompanionTransfer {...props} reports={reports} />);
  return { onSelect, onBusy, report, show, switchCompanionHome, taskMigration };
}

it('requires restored projects and explicit confirmation before moving a selected companion', async () => {
  const f = fixture();
  expect(screen.queryByText('Cam')).toBeNull();
  expect((screen.getByRole('checkbox', { name: 'Ben' }) as HTMLInputElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Ada' }));
  await screen.findByText('/project');
  expect(f.taskMigration).toHaveBeenCalledWith('old', { action: 'caps', projectCompanion: 'qa' });
  expect(f.onSelect).toHaveBeenCalledWith(['/project']);
  expect(screen.getByText(/Calendar/)).toBeTruthy();
  expect(screen.getByText(/Neon/)).toBeTruthy();
  const label = { name: 'setupMigration.projects.buddy.switch' };
  const button = () => screen.getByRole('button', label) as HTMLButtonElement;
  expect(button().disabled).toBe(true);
  f.show([{ ...f.report, token: 'only-preview' }]);
  expect(button().disabled).toBe(true);
  f.show([{ ...f.report, verification: 'incomplete' }]);
  expect(button().disabled).toBe(true);
  f.show([f.report]);
  fireEvent.click(button());
  const dialog = await screen.findByRole('alertdialog');
  expect(f.switchCompanionHome).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole('button', label));
  await screen.findByText('setupMigration.projects.buddy.busy');
  expect(f.switchCompanionHome).toHaveBeenCalledExactlyOnceWith('qa', 'new');
  expect(f.onBusy).toHaveBeenLastCalledWith(false);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Ada' }));
  await waitFor(() => expect(f.onSelect).toHaveBeenLastCalledWith([]));
});

it('does not retain the selection when linked projects exceed the limit or are unavailable', async () => {
  const f = fixture(false);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Ada' }));
  await screen.findByRole('alert');
  expect(screen.queryByText('/project')).toBeNull();
  expect(f.switchCompanionHome).not.toHaveBeenCalled();
  expect((screen.getByRole('checkbox', { name: 'Ada' }) as HTMLInputElement).checked).toBe(false);
});

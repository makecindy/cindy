// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { ProjectNode } from '../../lib/projectGrouping';
import { EmptyProjectsDialog } from '../EmptyProjectsDialog';

const project = (workingDir: string): ProjectNode => ({
  workingDir, displayName: workingDir.slice(1), projectKey: 'local:' + workingDir,
  scope: 'local', remoteHostId: null, deviceLinkDeviceId: null, deviceLinkDeviceName: null,
  deviceLinkConnectionStatus: null, sessions: [], segments: 1, latestActivityAt: '',
});
const projects = [
  project('/one'), project('/two'), project('/history'), project('/filtered'),
  { ...project('/remote'), deviceLinkDeviceId: 'other' },
  { ...project('/unknown'), projectKey: 'local:/different' },
];
const active = new Set<string>();
const finish = vi.fn(async (_project: ProjectNode) => undefined);
const onClose = vi.fn();

beforeEach(async () => {
  await i18n.changeLanguage('en');
  setDataOwnerGeneration('a');
  active.clear();
  active.add('/filtered');
  vi.clearAllMocks();
  vi.stubGlobal('electronAPI', { localDb: { sessions: {
    projectArchive: async ({ directory, action, operation }: Record<string, string>) => {
      if (operation !== 'preview') throw new Error('Unexpected write');
      return (action === 'unarchive' ? directory === '/history' : active.has(directory))
        ? [{ id: 'task', blocked: 'pinned', hasWorktree: false }] : [];
    },
  } } });
  render(<EmptyProjectsDialog projects={projects} finish={finish} onClose={onClose} />);
  await screen.findByText('/history');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const select = (index: number) => fireEvent.click(screen.getAllByRole('checkbox')[index]);

it('distinguishes archived tasks and confirms only selected local projects', async () => {
  expect(screen.getAllByRole('checkbox')).toHaveLength(3);
  expect(screen.getByText('Archived sessions only')).toBeTruthy();
  select(0);
  select(2);
  click('Review selection');
  expect(screen.queryByText('/two')).toBeNull();
  expect(finish).not.toHaveBeenCalled();
  click('Remove project');
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(finish.mock.calls.map(([p]) => p.workingDir)).toEqual(['/one', '/history']);
});

it('cancels without writing', () => {
  select(0);
  click('Review selection');
  click('Cancel');
  expect(onClose).toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

it('dismisses the selection on account change', () => {
  select(0);
  click('Review selection');
  act(() => setDataOwnerGeneration('b'));
  expect(onClose).toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

it('reports newly active and failed projects and continues with the rest', async () => {
  select(0);
  select(1);
  select(2);
  click('Review selection');
  active.add('/one');
  finish.mockRejectedValueOnce(new Error('write failed'));
  click('Remove project');
  await screen.findByRole('alert');
  expect(screen.getByText('/one')).toBeTruthy();
  expect(screen.getByText('/two')).toBeTruthy();
  expect(screen.queryByText('/history')).toBeNull();
  expect(finish.mock.calls.map(([p]) => p.workingDir)).toEqual(['/two', '/history']);
});

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectNode, type ProjectNodeProps } from '../features/cc-agent/sidebar/sections/ProjectNode';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => children }));
vi.mock('../features/cc-agent/sidebar/SessionEntryList', () => ({ SessionEntryList: () => null }));

afterEach(cleanup);

const name = 'Demo project';
const renameLabel = 'ccAgent.sidebar.projectAlias.inputLabel';
const project: ProjectNodeProps['project'] = {
  projectKey: 'local:/demo',
  displayName: name,
  workingDir: '/demo',
  scope: 'local',
  sessions: [],
  remoteHostId: null,
  deviceLinkDeviceId: null,
  deviceLinkDeviceName: null,
  deviceLinkConnectionStatus: null,
  segments: 1,
  latestActivityAt: '2026-09-10T00:00:00Z',
};

function mount(write = vi.fn<ProjectNodeProps['onRenameProject']>().mockResolvedValue(undefined)) {
  const noop = () => {};
  const props: Omit<ProjectNodeProps, 'project' | 'onRenameProject'> = {
    statusFilter: 'active',
    isCollapsed: true,
    parentSectionCollapsed: false,
    runningSessionIds: new Set(),
    attachedSessionIds: new Set(),
    notifications: new Set(),
    scheduleSessionIndex: new Map(),
    disableSessionCollapse: false,
    onToggle: noop,
    onSettings: noop,
    onSessionClick: noop,
    onAction: noop,
    onRename: noop,
    onTogglePin: noop,
    onScheduleAction: noop,
    onCreateInProject: noop,
    onOpenConversationSearch: noop,
    onOpenInExplorer: noop,
    onBrowseFiles: noop,
    onArchiveAll: noop,
  };
  function ProjectFixture() {
    const [current, setCurrent] = useState(project);
    return (
      <ProjectNode
        {...props}
        project={current}
        onRenameProject={async (renamed, alias) => {
          await write(renamed, alias);
          setCurrent({ ...renamed, displayName: alias || name });
        }}
      />
    );
  }
  render(<ProjectFixture />);
  return { write };
}

function startRename(): HTMLInputElement {
  fireEvent.doubleClick(screen.getByRole('button', { name }));
  return screen.getByRole<HTMLInputElement>('textbox', { name: renameLabel });
}

it.each(['Enter', 'blur'] as const)('keeps the alias for retry after a failed save started by %s', async (trigger) => {
  const firstWrite = Promise.withResolvers<void>();
  const write = vi.fn<ProjectNodeProps['onRenameProject']>()
    .mockReturnValueOnce(firstWrite.promise)
    .mockResolvedValueOnce(undefined);
  mount(write);
  const input = startRename();
  fireEvent.change(input, { target: { value: 'Alias to keep' } });
  if (trigger === 'Enter') fireEvent.keyDown(input, { key: 'Enter' });
  else fireEvent.blur(input);
  expect(write).toHaveBeenCalledExactlyOnceWith(project, 'Alias to keep');

  await act(async () => { firstWrite.reject(new Error('Synthetic rename rejected')); });

  const retry = screen.getByRole<HTMLInputElement>('textbox', { name: renameLabel });
  expect(retry.value).toBe('Alias to keep');
  expect(retry.readOnly).toBe(false);
  await act(async () => { fireEvent.keyDown(retry, { key: 'Enter' }); });
  expect(write).toHaveBeenCalledTimes(2);
  expect(write).toHaveBeenLastCalledWith(project, 'Alias to keep');
  expect(screen.queryByRole('textbox', { name: renameLabel })).toBeNull();
  expect(screen.getByRole('button', { name: 'Alias to keep' })).toBeTruthy();
});

it('keeps a typed alias when double-clicking inside the input to select text', () => {
  const { write } = mount();
  const input = startRename();
  fireEvent.change(input, { target: { value: 'Alias to keep' } });
  fireEvent.doubleClick(input);
  expect(input.value).toBe('Alias to keep');
  expect(write).not.toHaveBeenCalled();
});

it('persists an ordinary edit only once if Enter and blur arrive together', async () => {
  const pending = Promise.withResolvers<void>();
  const write = vi.fn<ProjectNodeProps['onRenameProject']>().mockReturnValue(pending.promise);
  mount(write);
  const input = startRename();
  fireEvent.change(input, { target: { value: 'New display alias' } });
  await act(async () => {
    fireEvent.keyDown(input, { key: 'Enter' });
    fireEvent.blur(input);
  });
  expect(write).toHaveBeenCalledExactlyOnceWith(project, 'New display alias');
  await act(async () => { pending.resolve(); });
  expect(screen.queryByRole('textbox', { name: renameLabel })).toBeNull();
  expect(screen.getByRole('button', { name: 'New display alias' })).toBeTruthy();
});

it.each(['unchanged', 'Escape'] as const)('closes the editor without persisting (%s)', (action) => {
  const { write } = mount();
  const input = startRename();
  if (action === 'Escape') fireEvent.change(input, { target: { value: 'Discarded' } });
  fireEvent.keyDown(input, { key: action === 'Escape' ? 'Escape' : 'Enter' });
  expect(screen.queryByRole('textbox', { name: renameLabel })).toBeNull();
  expect(screen.getByRole('button', { name })).toBeTruthy();
  expect(write).not.toHaveBeenCalled();
});

it('keeps alias draft on composing Escape, then closes after composition ends', () => {
  const { write } = mount();
  const input = startRename();
  fireEvent.change(input, { target: { value: '新别名' } }); fireEvent.compositionStart(input);
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true }); fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
  expect.soft(screen.queryByRole('textbox', { name: renameLabel })).toBe(input); expect.soft(input.value).toBe('新别名'); expect(write).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: 'Escape' });
  expect(screen.queryByRole('textbox', { name: renameLabel })).toBeNull(); expect(write).not.toHaveBeenCalled();
});

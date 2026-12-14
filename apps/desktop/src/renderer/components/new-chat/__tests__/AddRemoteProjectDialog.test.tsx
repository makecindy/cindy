// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowseListResult } from '../remoteBrowseAdapters';

const mocks = vi.hoisted(() => ({
  devices: [] as Array<{ deviceId: string; name: string }>,
  sessions: [] as Array<{ remoteHostId: string; workspaceKind: 'project'; workingDir: string }>,
  t: (key: string) => key,
  listDir: vi.fn(async (): Promise<BrowseListResult> => ({ resolvedPath: '~', parent: null, entries: [] })),
  statPath: vi.fn(),
  mkdirP: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@/hooks/useControllableDevices', () => ({ useControllableDevices: () => mocks.devices }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: mocks.sessions }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('../remoteBrowseAdapters', () => ({
  sshBrowseAdapter: () => mocks,
  deviceLinkBrowseAdapter: () => mocks,
}));
import { AddRemoteProjectDialog } from '../AddRemoteProjectDialog';

afterEach(() => {
  cleanup();
  mocks.devices = [];
  mocks.sessions = [];
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('existing remote project search', () => {
  const rows = [
    { name: 'Demo', path: 'C:\\old\\Demo' },
    { name: 'Demo', path: 'D:\\work\\Demo' },
    { name: '财务报表', path: 'D:\\reports' },
    { name: 'Tools', path: 'D:\\dev\\tools' },
    { name: 'Test', path: 'D:\\dev\\test' },
  ];
  const hidden = { name: 'Hidden', path: '/owners/1/bots/a/workspace' };
  const search = 'newChat.folderPicker.searchProjects';
  const add = () => screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }) as HTMLButtonElement;

  function setup() {
    mocks.devices = [{ deviceId: 'B', name: 'Worker PC' }];
    const invoke = vi.fn(async () => []);
    vi.stubGlobal('electronAPI', {
      remoteSsh: { list: async () => ({ hosts: [{ status: 'ready', config: { id: 'build', user: 'dev', hostname: 'example.test' } }] }) },
      deviceLink: { invoke },
    });
    const props = {
      open: true, initialDeviceId: 'B', onProjectAdded: vi.fn(), onOpenChange: vi.fn(),
      existingDeviceProjects: { deviceId: 'B', rows: [...rows, hidden], loading: false },
    };
    return { ...render(<AddRemoteProjectDialog {...props} />), props, invoke };
  }

  it('filters by display name or path without fetching and cannot submit a hidden selection', async () => {
    const { props, invoke } = setup();
    const input = await screen.findByRole('textbox', { name: search });
    fireEvent.click(screen.getByTitle(rows[0].path));
    expect(add().disabled).toBe(false);
    fireEvent.change(input, { target: { value: '  D:\\WORK  ' } });
    expect(screen.queryByTitle(rows[0].path)).toBeNull();
    expect(screen.getByTitle(rows[1].path)).toBeTruthy();
    expect(add().disabled).toBe(true);
    fireEvent.click(add());
    fireEvent.change(input, { target: { value: '报表' } });
    expect(screen.getByTitle(rows[2].path)).toBeTruthy();
    expect(screen.queryByTitle(rows[1].path)).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
    expect(mocks.listDir).not.toHaveBeenCalled();
    expect(mocks.statPath).not.toHaveBeenCalled();
    let finish!: () => void;
    mocks.statPath.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ kind: 'dir', resolvedPath: rows[2].path });
    }));
    fireEvent.click(screen.getByTitle(rows[2].path));
    fireEvent.click(add());
    expect(input.hasAttribute('disabled')).toBe(true);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(props.onOpenChange).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(props.onProjectAdded).toHaveBeenCalledWith({
      kind: 'device-link', deviceId: 'B', deviceName: 'Worker PC', path: rows[2].path,
    }));
    expect(mocks.statPath).toHaveBeenCalledExactlyOnceWith(rows[2].path);
  });

  it('keeps empty matches distinct from an empty device and clears Escape before dismissing', async () => {
    const { props } = setup();
    const input = await screen.findByRole('textbox', { name: search }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'Hidden' } });
    expect(screen.getByText('newChat.folderPicker.noMatchingProjects')).toBeTruthy();
    expect(screen.queryByText('newChat.addRemoteProject.existingEmpty')).toBeNull();
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(input.value).toBe('Hidden');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(screen.getAllByText('Demo')).toHaveLength(2);
    expect(props.onOpenChange).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
  });

  it('clears the search on browse and on reopening the same device', async () => {
    const { props, rerender } = setup();
    const input = await screen.findByRole('textbox', { name: search });
    fireEvent.change(input, { target: { value: 'Tools' } });
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(document.activeElement).toBe(input);
    expect(screen.getAllByText('Demo')).toHaveLength(2);
    fireEvent.change(input, { target: { value: 'Tools' } });
    fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' }));
    expect(screen.queryByRole('textbox', { name: search })).toBeNull();
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledExactlyOnceWith('~'));
    fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabExisting' }));
    const restored = screen.getByRole('textbox', { name: search }) as HTMLInputElement;
    expect(restored.value).toBe('');
    fireEvent.change(restored, { target: { value: 'Test' } });
    rerender(<AddRemoteProjectDialog {...props} open={false} />);
    rerender(<AddRemoteProjectDialog {...props} />);
    expect((await screen.findByRole('textbox', { name: search }) as HTMLInputElement).value).toBe('');
    expect(add().disabled).toBe(true);
    expect(mocks.statPath).not.toHaveBeenCalled();
  });

  it('resets the filter on a host change and keeps short lists compact after excluding teammate folders', async () => {
    mocks.sessions = rows.map(({ name }, index) => ({
      remoteHostId: 'build', workspaceKind: 'project', workingDir: '/srv/' + index + '/' + name,
    }));
    const { props, rerender } = setup();
    const input = await screen.findByRole('textbox', { name: search });
    fireEvent.change(input, { target: { value: 'reports' } });
    await screen.findByRole('option', { name: /dev@example.test/ });
    const host = screen.getByRole('combobox');
    fireEvent.change(host, { target: { value: 'ssh:build' } });
    expect((screen.getByRole('textbox', { name: search }) as HTMLInputElement).value).toBe('');
    expect(screen.getByTitle('/srv/0/Demo')).toBeTruthy();
    fireEvent.change(host, { target: { value: 'device:B' } });
    fireEvent.click(screen.getByTitle(rows[0].path));
    expect(add().disabled).toBe(false);
    rerender(<AddRemoteProjectDialog {...props} existingDeviceProjects={{
      ...props.existingDeviceProjects, rows: [...rows.slice(1), hidden],
    }} />);
    expect(screen.queryByRole('textbox', { name: search })).toBeNull();
    expect(add().disabled).toBe(true);
  });
});

describe('remote project mode selection', () => {
  it('browses lazily, clears the old path on return, and locks both modes while adding', async () => {
    vi.stubGlobal('electronAPI', {
      remoteSsh: {
        list: async () => ({
          hosts: [
            { status: 'ready', config: { id: 'audit', user: 'test', hostname: 'example.test' } },
          ],
        }),
      },
    });
    const onProjectAdded = vi.fn();
    render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
    const existing = await screen.findByRole('radio', {
      name: 'newChat.addRemoteProject.tabExisting',
    });
    const browse = screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' });
    await waitFor(() =>
      expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('ssh:audit'),
    );
    await act(async () => {});
    expect(mocks.listDir).not.toHaveBeenCalled();
    fireEvent.click(browse);
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledWith('~'));
    fireEvent.change(screen.getByPlaceholderText('~/projects/my-repo'), {
      target: { value: '/old-path' },
    });
    fireEvent.keyDown(browse, { key: 'Home' });
    expect(existing.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByPlaceholderText('~/projects/my-repo')).toBeNull();
    fireEvent.keyDown(existing, { key: 'End' });
    expect((screen.getByPlaceholderText('~/projects/my-repo') as HTMLInputElement).value).toBe('~');
    let finish!: (value: { kind: string; resolvedPath: string }) => void;
    mocks.statPath.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
    expect(existing.hasAttribute('disabled')).toBe(true);
    expect(browse.hasAttribute('disabled')).toBe(true);
    fireEvent.click(existing);
    expect(browse.getAttribute('aria-checked')).toBe('true');
    await act(async () => finish({ kind: 'directory', resolvedPath: '/home/test' }));
    expect(onProjectAdded).toHaveBeenCalledWith({
      kind: 'ssh',
      hostId: 'audit',
      path: '/home/test',
    });
  });
});

it('locks the move folder picker to the task host and never falls back to another computer', async () => {
  mocks.devices = [{ deviceId: 'A', name: 'Source Mac' }, { deviceId: 'B', name: 'Other Mac' }];
  vi.stubGlobal('electronAPI', {
    remoteSsh: { list: async () => ({ hosts: [] }) },
    deviceLink: { invoke: async () => [] },
  });
  const props = { open: true, onOpenChange: vi.fn(), onProjectAdded: vi.fn(), initialDeviceId: 'A', fixedDeviceId: 'A', title: 'Move task', confirmText: 'Move' };
  const view = render(<AddRemoteProjectDialog {...props} />);
  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('device:A'));
  expect(screen.queryByRole('option', { name: 'Other Mac' })).toBeNull();
  expect(screen.getByRole('heading', { name: 'Move task' })).toBeTruthy();
  mocks.devices = [{ deviceId: 'B', name: 'Other Mac' }];
  view.rerender(<AddRemoteProjectDialog {...props} />);
  await waitFor(() => expect((screen.getByRole('button', { name: 'Move' }) as HTMLButtonElement).disabled).toBe(true));
  expect(screen.queryByRole('option', { name: 'Other Mac' })).toBeNull();
  expect(props.onProjectAdded).not.toHaveBeenCalled();
});

it('selects a folder on the pinned Worker device by drive and directory navigation', async () => {
  mocks.devices = [{ deviceId: 'B', name: 'Worker PC' }];
  vi.stubGlobal('electronAPI', { remoteSsh: { list: async () => ({ hosts: [] }) }, deviceLink: { invoke: async () => [] } });
  const onProjectAdded = vi.fn();
  mocks.listDir.mockResolvedValueOnce({ resolvedPath: 'C:\\Users\\test', parent: 'C:\\Users', entries: [],
    drives: [{ name: 'C:', path: 'C:\\', current: true }, { name: 'D:', path: 'D:\\', current: false }] });
  mocks.listDir.mockResolvedValueOnce({ resolvedPath: 'D:\\', parent: null,
    entries: [{ name: 'projects', childPath: 'D:\\projects', kind: 'dir' }] });
  mocks.statPath.mockResolvedValueOnce({ kind: 'dir', resolvedPath: 'D:\\projects' });
  render(<AddRemoteProjectDialog open initialDeviceId="B" fixedDeviceId="B" onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('device:B'));
  fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' }));
  fireEvent.click(await screen.findByRole('button', { name: 'D:' }));
  fireEvent.click(await screen.findByRole('button', { name: 'projects' }));
  fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
  await waitFor(() => expect(onProjectAdded).toHaveBeenCalledWith({ kind: 'device-link', deviceId: 'B', deviceName: 'Worker PC', path: 'D:\\projects' }));
  expect(mocks.listDir).toHaveBeenCalledWith('D:\\');
  expect(mocks.mkdirP).not.toHaveBeenCalled();
});

it('does not select or close a new presentation after a dismissed stat request finishes', async () => {
  mocks.devices = [{ deviceId: 'B', name: 'Worker PC' }];
  vi.stubGlobal('electronAPI', { remoteSsh: { list: async () => ({ hosts: [] }) }, deviceLink: { invoke: async () => [] } });
  let finish!: (value: { kind: string; resolvedPath: string }) => void;
  mocks.statPath.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const props = { initialDeviceId: 'B', fixedDeviceId: 'B', onOpenChange: vi.fn(), onProjectAdded: vi.fn() };
  const view = render(<AddRemoteProjectDialog open {...props} />);
  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('device:B'));
  fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' }));
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
  view.rerender(<AddRemoteProjectDialog open={false} {...props} />);
  view.rerender(<AddRemoteProjectDialog open {...props} />);
  await act(async () => finish({ kind: 'dir', resolvedPath: 'D:\\old' }));
  expect(props.onProjectAdded).not.toHaveBeenCalled();
  expect(props.onOpenChange).not.toHaveBeenCalled();
});

it('starts on Browse for a fixed Worker device, reuses the supplied list, and creates a folder only after confirmation', async () => {
  mocks.devices = [{ deviceId: 'B', name: 'Worker PC' }];
  const invoke = vi.fn(async () => []);
  vi.stubGlobal('electronAPI', { remoteSsh: { list: async () => ({ hosts: [] }) }, deviceLink: { invoke } });
  const onProjectAdded = vi.fn();
  const missing = { kind: 'missing', resolvedPath: '/new-folder' };
  mocks.statPath.mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
  mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  mocks.mkdirP.mockResolvedValueOnce({ resolvedPath: '/new-folder' });
  render(<AddRemoteProjectDialog open initialDeviceId="B" fixedDeviceId="B" initialMode="browse"
    existingDeviceProjects={{ deviceId: 'B', rows: [{ path: '/existing', name: 'Existing project', exists: true }], loading: false }}
    onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
  const browse = await screen.findByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' });
  expect(browse.getAttribute('aria-checked')).toBe('true');
  await waitFor(() => expect(mocks.listDir).toHaveBeenCalledWith('~'));
  const existing = screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabExisting' });
  fireEvent.click(existing);
  expect(await screen.findByText('Existing project')).toBeTruthy();
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(browse);
  fireEvent.change(await screen.findByPlaceholderText('~/projects/my-repo'), { target: { value: '/new-folder' } });
  const add = screen.getByRole('button', { name: 'newChat.addRemoteProject.add' });
  await act(async () => { fireEvent.click(add); });
  expect(mocks.confirm).toHaveBeenCalledOnce();
  expect(mocks.mkdirP).not.toHaveBeenCalled();
  expect(onProjectAdded).not.toHaveBeenCalled();

  fireEvent.click(add);
  await waitFor(() => expect(onProjectAdded).toHaveBeenCalledWith({
    kind: 'device-link', deviceId: 'B', deviceName: 'Worker PC', path: '/new-folder',
  }));
  expect(mocks.confirm).toHaveBeenCalledTimes(2);
  expect(mocks.mkdirP).toHaveBeenCalledExactlyOnceWith('/new-folder');
  expect(mocks.confirm.mock.invocationCallOrder[1]).toBeLessThan(mocks.mkdirP.mock.invocationCallOrder[0]!);
  expect(invoke).not.toHaveBeenCalled();
});

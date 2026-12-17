// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrowseListResult } from '../remoteBrowseAdapters';

const mocks = vi.hoisted(() => ({
  devices: [] as Array<{ deviceId: string; name: string }>,
  sessions: [] as Array<{ remoteHostId: string; workspaceKind: string; workingDir: string }>,
  t: (key: string) => key,
  listDir: vi.fn(async (): Promise<BrowseListResult> => ({ resolvedPath: '~', parent: null, entries: [] })),
  statPath: vi.fn(),
  mkdirP: vi.fn(),
  confirm: vi.fn(),
  error: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@/hooks/useControllableDevices', () => ({ useControllableDevices: () => mocks.devices }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: mocks.sessions }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('../remoteBrowseAdapters', async importOriginal => {
  const actual = await importOriginal<typeof import('../remoteBrowseAdapters')>();
  return {
    sshBrowseAdapter: (id: string) => window.electronAPI.hostClientMode ? actual.sshBrowseAdapter(id) : mocks,
    deviceLinkBrowseAdapter: () => mocks,
  };
});
import { AddRemoteProjectDialog } from '../AddRemoteProjectDialog';

afterEach(() => {
  cleanup();
  mocks.devices = [];
  mocks.sessions = [];
  vi.unstubAllGlobals();
  vi.clearAllMocks();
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

describe('attached SSH project browser', () => {
  const root = '/saved';
  const child = root + '/new';

  async function browse() {
    mocks.sessions = [{ remoteHostId: 'audit', workspaceKind: 'project', workingDir: root }];
    const onProjectAdded = vi.fn();
    const statRemotePath = vi.fn().mockResolvedValueOnce({ kind: 'dir', resolvedPath: root });
    const listRemoteDir = vi.fn().mockResolvedValueOnce({
      resolvedPath: root, entries: [{ name: 'src', kind: 'dir' }, { name: 'link', kind: 'symlink' }],
    }).mockRejectedValue(new Error('SSH_EXEC_FAILED'));
    const mkdirPRemote = vi.fn().mockResolvedValue({ resolvedPath: child });
    vi.stubGlobal('electronAPI', { hostClientMode: true, remoteSsh: {
      list: async () => ({ hosts: [{ status: 'ready', config: { id: 'audit', user: 'test', hostname: 'example.test' } }] }),
      statRemotePath, listRemoteDir, mkdirPRemote,
    } });
    render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
    fireEvent.click(await screen.findByTitle(root));
    expect(statRemotePath).not.toHaveBeenCalled();
    expect(listRemoteDir).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' }));
    await screen.findByText('src');
    expect(statRemotePath.mock.calls).toEqual([['audit', root, 'select-project']]);
    expect(listRemoteDir.mock.calls).toEqual([['audit', root]]);
    expect(screen.getByTitle('newChat.addRemoteProject.parent').hasAttribute('disabled')).toBe(true);
    const input = screen.getByRole('textbox');
    for (const path of ['/saved-other', '/saved/../escape', '~']) {
      fireEvent.change(input, { target: { value: path } });
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    expect(statRemotePath).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: child } });
    return { input, listRemoteDir, statRemotePath, mkdirPRemote, onProjectAdded };
  }

  it('keeps the last listing on Enter and creates a missing path only after Add and confirmation', async () => {
    const { input, listRemoteDir, statRemotePath, mkdirPRemote, onProjectAdded } = await browse();
    const missing = { kind: 'missing', resolvedPath: child };
    statRemotePath.mockResolvedValueOnce(missing).mockResolvedValueOnce(missing)
      .mockResolvedValueOnce({ kind: 'dir', resolvedPath: child });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(mocks.error).toHaveBeenCalledWith('newChat.folderPicker.missingDir');
    expect(screen.getByDisplayValue(child)).toBe(input);
    expect(screen.getByText('src')).toBeTruthy();
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mkdirPRemote).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' })); });
    expect(mocks.confirm).toHaveBeenCalledOnce();
    expect(mkdirPRemote).toHaveBeenCalledExactlyOnceWith('audit', child);
    expect(mocks.confirm.mock.invocationCallOrder[0]).toBeLessThan(mkdirPRemote.mock.invocationCallOrder[0]!);
    expect(statRemotePath.mock.calls.slice(1)).toEqual([['audit', child], ['audit', child], ['audit', child]]);
    expect(mkdirPRemote.mock.invocationCallOrder[0]).toBeLessThan(statRemotePath.mock.invocationCallOrder[3]!);
    expect(onProjectAdded).toHaveBeenCalledExactlyOnceWith({ kind: 'ssh', hostId: 'audit', path: child });
  });

  it('rejects files on refresh, then lists a verified directory on Enter', async () => {
    const { input, listRemoteDir, statRemotePath } = await browse();
    statRemotePath.mockResolvedValueOnce({ kind: 'file', resolvedPath: child });
    await act(async () => { fireEvent.click(screen.getByTitle('newChat.addRemoteProject.refresh')); });
    expect(mocks.error).toHaveBeenCalledWith('newChat.addRemoteProject.toast.pathIsFile');
    expect(screen.getByDisplayValue(child)).toBe(input);
    expect(screen.getByText('src')).toBeTruthy();
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    statRemotePath.mockResolvedValueOnce({ kind: 'dir', resolvedPath: child });
    listRemoteDir.mockResolvedValueOnce({ resolvedPath: child, entries: [] });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(statRemotePath.mock.calls.slice(1)).toEqual([['audit', child], ['audit', child]]);
    expect(listRemoteDir.mock.calls).toEqual([['audit', root], ['audit', child]]);
    expect(screen.getByText('newChat.addRemoteProject.noSubdirs')).toBeTruthy();
  });

  it('disables link activation but still enters real directories without an extra stat', async () => {
    const { input, listRemoteDir, statRemotePath } = await browse();
    const link = screen.getByRole('button', { name: 'link' });
    expect(link.hasAttribute('disabled')).toBe(true);
    expect(link.title).toBe('newChat.addRemoteProject.symlinkUnavailable');
    fireEvent.click(link);
    fireEvent.doubleClick(screen.getByText('link'));
    fireEvent.keyDown(link, { key: 'Enter' });
    expect(screen.getByDisplayValue(child)).toBe(input);
    fireEvent.change(input, { target: { value: root + '/link/sub' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(mocks.error).toHaveBeenCalledWith('newChat.addRemoteProject.symlinkUnavailable');
    expect(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }).hasAttribute('disabled')).toBe(true);
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    listRemoteDir.mockResolvedValueOnce({ resolvedPath: root + '/src', entries: [] });
    await act(async () => { fireEvent.doubleClick(screen.getByText('src')); });
    expect(screen.getByDisplayValue(root + '/src')).toBe(input);
    expect(listRemoteDir.mock.calls).toEqual([['audit', root], ['audit', root + '/src']]);
    expect(statRemotePath).toHaveBeenCalledTimes(1);
  });

  it.each(['blur', 'edit'])('drops a late directory stat after %s', async reason => {
    const { input, listRemoteDir, statRemotePath } = await browse();
    let finish!: (value: { kind: string; resolvedPath: string }) => void;
    statRemotePath.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.keyDown(input, { key: 'Enter' });
    if (reason === 'blur') fireEvent.blur(window);
    else fireEvent.change(input, { target: { value: root } });
    await act(async () => finish({ kind: 'dir', resolvedPath: child }));
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    if (reason === 'blur') expect(screen.getByTitle(root)).toBeTruthy();
    else expect(screen.getByDisplayValue(root)).toBe(input);
  });

  it.each(['expired', 'mismatch', 'list failure'])('clears the grant after %s', async reason => {
    const { input, listRemoteDir, statRemotePath } = await browse();
    if (reason === 'expired') statRemotePath.mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
    else statRemotePath.mockResolvedValueOnce({ kind: 'dir', resolvedPath: reason === 'mismatch' ? root : child });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(listRemoteDir).toHaveBeenCalledTimes(reason === 'list failure' ? 2 : 1);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByTitle(root)).toBeTruthy();
  });

  it.each(['dir', 'missing'])('only adds the created child after a matching readback (%s)', async kind => {
    const { statRemotePath, mkdirPRemote, onProjectAdded } = await browse();
    mocks.confirm.mockResolvedValueOnce(true);
    statRemotePath.mockResolvedValueOnce({ kind: 'missing', resolvedPath: child }).mockResolvedValueOnce({ kind, resolvedPath: child });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' })); });
    expect(mkdirPRemote.mock.calls).toEqual([['audit', child]]);
    expect(statRemotePath.mock.calls.slice(1)).toEqual([['audit', child], ['audit', child]]);
    expect(onProjectAdded.mock.calls).toEqual(kind === 'dir' ? [[{ kind: 'ssh', hostId: 'audit', path: child }]] : []);
  });

  it('drops an outstanding create decision on blur and requires another selection', async () => {
    const { statRemotePath, mkdirPRemote, onProjectAdded } = await browse();
    statRemotePath.mockResolvedValueOnce({ kind: 'missing', resolvedPath: child });
    let decide!: (yes: boolean) => void;
    mocks.confirm.mockReturnValueOnce(new Promise<boolean>(resolve => { decide = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledOnce());
    fireEvent.blur(window);
    await act(async () => decide(true));
    expect(mkdirPRemote).not.toHaveBeenCalled();
    expect(onProjectAdded).not.toHaveBeenCalled();
    expect(screen.getByTitle(root)).toBeTruthy();
  });
});

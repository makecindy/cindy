// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import type { BrowseEntry, BrowseListResult } from '../remoteBrowseAdapters';

const mocks = vi.hoisted(() => ({
  devices: [] as Array<{ deviceId: string; name: string; platform?: string | null }>,
  sessions: [] as Array<{ remoteHostId: string | null; workspaceKind: 'project' | 'dialogue'; workingDir: string | null }>,
  t: (key: string, params?: Record<string, unknown>) =>
    params?.device !== undefined ? `${key}:${String(params.device)}` : key,
  listDir: vi.fn(async (_path?: string): Promise<BrowseListResult> => ({ resolvedPath: '~', parent: null, entries: [] })),
  statPath: vi.fn(),
  mkdirP: vi.fn(),
  confirm: vi.fn(),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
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
import { useDeviceLinkProjects } from '@/hooks/useDeviceLinkProjects';

afterEach(() => {
  cleanup();
  mocks.devices = [];
  mocks.sessions = [];
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  mocks.statPath.mockReset();
});

function stubReadySshHost() {
  vi.stubGlobal('electronAPI', {
    remoteSsh: {
      list: async () => ({
        hosts: [{ status: 'ready', config: { id: 'audit', user: 'test', hostname: 'example.test' } }],
      }),
    },
  });
}

describe('remote project mode selection', () => {
  it('browses lazily, clears the old path on return, and locks both modes while adding', async () => {
    stubReadySshHost();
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

it.each([
  { path: '/srv/project', action: 'select and add' },
  { path: '/srv/project ', action: 'select and add' },
  { path: '/srv/project ', action: 'double-click' },
])('adds existing SSH project $path via $action without changing its path', async ({ path, action }) => {
  stubReadySshHost();
  mocks.sessions = [
    { remoteHostId: 'audit', workspaceKind: 'project', workingDir: '/srv/project' },
    { remoteHostId: 'audit', workspaceKind: 'project', workingDir: '/srv/project ' },
    { remoteHostId: 'audit', workspaceKind: 'project', workingDir: '/srv/project ' },
    { remoteHostId: 'other', workspaceKind: 'project', workingDir: '/srv/other' },
    { remoteHostId: 'audit', workspaceKind: 'project', workingDir: '   ' },
  ];
  mocks.statPath.mockImplementationOnce(async (input: string) => ({ kind: 'dir', resolvedPath: input }));
  const onProjectAdded = vi.fn();
  render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);

  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('ssh:audit'));
  const rows = Array.from(document.querySelectorAll<HTMLButtonElement>('button[title]'));
  const ordinary = rows.find((row) => row.getAttribute('title') === '/srv/project');
  const trailingSpace = rows.find((row) => row.getAttribute('title') === '/srv/project ');
  expect(rows).toHaveLength(2);
  expect(ordinary?.querySelector('span span')?.textContent).toBe('project');
  expect(trailingSpace?.querySelector('span span')?.textContent).toBe('"project "');
  const selected = path.endsWith(' ') ? trailingSpace : ordinary;
  if (!selected) throw new Error(`Existing project ${JSON.stringify(path)} was not listed`);
  if (action === 'double-click') {
    fireEvent.doubleClick(selected);
  } else {
    fireEvent.click(selected);
    fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
  }
  await waitFor(() => expect(onProjectAdded).toHaveBeenCalledWith({ kind: 'ssh', hostId: 'audit', path }));
  expect(mocks.statPath).toHaveBeenCalledWith(path);
});

it.each([
  { source: 'directory row', rowName: 'project ', expectedPath: '/srv/project ' },
  { source: 'ordinary sibling row', rowName: 'project', expectedPath: '/srv/project' },
  { source: 'manually edited input', rowName: 'project ', typedPath: '  /srv/project  ', expectedPath: '/srv/project' },
  { source: 'manually edited input after Enter', rowName: 'project', typedPath: '/srv/project ', refresh: true, expectedPath: '/srv/project' },
  { source: 'recreated directory row', rowName: 'project ', missing: true, expectedPath: '/srv/project ' },
])('uses the SSH path from the $source when adding a project', async ({ rowName, typedPath, refresh, missing, expectedPath }) => {
  stubReadySshHost();
  mocks.listDir.mockResolvedValueOnce({
    resolvedPath: '/srv',
    parent: '/',
    entries: [
      { name: 'project', kind: 'dir', childPath: '/srv/project' },
      { name: 'project ', kind: 'dir', childPath: '/srv/project ' },
    ],
  });
  mocks.statPath.mockImplementationOnce(async (path: string) => ({
    kind: missing ? 'missing' : 'dir',
    resolvedPath: path,
  }));
  if (missing) {
    mocks.confirm.mockResolvedValueOnce(true);
    mocks.mkdirP.mockResolvedValueOnce({ resolvedPath: expectedPath });
  }
  const onProjectAdded = vi.fn();
  render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);

  await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('ssh:audit'));
  await act(async () => {});
  fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' }));
  const rows = await screen.findAllByRole('button', { name: 'project' });
  const row = rows.find((candidate) => candidate.textContent === rowName);
  if (!row) throw new Error(`Directory row ${JSON.stringify(rowName)} was not listed`);
  fireEvent.click(row);
  const input = screen.getByPlaceholderText('~/projects/my-repo') as HTMLInputElement;
  expect(input.value).toBe(`/srv/${rowName}`);
  if (typedPath) fireEvent.change(input, { target: { value: typedPath } });
  if (refresh) {
    mocks.listDir.mockResolvedValueOnce({ resolvedPath: '/srv/project ', parent: '/srv', entries: [] });
    await act(async () => fireEvent.keyDown(input, { key: 'Enter' }));
    expect(mocks.listDir).toHaveBeenLastCalledWith(typedPath);
  }

  fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
  await waitFor(() => expect(onProjectAdded).toHaveBeenCalledWith({
    kind: 'ssh',
    hostId: 'audit',
    path: expectedPath,
  }));
  if (missing) expect(mocks.mkdirP).toHaveBeenCalledWith(expectedPath);
});

describe('device project paths ending in a space', () => {
  async function openDevice(initialMode: 'existing' | 'browse') {
    mocks.devices = [{ deviceId: 'B', name: 'Worker' }];
    vi.stubGlobal('electronAPI', { remoteSsh: { list: async () => ({ hosts: [] }) }, deviceLink: { invoke: async () => [] } });
    if (initialMode === 'browse') mocks.listDir.mockResolvedValueOnce({ resolvedPath: '/srv', parent: '/', entries: [
      { name: 'project', kind: 'dir', childPath: '/srv/project' },
      { name: 'project ', kind: 'dir', childPath: '/srv/project ' },
    ] });
    mocks.statPath.mockImplementation(async (path: string) => ({ kind: 'dir', resolvedPath: path }));
    const onProjectAdded = vi.fn();
    render(<AddRemoteProjectDialog open initialDeviceId="B" fixedDeviceId="B" initialMode={initialMode}
      existingDeviceProjects={{ deviceId: 'B', loading: false, failed: false, onRetry: vi.fn(), rows: [
        { path: '/srv/project', name: 'project' }, { path: '/srv/project ', name: 'project ' },
      ] }} onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('device:B'));
    const rows = await screen.findAllByRole('button', { name: /^project/ });
    const row = rows.find(candidate => initialMode === 'existing'
      ? candidate.title === '/srv/project ' : candidate.textContent === 'project ');
    if (!row) throw new Error('The directory ending in a space was not listed');
    return { row, onProjectAdded };
  }

  const add = () => fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
  const added = (path: string) => ({ kind: 'device-link', deviceId: 'B', deviceName: 'Worker', path });

  it.each([
    { mode: 'existing', action: 'select and add' },
    { mode: 'existing', action: 'double-click' },
    { mode: 'browse', action: 'select and add' },
    { mode: 'browse', action: 'open and add' },
    { mode: 'browse', action: 'select, refresh and add' },
  ] as const)('keeps the picked path in $mode via $action', async ({ mode, action }) => {
    const { row, onProjectAdded } = await openDevice(mode);
    if (action === 'double-click') fireEvent.doubleClick(row);
    else {
      if (action !== 'select and add') {
        mocks.listDir.mockResolvedValueOnce({ resolvedPath: '/srv/project ', parent: '/srv', entries: [] });
      }
      if (action === 'open and add') await act(async () => { fireEvent.doubleClick(row); });
      else fireEvent.click(row);
      if (action === 'select, refresh and add') {
        await act(async () => { fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' }); });
      }
      if (action !== 'select and add') expect(mocks.listDir).toHaveBeenLastCalledWith('/srv/project ');
      add();
    }
    await waitFor(() => expect(onProjectAdded).toHaveBeenCalledExactlyOnceWith(added('/srv/project ')));
    expect(mocks.statPath.mock.calls).toEqual([['/srv/project ']]);
  });

  it.each([false, true])('trims a typed path before using it (Enter first=%s)', async refresh => {
    const { row, onProjectAdded } = await openDevice('browse');
    fireEvent.click(row);
    const input = screen.getByRole('textbox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '  /srv/project  ' } });
    if (refresh) {
      mocks.listDir.mockResolvedValueOnce({ resolvedPath: '/srv/project', parent: '/srv', entries: [] });
      await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
      expect(mocks.listDir).toHaveBeenLastCalledWith('/srv/project');
      expect(input.value).toBe('/srv/project');
    }
    add();
    await waitFor(() => expect(onProjectAdded).toHaveBeenCalledExactlyOnceWith(added('/srv/project')));
    expect(mocks.statPath.mock.calls).toEqual([['/srv/project']]);
  });

  it('does not add a blank typed path', async () => {
    const { onProjectAdded } = await openDevice('browse');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }).hasAttribute('disabled')).toBe(true);
    add();
    expect(mocks.statPath).not.toHaveBeenCalled();
    expect(onProjectAdded).not.toHaveBeenCalled();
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
    existingDeviceProjects={{ deviceId: 'B', rows: [{ path: '/existing', name: 'Existing project', exists: true }], loading: false, failed: false, onRetry: vi.fn() }}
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
    const statRemotePath = vi.fn().mockResolvedValueOnce({ kind: 'dir', resolvedPath: root })
      .mockResolvedValueOnce({ kind: 'missing', resolvedPath: child });
    const listRemoteDir = vi.fn().mockResolvedValue({ resolvedPath: root, entries: [
      { name: 'src', kind: 'dir' }, { name: 'link', kind: 'symlink' },
    ] });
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
    fireEvent.change(input, { target: { value: child } });
    return { input, listRemoteDir, statRemotePath, mkdirPRemote, onProjectAdded };
  }

  it('keeps a missing path available for creation without listing it or selecting the root again', async () => {
    const { input, listRemoteDir, statRemotePath, mkdirPRemote, onProjectAdded } = await browse();
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(statRemotePath.mock.calls.slice(1)).toEqual([['audit', child]]);
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue(child)).toBe(input);
    expect(screen.getByText('src')).toBeTruthy();
    expect(mkdirPRemote).not.toHaveBeenCalled();
    mocks.confirm.mockResolvedValueOnce(true);
    statRemotePath.mockResolvedValueOnce({ kind: 'missing', resolvedPath: child })
      .mockResolvedValueOnce({ kind: 'dir', resolvedPath: child });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' })); });
    expect(onProjectAdded.mock.calls).toEqual([[{ kind: 'ssh', hostId: 'audit', path: child }]]);
  });

  it.each([false, true])('lists a typed directory only if the grant survives the lookup (blur=%s)', async blur => {
    const { input, statRemotePath, listRemoteDir } = await browse();
    let finish!: () => void;
    statRemotePath.mockReset().mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ kind: 'dir', resolvedPath: child });
    }));
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(statRemotePath.mock.calls).toEqual([['audit', child]]);
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    if (blur) fireEvent.blur(window);
    await act(async () => finish());
    expect(listRemoteDir.mock.calls.slice(1)).toEqual(blur ? [] : [['audit', child]]);
  });

  it('prevents navigating symlinks but still opens regular directories', async () => {
    const { listRemoteDir } = await browse();
    const link = screen.getByRole('button', { name: 'link' });
    expect(link.hasAttribute('disabled')).toBe(true);
    fireEvent.doubleClick(link);
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.doubleClick(screen.getByText('src')); });
    expect(listRemoteDir.mock.calls[1]).toEqual(['audit', root + '/src']);
  });

  it.each([
    ['enter', '/link', 'listFailed'],
    ['refresh', '/link/inner', 'listFailed'],
    ['add', '/link/inner', 'addFailed'],
  ])('rejects a listed link locally on %s and keeps browsing with the same grant', async (action, suffix, error) => {
    const { input, statRemotePath, listRemoteDir, mkdirPRemote, onProjectAdded } = await browse();
    const sibling = root + '/linked';
    statRemotePath.mockReset().mockResolvedValueOnce({ kind: 'dir', resolvedPath: sibling });
    fireEvent.change(input, { target: { value: root + suffix } });
    await act(async () => {
      if (action === 'enter') fireEvent.keyDown(input, { key: 'Enter' });
      else if (action === 'refresh') fireEvent.click(screen.getByTitle('newChat.addRemoteProject.refresh'));
      else fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
    });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('newChat.addRemoteProject.toast.' + error);
    expect(statRemotePath).not.toHaveBeenCalled();
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    expect(mkdirPRemote).not.toHaveBeenCalled();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(onProjectAdded).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue(root + suffix)).toBe(input);
    expect(screen.getByText('src')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'link' }).hasAttribute('disabled')).toBe(true);

    listRemoteDir.mockResolvedValueOnce({ resolvedPath: sibling, entries: [{ name: 'inner', kind: 'dir' }] });
    fireEvent.change(input, { target: { value: sibling } });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(statRemotePath.mock.calls).toEqual([['audit', sibling]]);
    expect(listRemoteDir.mock.calls.slice(1)).toEqual([['audit', sibling]]);
    expect(screen.getByText('inner')).toBeTruthy();
  });

  it('requires another root selection when the host rejects an unknown path', async () => {
    const { input, statRemotePath, listRemoteDir } = await browse();
    statRemotePath.mockReset().mockRejectedValueOnce(new Error('[SSH_EXEC_FAILED]'));
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(statRemotePath.mock.calls).toEqual([['audit', child]]);
    expect(listRemoteDir).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByTitle(root)).toBeTruthy();
  });

  it.each(['dir', 'missing'])('only adds the created child after a matching readback (%s)', async kind => {
    const { statRemotePath, mkdirPRemote, onProjectAdded } = await browse();
    mocks.confirm.mockResolvedValueOnce(true);
    statRemotePath.mockResolvedValueOnce({ kind, resolvedPath: child });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' })); });
    expect(mkdirPRemote.mock.calls).toEqual([['audit', child]]);
    expect(statRemotePath.mock.calls.slice(1)).toEqual([['audit', child], ['audit', child]]);
    expect(onProjectAdded.mock.calls).toEqual(kind === 'dir' ? [[{ kind: 'ssh', hostId: 'audit', path: child }]] : []);
  });

  it('drops an outstanding create decision on blur and requires another selection', async () => {
    const { mkdirPRemote, onProjectAdded } = await browse();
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

describe('attached SSH links listed above the current directory', () => {
  const root = '/saved';
  const link = root + '/link';
  const src = root + '/src';
  const deep = src + '/deep';
  type Rows = Array<{ name: string; kind: 'dir' | 'symlink' }>;

  async function selectRoot() {
    fireEvent.click(await screen.findByTitle(root));
    fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' }));
    await screen.findByText('src');
  }

  async function openSrc() {
    await act(async () => { fireEvent.doubleClick(screen.getByText('src')); });
    await screen.findByText('deep');
  }

  async function submit(path: string, action = 'enter') {
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: path } });
    await act(async () => {
      if (action === 'enter') fireEvent.keyDown(input, { key: 'Enter' });
      else if (action === 'refresh') fireEvent.click(screen.getByTitle('newChat.addRemoteProject.refresh'));
      else fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
    });
  }

  async function browseTree() {
    mocks.sessions = ['audit', 'other'].map(remoteHostId => ({ remoteHostId, workspaceKind: 'project', workingDir: root }));
    const tree: Record<string, Rows> = {
      [root]: [{ name: 'src', kind: 'dir' }, { name: 'link', kind: 'symlink' }],
      [src]: [{ name: 'deep', kind: 'symlink' }, { name: 'inner', kind: 'dir' }],
    };
    const statRemotePath = vi.fn(async (_id: string, path: string, _intent?: string) => ({ kind: 'dir', resolvedPath: path }));
    const listRemoteDir = vi.fn(async (_id: string, path: string) => ({ resolvedPath: path, entries: tree[path] ?? [] }));
    const mkdirPRemote = vi.fn();
    vi.stubGlobal('electronAPI', { hostClientMode: true, remoteSsh: {
      list: async () => ({ hosts: ['audit', 'other'].map(id => ({
        status: 'ready', config: { id, user: 'test', hostname: id + '.example.test' },
      })) }),
      statRemotePath, listRemoteDir, mkdirPRemote,
    } });
    const props = { initialMode: 'browse' as const, onOpenChange: vi.fn(), onProjectAdded: vi.fn() };
    const view = render(<AddRemoteProjectDialog key="first" open {...props} />);
    await selectRoot();
    return { tree, statRemotePath, listRemoteDir, mkdirPRemote, props, view };
  }

  it.each([
    ['enter', link, 'listFailed'],
    ['refresh', link + '/inner', 'listFailed'],
    ['add', link, 'addFailed'],
    ['add', link + '/inner', 'addFailed'],
  ])('rejects it locally on %s for %s without losing the selected root', async (action, path, error) => {
    const { statRemotePath, listRemoteDir, mkdirPRemote, props } = await browseTree();
    await openSrc();
    statRemotePath.mockClear().mockRejectedValueOnce(new Error('[SSH_EXEC_FAILED]'));
    listRemoteDir.mockClear();
    await submit(path, action);
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('newChat.addRemoteProject.toast.' + error);
    expect(statRemotePath).not.toHaveBeenCalled();
    expect(listRemoteDir).not.toHaveBeenCalled();
    expect(mkdirPRemote).not.toHaveBeenCalled();
    expect(props.onProjectAdded).not.toHaveBeenCalled();
    expect(screen.getByDisplayValue(path)).toBeTruthy();
    expect(screen.getByText('inner')).toBeTruthy();

    statRemotePath.mockReset().mockResolvedValueOnce({ kind: 'dir', resolvedPath: root + '/linked' });
    await submit(root + '/linked');
    expect(statRemotePath.mock.calls).toEqual([['audit', root + '/linked']]);
    expect(listRemoteDir.mock.calls).toEqual([['audit', root + '/linked']]);
  });

  it('keeps the grant when adding a listed link whose name ends in a space', async () => {
    const { tree, statRemotePath, listRemoteDir, props } = await browseTree();
    tree[root]!.push({ name: 'alias ', kind: 'symlink' }, { name: 'alias', kind: 'dir' });
    await submit(root, 'refresh');
    const path = root + '/alias ';
    await submit(path);
    await submit(path + '/inner', 'refresh');
    await submit(path, 'add');
    expect(toast.error).toHaveBeenCalledTimes(3);
    expect(toast.error).toHaveBeenLastCalledWith('newChat.addRemoteProject.toast.addFailed');
    expect(statRemotePath.mock.calls).toEqual([['audit', root, 'select-project']]);
    expect(listRemoteDir).toHaveBeenCalledTimes(2);
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(props.onProjectAdded).not.toHaveBeenCalled();
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(path);
    expect(screen.getByText('src')).toBeTruthy();
    await submit(src);
    expect(screen.getByText('inner')).toBeTruthy();
    expect(statRemotePath.mock.calls.slice(1)).toEqual([['audit', src]]);
  });

  it('asks the host again once its parent is listed with a regular directory in its place', async () => {
    const { tree, statRemotePath, listRemoteDir, props } = await browseTree();
    await openSrc();
    tree[root] = [{ name: 'src', kind: 'dir' }, { name: 'link', kind: 'dir' }];
    statRemotePath.mockClear();
    await submit(link);
    expect(statRemotePath).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTitle('newChat.addRemoteProject.parent')); });
    expect(screen.getByRole('button', { name: 'link' }).hasAttribute('disabled')).toBe(false);
    await openSrc();
    listRemoteDir.mockClear();
    await submit(link);
    expect(statRemotePath.mock.calls).toEqual([['audit', link]]);
    expect(listRemoteDir.mock.calls).toEqual([['audit', link]]);
    await submit(link, 'add');
    expect(props.onProjectAdded.mock.calls).toEqual([[{ kind: 'ssh', hostId: 'audit', path: link }]]);
  });

  it.each(['blur', 'host rejection', 'late listing', 'another host', 'reopening', 'another account'])(
    'forgets it after %s and leaves the decision to the host', async change => {
      const { tree, statRemotePath, listRemoteDir, props, view } = await browseTree();
      let host = 'audit';
      if (change === 'late listing') {
        let finish!: () => void;
        listRemoteDir.mockReturnValueOnce(new Promise(resolve => {
          finish = () => resolve({ resolvedPath: src, entries: tree[src]! });
        }));
        fireEvent.doubleClick(screen.getByText('src'));
        fireEvent.blur(window);
        await act(async () => finish());
      } else {
        await openSrc();
        if (change === 'blur') fireEvent.blur(window);
        else if (change === 'host rejection') {
          statRemotePath.mockRejectedValueOnce(new Error('[SSH_EXEC_FAILED]'));
          await submit(src + '/unknown');
        } else if (change === 'another host') {
          host = 'other';
          fireEvent.change(screen.getByRole('combobox'), { target: { value: 'ssh:other' } });
        } else if (change === 'reopening') {
          view.rerender(<AddRemoteProjectDialog key="first" open={false} {...props} />);
          view.rerender(<AddRemoteProjectDialog key="first" open {...props} />);
        } else view.rerender(<AddRemoteProjectDialog key="second" open {...props} />);
      }
      expect(screen.queryByRole('textbox')).toBeNull();
      statRemotePath.mockClear();
      await selectRoot();
      expect(statRemotePath.mock.calls).toEqual([[host, root, 'select-project']]);
      statRemotePath.mockClear().mockRejectedValueOnce(new Error('[SSH_EXEC_FAILED]'));
      await submit(deep);
      expect(statRemotePath.mock.calls).toEqual([[host, deep]]);
      expect(screen.queryByRole('textbox')).toBeNull();
      expect(props.onProjectAdded).not.toHaveBeenCalled();
    });
});

describe('SSH hosts in background service mode', () => {
  it('keeps the SSH host listed but greyed out with the reason, and still offers other computers', async () => {
    stubReadySshHost();
    mocks.devices = [{ deviceId: 'desk-2', name: 'Studio Mac' }];
    const onProjectAdded = vi.fn();
    render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} sshUnavailableReason="hostClient.remoteTarget.ssh" onProjectAdded={onProjectAdded} />);
    const ssh = await screen.findByRole('option', { name: /audit/ }) as HTMLOptionElement;
    expect(ssh.disabled).toBe(true);
    expect(ssh.textContent).toContain('hostClient.remoteTarget.ssh');
    expect(screen.getAllByText('hostClient.remoteTarget.ssh').length).toBeGreaterThan(0);
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('device:desk-2'));
  });

  it('leaves SSH selectable when no reason is given', async () => {
    stubReadySshHost();
    render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
    const ssh = await screen.findByRole('option', { name: /audit/ }) as HTMLOptionElement;
    expect(ssh.disabled).toBe(false);
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('ssh:audit'));
  });
});

describe('remote device existing projects load failures', () => {
  it('reports a read failure instead of empty, retries through loading into the project list, and keeps Browse usable', async () => {
    mocks.devices = [{ deviceId: 'A', name: 'Studio Mac' }];
    let resolveRetry!: (rows: Array<{ path: string; lastUsedAt: string }>) => void;
    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_TIMEOUT] timed out'))
      .mockImplementationOnce(() => new Promise<Array<{ path: string; lastUsedAt: string }>>(resolve => {
        resolveRetry = resolve;
      }));
    vi.stubGlobal('electronAPI', {
      remoteSsh: { list: async () => ({ hosts: [] }) },
      deviceLink: { invoke },
    });

    render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('newChat.folderPicker.remoteProjectsLoadFailed:Studio Mac');
    expect(screen.queryByText('newChat.addRemoteProject.existingEmpty')).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);

    const browseTab = screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' });
    expect(browseTab.hasAttribute('disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' }));
    await waitFor(() => expect(mocks.listDir).toHaveBeenCalledWith('~'));
    fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabExisting' }));
    expect(screen.getByRole('alert').textContent).toContain('newChat.folderPicker.remoteProjectsLoadFailed:Studio Mac');
    expect(invoke).toHaveBeenCalledTimes(1);

    const retryBtn = screen.getByRole('button', { name: 'newChat.folderPicker.retryRemoteProjects' });
    fireEvent.click(retryBtn);

    expect(screen.getByText('newChat.addRemoteProject.existingLoading')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: 'newChat.folderPicker.retryRemoteProjects' })).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));

    await act(async () => {
      resolveRetry([{ path: '/work/app', lastUsedAt: '2026-12-24T00:00:00Z' }]);
    });
    expect(await screen.findByTitle('/work/app')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the empty message when a remote device genuinely has no projects', async () => {
    mocks.devices = [{ deviceId: 'A', name: 'Studio Mac' }];
    const invoke = vi.fn(async () => []);
    vi.stubGlobal('electronAPI', {
      remoteSsh: { list: async () => ({ hosts: [] }) },
      deviceLink: { invoke },
    });

    render(<AddRemoteProjectDialog open onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);

    expect(await screen.findByText('newChat.addRemoteProject.existingEmpty')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' })).toBeTruthy();
  });

  it('clears stale failures and ignores late results when switching computers or reopening', async () => {
    mocks.devices = [
      { deviceId: 'A', name: 'Studio Mac' },
      { deviceId: 'B', name: 'Build PC' },
    ];
    let rejectLateA!: (err: Error) => void;
    let resolveLateBeforeClose!: (rows: Array<{ path: string; lastUsedAt: string }>) => void;
    let resolveReopenedA!: (rows: Array<{ path: string; lastUsedAt: string }>) => void;
    let callIdx = 0;
    const invoke = vi.fn((deviceId: string) => {
      callIdx += 1;
      if (callIdx === 1) return Promise.reject(new Error('[DEVICE_LINK_NOT_CONNECTED] offline'));
      if (callIdx === 2) return Promise.resolve([{ path: '/srv/b-repo', lastUsedAt: '2026-12-24T00:00:00Z' }]);
      if (callIdx === 3) {
        return new Promise<Array<{ path: string; lastUsedAt: string }>>((_resolve, reject) => {
          rejectLateA = reject;
        });
      }
      if (callIdx === 4) return Promise.resolve([]);
      if (callIdx === 5) return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      if (callIdx === 6) {
        return new Promise<Array<{ path: string; lastUsedAt: string }>>(resolve => {
          resolveLateBeforeClose = resolve;
        });
      }
      if (deviceId === 'A') {
        return new Promise<Array<{ path: string; lastUsedAt: string }>>(resolve => {
          resolveReopenedA = resolve;
        });
      }
      return Promise.resolve([]);
    });
    vi.stubGlobal('electronAPI', {
      remoteSsh: { list: async () => ({ hosts: [] }) },
      deviceLink: { invoke },
    });

    const props = { onOpenChange: vi.fn(), onProjectAdded: vi.fn() };
    const view = render(<AddRemoteProjectDialog open {...props} />);

    expect((await screen.findByRole('alert')).textContent).toContain('Studio Mac');
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'device:B' } });
    expect(await screen.findByTitle('/srv/b-repo')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'device:A' } });
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'device:B' } });
    expect(await screen.findByText('newChat.addRemoteProject.existingEmpty')).toBeTruthy();
    await act(async () => {
      rejectLateA(new Error('[DEVICE_LINK_TIMEOUT] late'));
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('newChat.addRemoteProject.existingEmpty')).toBeTruthy();

    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'device:A' } });
    expect((await screen.findByRole('alert')).textContent).toContain('Studio Mac');
    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.retryRemoteProjects' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(6));
    view.rerender(<AddRemoteProjectDialog open={false} {...props} />);
    view.rerender(<AddRemoteProjectDialog open {...props} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(7));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('newChat.addRemoteProject.existingLoading')).toBeTruthy();

    await act(async () => {
      resolveLateBeforeClose([{ path: '/srv/stale-before-close', lastUsedAt: '2026-12-24T00:00:00Z' }]);
    });
    expect(screen.queryByTitle('/srv/stale-before-close')).toBeNull();
    expect(screen.getByText('newChat.addRemoteProject.existingLoading')).toBeTruthy();

    await act(async () => {
      resolveReopenedA([{ path: '/srv/fresh-after-reopen', lastUsedAt: '2026-12-24T00:00:00Z' }]);
    });
    expect(await screen.findByTitle('/srv/fresh-after-reopen')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

function ProvidedDeviceProjectsDialog({ deviceId, deviceName }: { deviceId: string; deviceName: string }) {
  const { projects, status, loading, retry } = useDeviceLinkProjects(deviceId, deviceName, true);
  return (
    <AddRemoteProjectDialog
      open
      onOpenChange={vi.fn()}
      onProjectAdded={vi.fn()}
      initialDeviceId={deviceId}
      fixedDeviceId={deviceId}
      existingDeviceProjects={{
        deviceId,
        loading,
        rows: projects.map(project => ({
          path: project.path,
          name: project.name,
          exists: !project.missing,
        })),
        failed: status === 'error',
        onRetry: retry,
      }}
    />
  );
}

describe('remote device projects provided by useDeviceLinkProjects', () => {
  it('shows loading instead of the cached empty state when retrying after a failed read', async () => {
    mocks.devices = [{ deviceId: 'cached-empty', name: 'Studio Mac' }];
    let resolveRetry!: (rows: Array<{ path: string; lastUsedAt: string }>) => void;
    let calls = 0;
    const invoke = vi.fn(() => {
      calls += 1;
      if (calls === 1) return Promise.resolve([]);
      if (calls === 2) return Promise.reject(new Error('[DEVICE_LINK_TIMEOUT] timed out'));
      return new Promise<Array<{ path: string; lastUsedAt: string }>>(resolve => { resolveRetry = resolve; });
    });
    vi.stubGlobal('electronAPI', {
      remoteSsh: { list: async () => ({ hosts: [] }) },
      deviceLink: { invoke },
    });
    const first = render(<ProvidedDeviceProjectsDialog deviceId="cached-empty" deviceName="Studio Mac" />);
    expect(await screen.findByText('newChat.addRemoteProject.existingEmpty')).toBeTruthy();
    expect(invoke).toHaveBeenCalledTimes(1);
    first.unmount();

    render(<ProvidedDeviceProjectsDialog deviceId="cached-empty" deviceName="Studio Mac" />);
    expect((await screen.findByRole('alert')).textContent)
      .toContain('newChat.folderPicker.remoteProjectsLoadFailed:Studio Mac');
    expect(invoke).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'newChat.folderPicker.retryRemoteProjects' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(screen.getByText('newChat.addRemoteProject.existingLoading')).toBeTruthy();
    expect(screen.queryByText('newChat.addRemoteProject.existingEmpty')).toBeNull();

    await act(async () => {
      resolveRetry([{ path: '/projects/alpha', lastUsedAt: '2026-12-24T00:00:00Z' }]);
    });
    expect(await screen.findByTitle('/projects/alpha')).toBeTruthy();
  });
});

describe('remote path input autocomplete', () => {
  it('debounces typing, filters hidden dirs until dot, navigates with arrows/Tab/Enter, continues to next level, and Esc collapses without closing dialog', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      mocks.listDir.mockImplementation(async (dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '~') {
          return {
            resolvedPath: '/home/alice',
            parent: '/home',
            entries: [
              { name: '.config', kind: 'dir', childPath: '/home/alice/.config' },
              { name: 'projects', kind: 'dir', childPath: '/home/alice/projects' },
              { name: 'playground', kind: 'dir', childPath: '/home/alice/playground' },
            ],
          };
        }
        if (dirPath === '/home/alice/projects') {
          return {
            resolvedPath: '/home/alice/projects',
            parent: '/home/alice',
            entries: [
              { name: 'cindy', kind: 'dir', childPath: '/home/alice/projects/cindy' },
              { name: 'docs', kind: 'dir', childPath: '/home/alice/projects/docs' },
            ],
          };
        }
        return { resolvedPath: dirPath, parent: '/', entries: [] };
      });
      const onOpenChange = vi.fn();
      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={onOpenChange} onProjectAdded={vi.fn()} />);

      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;
      expect(input.value).toBe('/home/alice');
      expect(screen.queryByRole('listbox')).toBeNull();

      mocks.listDir.mockClear();
      fireEvent.change(input, { target: { value: '~/p' } });
      fireEvent.change(input, { target: { value: '~/pr' } });
      expect(mocks.listDir).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      const listbox = screen.getByRole('listbox', { name: 'newChat.addRemoteProject.pathSuggestions' });
      expect(listbox.querySelectorAll('[role="option"]')).toHaveLength(1);
      expect(screen.getByRole('option', { name: 'projects' })).toBeTruthy();
      expect(screen.queryByRole('option', { name: '.config' })).toBeNull();

      fireEvent.change(input, { target: { value: '~/.c' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(screen.getByRole('option', { name: '.config' })).toBeTruthy();

      fireEvent.change(input, { target: { value: '~/p' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['projects', 'playground']);

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('option', { name: 'projects' }).getAttribute('aria-selected')).toBe('true');
      expect(input.getAttribute('aria-activedescendant')).toBe(
        screen.getByRole('option', { name: 'projects' }).id,
      );

      fireEvent.keyDown(input, { key: 'ArrowDown' });
      expect(screen.getByRole('option', { name: 'playground' }).getAttribute('aria-selected')).toBe('true');
      fireEvent.keyDown(input, { key: 'ArrowUp' });
      expect(screen.getByRole('option', { name: 'projects' }).getAttribute('aria-selected')).toBe('true');

      fireEvent.keyDown(input, { key: 'Tab', shiftKey: true });
      expect(input.value).toBe('~/p');
      expect(screen.getByRole('listbox')).toBeTruthy();

      fireEvent.change(input, { target: { value: '/srv/ap' } });
      expect(screen.queryByRole('listbox')).toBeNull();
      fireEvent.keyDown(input, { key: 'Tab' });
      expect(input.value).toBe('/srv/ap');

      fireEvent.change(input, { target: { value: '~/p' } });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['projects', 'playground']);
      fireEvent.keyDown(input, { key: 'ArrowDown' });

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
      });
      expect(input.value).toBe('/home/alice/projects/');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['cindy', 'docs']);

      fireEvent.keyDown(input, { key: 'Escape' });
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(onOpenChange).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: '/home/alice/projects/ci' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' });
        await Promise.resolve();
      });
      expect(input.value).toBe('/home/alice/projects/cindy/');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps Enter refresh behavior when no suggestion is highlighted, ignores IME composition, drops stale results, and suppresses errors', async () => {
    vi.useFakeTimers();
    try {
      mocks.devices = [{ deviceId: 'win-1', name: 'Windows PC' }];
      vi.stubGlobal('electronAPI', {
        remoteSsh: { list: async () => ({ hosts: [] }) },
      });
      let resolveStale!: (res: BrowseListResult) => void;
      mocks.listDir.mockImplementation((dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '~') {
          return Promise.resolve({
            resolvedPath: 'C:\\Users\\alice',
            parent: 'C:\\Users',
            entries: [{ name: 'work', kind: 'dir', childPath: 'C:\\Users\\alice\\work' }],
          });
        }
        if (dirPath === 'C:\\Slow') {
          return new Promise<BrowseListResult>((resolve) => {
            resolveStale = resolve;
          });
        }
        if (dirPath === 'C:\\Fast') {
          return Promise.resolve({
            resolvedPath: 'C:\\Fast',
            parent: 'C:\\',
            entries: [{ name: 'repo', kind: 'dir', childPath: 'C:\\Fast\\repo' }],
          });
        }
        return Promise.reject(new Error('[FS_BROWSE_FAILED] not found'));
      });

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;
      mocks.listDir.mockClear();

      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: 'C:\\Fast\\r' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(250);
      });
      expect(mocks.listDir).not.toHaveBeenCalled();

      fireEvent.compositionEnd(input);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(screen.getByRole('option', { name: 'repo' })).toBeTruthy();

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' });
        await Promise.resolve();
      });
      expect(mocks.listDir).toHaveBeenLastCalledWith('C:\\Fast\\r');
      expect(screen.queryByRole('listbox')).toBeNull();
      (toast.error as ReturnType<typeof vi.fn>).mockClear();

      fireEvent.change(input, { target: { value: 'C:\\Slow\\a' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      fireEvent.change(input, { target: { value: 'C:\\Missing\\x' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.queryByRole('listbox')).toBeNull();

      await act(async () => {
        resolveStale({
          resolvedPath: 'C:\\Slow',
          parent: 'C:\\',
          entries: [{ name: 'alpha', kind: 'dir', childPath: 'C:\\Slow\\alpha' }],
        });
        await Promise.resolve();
      });
      expect(screen.queryByRole('listbox')).toBeNull();

      fireEvent.change(input, { target: { value: 'C:\\Slow\\a' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      fireEvent.compositionStart(input);
      await act(async () => {
        resolveStale({
          resolvedPath: 'C:\\Slow',
          parent: 'C:\\',
          entries: [{ name: 'alpha', kind: 'dir', childPath: 'C:\\Slow\\alpha' }],
        });
        await Promise.resolve();
      });
      expect(screen.queryByRole('listbox')).toBeNull();
      fireEvent.blur(input);
      fireEvent.compositionEnd(input);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(screen.queryByRole('listbox')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('never suggests or lists outside authorizedRoot or through symlinks when selectProject is active', async () => {
    vi.useFakeTimers();
    try {
      const root = '/saved';
      mocks.sessions = [{ remoteHostId: 'audit', workspaceKind: 'project', workingDir: root }];
      const statRemotePath = vi.fn(async (_id: string, p: string) => ({ kind: 'dir', resolvedPath: p }));
      const listRemoteDir = vi.fn(async (_id: string, p: string) => ({
        resolvedPath: p,
        entries: p === root
          ? [
              { name: 'src', kind: 'dir' as const },
              { name: 'link', kind: 'symlink' as const },
            ]
          : [{ name: 'nested', kind: 'dir' as const }],
      }));
      vi.stubGlobal('electronAPI', {
        hostClientMode: true,
        remoteSsh: {
          list: async () => ({
            hosts: [{ status: 'ready', config: { id: 'audit', user: 'test', hostname: 'example.test' } }],
          }),
          statRemotePath,
          listRemoteDir,
          mkdirPRemote: vi.fn(),
        },
      });
      const onProjectAdded = vi.fn();
      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.click(screen.getByTitle(root));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' }));
        await Promise.resolve();
        await Promise.resolve();
      });

      const input = screen.getByRole('textbox') as HTMLInputElement;
      listRemoteDir.mockClear();
      statRemotePath.mockClear();

      for (const outside of ['/', '/etc/', '/saved-other/', '/saved/../etc/', '~/', '/saved/link/']) {
        fireEvent.change(input, { target: { value: outside } });
        await act(async () => {
          await vi.advanceTimersByTimeAsync(200);
        });
        expect(screen.queryByRole('listbox')).toBeNull();
      }
      expect(listRemoteDir).not.toHaveBeenCalled();
      expect(statRemotePath).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: '/saved/' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['src']);

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(input.value).toBe('/saved/src/');
      expect(statRemotePath).toHaveBeenCalledWith('audit', '/saved/src');
      expect(listRemoteDir).toHaveBeenCalledWith('audit', '/saved/src');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['nested']);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(onProjectAdded).toHaveBeenCalledWith({ kind: 'ssh', hostId: 'audit', path: '/saved/src' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('invalidates autocomplete directory cache on blur and mode switch so updated remote entries appear', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      let remoteEntries: BrowseEntry[] = [
        { name: 'alpha', kind: 'dir', childPath: '/srv/alpha' },
      ];
      mocks.listDir.mockImplementation(async (dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '/srv') {
          return { resolvedPath: '/srv', parent: '/', entries: remoteEntries };
        }
        return { resolvedPath: '/home/alice', parent: '/home', entries: [] };
      });
      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;
      mocks.listDir.mockClear();

      fireEvent.change(input, { target: { value: '/srv/' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['alpha']);

      remoteEntries = [
        { name: 'alpha-v2', kind: 'dir', childPath: '/srv/alpha-v2' },
      ];
      fireEvent.blur(input);
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '/srv/a' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['alpha-v2']);

      remoteEntries = [
        { name: 'alpha-v3', kind: 'dir', childPath: '/srv/alpha-v3' },
      ];
      await act(async () => {
        fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabExisting' }));
        await Promise.resolve();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('radio', { name: 'newChat.addRemoteProject.tabBrowse' }));
        await Promise.resolve();
      });
      const nextInput = screen.getByRole('textbox') as HTMLInputElement;
      fireEvent.change(nextInput, { target: { value: '/srv/a' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['alpha-v3']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps POSIX trailing slash when autocompleting directory names containing or ending with backslashes', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      const onProjectAdded = vi.fn();
      mocks.listDir.mockImplementation(async (dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '/srv') {
          return {
            resolvedPath: '/srv',
            parent: '/',
            entries: [
              { name: 'a\\b', kind: 'dir', childPath: '/srv/a\\b' },
              { name: 'trail\\', kind: 'dir', childPath: '/srv/trail\\' },
            ],
          };
        }
        if (dirPath === '/srv/a\\b') {
          return {
            resolvedPath: '/srv/a\\b',
            parent: '/srv',
            entries: [{ name: 'inner', kind: 'dir', childPath: '/srv/a\\b/inner' }],
          };
        }
        if (dirPath === '/srv/trail\\') {
          return {
            resolvedPath: '/srv/trail\\',
            parent: '/srv',
            entries: [{ name: 'leaf', kind: 'dir', childPath: '/srv/trail\\/leaf' }],
          };
        }
        return { resolvedPath: '/home/alice', parent: '/home', entries: [] };
      });
      mocks.statPath.mockImplementation(async (p: string) => ({ kind: 'dir', resolvedPath: p }));

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;

      fireEvent.change(input, { target: { value: '/srv/a' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
      });
      expect(input.value).toBe('/srv/a\\b/');
      expect(mocks.listDir).toHaveBeenLastCalledWith('/srv/a\\b');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['inner']);

      fireEvent.change(input, { target: { value: '/srv/tr' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
      });
      expect(input.value).toBe('/srv/trail\\/');
      expect(mocks.listDir).toHaveBeenLastCalledWith('/srv/trail\\');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['leaf']);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
        await Promise.resolve();
      });
      expect(mocks.statPath).toHaveBeenLastCalledWith('/srv/trail\\/');
      expect(onProjectAdded).toHaveBeenCalledWith({ kind: 'ssh', hostId: 'audit', path: '/srv/trail\\/' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('splits SSH home and relative paths by slash only while keeping Windows mixed-separator autocomplete', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      mocks.devices = [{ deviceId: 'win-box', name: 'Win PC', platform: 'win32' }];
      mocks.listDir.mockImplementation(async (dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '~') {
          return {
            resolvedPath: '/home/alice',
            parent: '/home',
            entries: [
              { name: 'a\\b-repo', kind: 'dir', childPath: '/home/alice/a\\b-repo' },
            ],
          };
        }
        if (dirPath === '/home/alice/a\\b-repo') {
          return {
            resolvedPath: '/home/alice/a\\b-repo',
            parent: '/home/alice',
            entries: [{ name: 'inside', kind: 'dir', childPath: '/home/alice/a\\b-repo/inside' }],
          };
        }
        if (dirPath === '~/work') {
          return {
            resolvedPath: '/home/alice/work',
            parent: '/home/alice',
            entries: [{ name: 'a\\b-sub', kind: 'dir', childPath: '/home/alice/work/a\\b-sub' }],
          };
        }
        if (dirPath === '~/a') {
          return {
            resolvedPath: 'C:\\Users\\alice\\a',
            parent: 'C:\\Users\\alice',
            entries: [{ name: 'beta', kind: 'dir', childPath: 'C:\\Users\\alice\\a\\beta' }],
          };
        }
        if (dirPath === 'C:\\Users\\alice\\a\\beta') {
          return {
            resolvedPath: 'C:\\Users\\alice\\a\\beta',
            parent: 'C:\\Users\\alice\\a',
            entries: [{ name: 'child', kind: 'dir', childPath: 'C:\\Users\\alice\\a\\beta\\child' }],
          };
        }
        if (dirPath === 'C:\\Users') {
          return {
            resolvedPath: 'C:\\Users',
            parent: 'C:\\',
            entries: [{ name: 'dash', kind: 'dir', childPath: 'C:\\Users\\dash' }],
          };
        }
        if (dirPath === 'C:\\Users\\dash') {
          return {
            resolvedPath: 'C:\\Users\\dash',
            parent: 'C:\\Users',
            entries: [],
          };
        }
        return { resolvedPath: dirPath, parent: null, entries: [] };
      });

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
      await act(async () => {
        await Promise.resolve();
      });
      const targetSelect = screen.getByRole('combobox') as HTMLSelectElement;
      fireEvent.change(targetSelect, { target: { value: 'ssh:audit' } });
      await act(async () => {
        await Promise.resolve();
      });
      expect(targetSelect.value).toBe('ssh:audit');
      const input = screen.getByRole('textbox') as HTMLInputElement;
      mocks.listDir.mockClear();

      fireEvent.change(input, { target: { value: '~/a\\b' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(mocks.listDir).toHaveBeenCalledWith('~');
      expect(mocks.listDir).not.toHaveBeenCalledWith('~/a');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['a\\b-repo']);

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
      });
      expect(input.value).toBe('/home/alice/a\\b-repo/');
      expect(mocks.listDir).toHaveBeenLastCalledWith('/home/alice/a\\b-repo');

      mocks.listDir.mockClear();
      fireEvent.blur(input);
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: 'a\\b' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(mocks.listDir).toHaveBeenCalledWith('~');
      expect(mocks.listDir).not.toHaveBeenCalledWith('~\\a');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['a\\b-repo']);

      mocks.listDir.mockClear();
      fireEvent.change(input, { target: { value: 'work/a\\b' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(mocks.listDir).toHaveBeenCalledWith('~/work');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['a\\b-sub']);

      fireEvent.change(targetSelect, { target: { value: 'device:win-box' } });
      await act(async () => {
        await Promise.resolve();
      });
      mocks.listDir.mockClear();

      fireEvent.change(input, { target: { value: '~/a\\b' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(mocks.listDir).toHaveBeenCalledWith('~/a');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['beta']);

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
      });
      expect(input.value).toBe('C:\\Users\\alice\\a\\beta\\');
      expect(mocks.listDir).toHaveBeenLastCalledWith('C:\\Users\\alice\\a\\beta');

      mocks.listDir.mockClear();
      fireEvent.change(input, { target: { value: 'C:\\Users/da' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(mocks.listDir).toHaveBeenCalledWith('C:\\Users');
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['dash']);

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
      });
      expect(input.value).toBe('C:\\Users\\dash\\');
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves trailing space on autocompleted directory after Enter refresh and Add under restricted SSH root', async () => {
    vi.useFakeTimers();
    try {
      const listRemoteDir = vi.fn(async (_hostId: string, dirPath: string) => {
        if (dirPath === '/saved') {
          return {
            resolvedPath: '/saved',
            entries: [
              { name: 'project', kind: 'dir' as const },
              { name: 'project ', kind: 'dir' as const },
            ],
          };
        }
        if (dirPath === '/saved/project ') {
          return {
            resolvedPath: '/saved/project ',
            entries: [],
          };
        }
        return { resolvedPath: dirPath, entries: [] };
      });
      const statRemotePath = vi.fn(async (_hostId: string, targetPath: string) => ({
        kind: 'dir' as const,
        resolvedPath: targetPath,
      }));
      vi.stubGlobal('electronAPI', {
        hostClientMode: true,
        remoteSsh: {
          list: async () => ({
            hosts: [{ status: 'ready', config: { id: 'audit', user: 'test', hostname: 'example.test' } }],
          }),
          listRemoteDir,
          statRemotePath,
          mkdirPRemote: vi.fn(),
        },
      });
      mocks.sessions = [
        { remoteHostId: 'audit', workspaceKind: 'project', workingDir: '/saved' },
      ];
      const onProjectAdded = vi.fn();

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const savedBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button[title]'))
        .find((el) => el.getAttribute('title') === '/saved');
      expect(savedBtn).toBeTruthy();
      await act(async () => {
        fireEvent.click(savedBtn!);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' }));
        await Promise.resolve();
        await Promise.resolve();
      });

      const input = screen.getByRole('textbox') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '/saved/project ' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Tab' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(input.value).toBe('/saved/project /');

      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(input.value).toBe('/saved/project ');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(statRemotePath).toHaveBeenLastCalledWith('audit', '/saved/project ');
      expect(onProjectAdded).toHaveBeenCalledWith({
        kind: 'ssh',
        hostId: 'audit',
        path: '/saved/project ',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not repopulate autocomplete cache from a late refreshList response that resolves after blur', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      let resolveDelayedRefresh!: (value: BrowseListResult) => void;
      let srvCalls = 0;
      mocks.listDir.mockImplementation(async (dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '/srv') {
          srvCalls += 1;
          if (srvCalls === 1) {
            return new Promise<BrowseListResult>((resolve) => {
              resolveDelayedRefresh = resolve;
            });
          }
          return {
            resolvedPath: '/srv',
            parent: '/',
            entries: [{ name: 'fresh-dir', kind: 'dir', childPath: '/srv/fresh-dir' }],
          };
        }
        return { resolvedPath: '/home/alice', parent: '/home', entries: [] };
      });

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;
      mocks.listDir.mockClear();

      fireEvent.change(input, { target: { value: '/srv' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(srvCalls).toBe(1);

      fireEvent.blur(input);
      await act(async () => {
        resolveDelayedRefresh({
          resolvedPath: '/srv',
          parent: '/',
          entries: [{ name: 'stale-dir', kind: 'dir', childPath: '/srv/stale-dir' }],
        });
        await Promise.resolve();
      });

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '/srv/' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(srvCalls).toBe(2);
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['fresh-dir']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves trailing space when manually typing a slashed path under restricted SSH root, pressing Enter, and adding', async () => {
    vi.useFakeTimers();
    try {
      const listRemoteDir = vi.fn(async (_hostId: string, dirPath: string) => ({
        resolvedPath: dirPath,
        entries: [],
      }));
      const statRemotePath = vi.fn(async (_hostId: string, targetPath: string) => ({
        kind: 'dir' as const,
        resolvedPath: targetPath,
      }));
      vi.stubGlobal('electronAPI', {
        hostClientMode: true,
        remoteSsh: {
          list: async () => ({
            hosts: [{ status: 'ready', config: { id: 'audit', user: 'test', hostname: 'example.test' } }],
          }),
          listRemoteDir,
          statRemotePath,
          mkdirPRemote: vi.fn(),
        },
      });
      mocks.sessions = [
        { remoteHostId: 'audit', workspaceKind: 'project', workingDir: '/saved' },
      ];
      const onProjectAdded = vi.fn();

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={onProjectAdded} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      const savedBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button[title]'))
        .find((el) => el.getAttribute('title') === '/saved');
      expect(savedBtn).toBeTruthy();
      await act(async () => {
        fireEvent.click(savedBtn!);
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.tabBrowse' }));
        await Promise.resolve();
        await Promise.resolve();
      });

      const input = screen.getByRole('textbox') as HTMLInputElement;
      fireEvent.change(input, { target: { value: '/saved/project /' } });
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' });
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(input.value).toBe('/saved/project ');

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'newChat.addRemoteProject.add' }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(statRemotePath).toHaveBeenLastCalledWith('audit', '/saved/project ');
      expect(onProjectAdded).toHaveBeenCalledWith({
        kind: 'ssh',
        hostId: 'audit',
        path: '/saved/project ',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('prevents an older in-flight refreshList from overwriting newer autocomplete cache while focused', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      let resolveOldRefresh!: (value: BrowseListResult) => void;
      let srvCalls = 0;
      mocks.listDir.mockImplementation(async (dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '/srv') {
          srvCalls += 1;
          if (srvCalls === 1) {
            return new Promise<BrowseListResult>((resolve) => {
              resolveOldRefresh = resolve;
            });
          }
          return {
            resolvedPath: '/srv',
            parent: '/',
            entries: [{ name: 'newer-app', kind: 'dir', childPath: '/srv/newer-app' }],
          };
        }
        return { resolvedPath: '/home/alice', parent: '/home', entries: [] };
      });

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;
      mocks.listDir.mockClear();

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '/srv' } });
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(srvCalls).toBe(1);

      fireEvent.change(input, { target: { value: '/srv/' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(180);
      });
      expect(srvCalls).toBe(2);
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['newer-app']);

      await act(async () => {
        resolveOldRefresh({
          resolvedPath: '/srv',
          parent: '/',
          entries: [{ name: 'older-app', kind: 'dir', childPath: '/srv/older-app' }],
        });
        await Promise.resolve();
      });

      fireEvent.change(input, { target: { value: '/srv/n' } });
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['newer-app']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reuses an in-flight same-directory autocomplete fetch across continued typing and filters with the latest prefix', async () => {
    vi.useFakeTimers();
    try {
      stubReadySshHost();
      let srvCalls = 0;
      mocks.listDir.mockImplementation((dirPath = '~'): Promise<BrowseListResult> => {
        if (dirPath === '/srv') {
          srvCalls += 1;
          return new Promise<BrowseListResult>((resolve) => {
            setTimeout(() => {
              resolve({
                resolvedPath: '/srv',
                parent: '/',
                entries: [
                  { name: 'alpha', kind: 'dir', childPath: '/srv/alpha' },
                  { name: 'api', kind: 'dir', childPath: '/srv/api' },
                  { name: 'app-web', kind: 'dir', childPath: '/srv/app-web' },
                ],
              });
            }, 500);
          });
        }
        return Promise.resolve({ resolvedPath: '/home/alice', parent: '/home', entries: [] });
      });

      render(<AddRemoteProjectDialog open initialMode="browse" onOpenChange={vi.fn()} onProjectAdded={vi.fn()} />);
      await act(async () => {
        await Promise.resolve();
      });
      const input = screen.getByRole('textbox') as HTMLInputElement;
      mocks.listDir.mockClear();

      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: '/srv/a' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(srvCalls).toBe(1);

      fireEvent.change(input, { target: { value: '/srv/ap' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(srvCalls).toBe(1);

      fireEvent.change(input, { target: { value: '/srv/app' } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(srvCalls).toBe(1);
      expect(within(screen.getByRole('listbox')).getAllByRole('option').map((el) => el.textContent)).toEqual(['app-web']);

      fireEvent.blur(input);
      expect(screen.queryByRole('listbox')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

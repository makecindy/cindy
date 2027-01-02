// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DeviceSharePanel } from '../DeviceSharePanel';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: ({ open, onConfirm }: { open: boolean; onConfirm: () => void }) =>
    open ? <button onClick={onConfirm}>revoke-now</button> : null,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('device sharing settings', () => {
  it('creates invitations with ordered defaults and shows the system account warning', async () => {
    const api = { list: vi.fn().mockResolvedValue({ owned: [], received: [], platform: 'win32' }),
      create: vi.fn().mockResolvedValue({ invitation: 'single-use' }) };
    const showOpenDirectory = vi.fn()
      .mockResolvedValueOnce({ success: true, path: 'C:/project' })
      .mockResolvedValueOnce({ success: true, path: 'D:/second' });
    vi.stubGlobal('electronAPI', { deviceShare: api, dialog: { showOpenDirectory } });
    render(<DeviceSharePanel />);
    const invite = screen.getByText('deviceShare.invite') as HTMLButtonElement;
    await waitFor(() => expect(invite.disabled).toBe(false));
    fireEvent.click(invite);
    expect(screen.getByText('deviceShare.trust')).toBeTruthy();
    expect((screen.getByRole('radio', { name: 'deviceShare.required' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'deviceShare.ask' }));
    fireEvent.click(screen.getByRole('radio', { name: 'deviceShare.required' }));
    expect((screen.getByText('deviceShare.generate') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByText('deviceShare.add'));
    expect(await screen.findByDisplayValue('C:/project')).toBeTruthy();
    fireEvent.click(screen.getByText('deviceShare.add'));
    expect(await screen.findByDisplayValue('D:/second')).toBeTruthy();
    expect(api.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('deviceShare.generate'));
    expect(await screen.findByDisplayValue('single-use')).toBeTruthy();
    expect(api.create).toHaveBeenCalledWith({ directories: ['C:/project', 'D:/second'], maxPermissionMode: 'ask', worktree: 'required' });
  });

  it('replaces a shared folder in place and leaves the draft intact on cancel, duplicate or failure', async () => {
    const policy = { directories: ['/first', '/second'], maxPermissionMode: 'plan', worktree: 'optional' };
    const api = {
      list: vi.fn().mockResolvedValue({ owned: [{ shareId: 'one', policy }], received: [], platform: 'linux' }),
      update: vi.fn(),
    };
    const showOpenDirectory = vi.fn()
      .mockResolvedValueOnce({ success: true, path: null })
      .mockResolvedValueOnce({ success: true, path: '/first' })
      .mockRejectedValueOnce(new Error('private-detail'))
      .mockResolvedValueOnce({ success: true, path: '/different folder ' })
      .mockResolvedValueOnce({ success: true, path: '/new folder' });
    vi.stubGlobal('electronAPI', { deviceShare: api, dialog: { showOpenDirectory } });
    render(<DeviceSharePanel />);
    fireEvent.click(await screen.findByText('deviceShare.edit'));
    const replace = screen.getAllByRole('button', { name: 'newChat.folderPicker.selectFolder' })[0];
    await act(async () => { replace.click(); });
    expect(showOpenDirectory).toHaveBeenCalledWith({ defaultPath: '/first' });
    expect(screen.getByDisplayValue('/first')).toBeTruthy();
    await act(async () => { screen.getByText('deviceShare.add').click(); });
    expect(screen.getAllByRole('textbox')).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    await act(async () => { replace.click(); });
    expect(screen.getByRole('alert').textContent).toBe('newChat.folderPicker.browseFailed');
    await act(async () => { replace.click(); });
    expect(screen.getByRole('alert').textContent).toBe('extraDirs.addFailed');
    expect(screen.getByDisplayValue('/first')).toBeTruthy();
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.click(replace);
    expect((await screen.findByDisplayValue('/new folder')).title).toBe('/new folder');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByText('common.save'));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('one', { ...policy, directories: ['/new folder', '/second'] }));
  });

  it('locks the draft while choosing the last allowed folder and ignores cancellation', async () => {
    const policy = { directories: Array.from({ length: 15 }, (_, i) => `/work/${i}`), maxPermissionMode: 'ask', worktree: 'disabled' };
    const list = vi.fn().mockResolvedValue({ owned: [{ shareId: 'one', policy }], received: [], platform: 'darwin' });
    const picker = Promise.withResolvers<{ success: boolean; path: string | null }>();
    const showOpenDirectory = vi.fn().mockReturnValueOnce(picker.promise).mockResolvedValueOnce({ success: true, path: '/last' });
    vi.stubGlobal('electronAPI', { deviceShare: { list }, dialog: { showOpenDirectory } });
    render(<DeviceSharePanel />);
    fireEvent.click(await screen.findByText('deviceShare.edit'));
    const add = screen.getByText('deviceShare.add');
    fireEvent.click(add);
    expect(screen.getByText('common.save').matches(':disabled')).toBe(true);
    expect(add.matches(':disabled')).toBe(true);
    await act(async () => { picker.resolve({ success: true, path: null }); });
    expect(screen.getAllByRole('textbox')).toHaveLength(15);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(add);
    expect(await screen.findByDisplayValue('/last')).toBeTruthy();
    expect(screen.queryByText('deviceShare.add')).toBeNull();
    expect(screen.queryByText('deviceShare.enterPath')).toBeNull();
  });

  it('still accepts pasted paths and removes a folder before creating the invitation', async () => {
    const api = { list: vi.fn().mockResolvedValue({ owned: [], received: [], platform: 'win32' }),
      create: vi.fn().mockResolvedValue({ invitation: 'single-use' }) };
    vi.stubGlobal('electronAPI', { deviceShare: api });
    render(<DeviceSharePanel />);
    const invite = screen.getByText('deviceShare.invite') as HTMLButtonElement;
    await waitFor(() => expect(invite.disabled).toBe(false));
    fireEvent.click(invite);
    fireEvent.click(screen.getByText('deviceShare.enterPath'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'D:/remove' } });
    fireEvent.click(screen.getByText('deviceShare.enterPath'));
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: ' C:/project ' } });
    fireEvent.click(screen.getAllByText('deviceShare.remove')[0]);
    fireEvent.click(screen.getByText('deviceShare.generate'));
    expect(await screen.findByDisplayValue('single-use')).toBeTruthy();
    expect(api.create).toHaveBeenCalledWith({ directories: ['C:/project'], maxPermissionMode: 'plan', worktree: 'optional' });
  });

  it('requires explicit revocation and never discloses failed invitations in errors', async () => {
    const api = {
      list: vi.fn().mockResolvedValue({ owned: [{ shareId: 'one', guestSubject: 'Guest' }], received: [], platform: 'linux' }),
      revoke: vi.fn().mockResolvedValue(undefined), join: vi.fn().mockRejectedValue(new Error('private-detail')),
    };
    vi.stubGlobal('electronAPI', { deviceShare: api });
    render(<DeviceSharePanel />);
    fireEvent.click(await screen.findByText('deviceShare.revoke'));
    expect(api.revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('revoke-now'));
    await waitFor(() => expect(screen.queryByText('revoke-now')).toBeNull());
    expect(api.revoke).toHaveBeenCalledWith('one');
    fireEvent.click(screen.getByText('deviceShare.join'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' invite ' } });
    fireEvent.click(screen.getByText('deviceShare.accept'));
    expect((await screen.findByRole('alert')).textContent).toBe('deviceShare.unavailable');
    expect(api.join).toHaveBeenCalledWith('invite');
    expect(screen.queryByText(/private-detail/)).toBeNull();
  });

  it('keeps shares usable while a later refresh fails and clears the warning once it recovers', async () => {
    const snapshot = { owned: [{ shareId: 'one', guestSubject: 'Guest', policy: { directories: ['/first'], maxPermissionMode: 'plan', worktree: 'disabled' } }],
      received: [{ shareId: 'two', deviceName: 'Shared Mac', online: true }], platform: 'darwin' };
    const list = vi.fn().mockResolvedValueOnce(snapshot).mockRejectedValueOnce(new Error('private-detail')).mockResolvedValue(snapshot);
    vi.stubGlobal('electronAPI', { deviceShare: { list } });
    render(<DeviceSharePanel />);
    await screen.findByText('Shared Mac');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByRole('alert').textContent).toBe('deviceShare.unavailable');
    expect(screen.getByText('Guest')).toBeTruthy();
    expect(screen.getByText('Shared Mac')).toBeTruthy();
    for (const name of ['deviceShare.join', 'deviceShare.invite', 'deviceShare.edit', 'deviceShare.revoke', 'deviceShare.refresh']) {
      expect((screen.getByText(name) as HTMLButtonElement).disabled).toBe(false);
    }
    await act(async () => { screen.getByText('deviceShare.refresh').click(); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Shared Mac')).toBeTruthy();
  });

  it('keeps received devices and warns when only their directory cannot be read', async () => {
    const received = [{ shareId: 'two', deviceName: 'Shared Mac', online: true }];
    const list = vi.fn().mockResolvedValueOnce({ owned: [], received, platform: 'darwin' })
      .mockResolvedValueOnce({ owned: [], received: [], platform: 'darwin', unread: { received: true } })
      .mockResolvedValue({ owned: [], received: [], platform: 'darwin' });
    vi.stubGlobal('electronAPI', { deviceShare: { list } });
    render(<DeviceSharePanel />);
    await screen.findByText('Shared Mac');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.getByText('Shared Mac')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe('deviceShare.unavailable');
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.queryByText('Shared Mac')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stops showing the old permissions when revoking fails and the following refresh fails too', async () => {
    const policy = { directories: ['/first'], maxPermissionMode: 'plan', worktree: 'disabled' };
    const list = vi.fn().mockResolvedValueOnce({ owned: [{ shareId: 'one', guestSubject: 'Guest', policy },
      { shareId: 'two', guestSubject: 'Other', policy: { ...policy, directories: ['/second'] } }], received: [], platform: 'darwin' })
      .mockRejectedValueOnce(new Error('private-detail'))
      .mockResolvedValue({ owned: [{ shareId: 'one', guestSubject: 'Guest' }], received: [], platform: 'darwin' });
    const revoke = vi.fn().mockRejectedValueOnce(new Error('private-detail')).mockResolvedValue(undefined);
    vi.stubGlobal('electronAPI', { deviceShare: { list, revoke } });
    render(<DeviceSharePanel />);
    fireEvent.click((await screen.findAllByText('deviceShare.revoke'))[0]);
    await act(async () => { screen.getByText('revoke-now').click(); });
    expect(list).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Guest')).toBeTruthy();
    expect(screen.queryByText(/\/first/)).toBeNull();
    expect(screen.getByText(/\/second/)).toBeTruthy();
    expect(screen.getAllByText('deviceShare.edit').map(button => (button as HTMLButtonElement).disabled)).toEqual([true, false]);
    expect(screen.getByRole('alert').textContent).toBe('deviceShare.unavailable');
    await act(async () => { screen.getByText('deviceShare.refresh').click(); });
    expect(screen.getByRole('alert').textContent).toBe('deviceShare.unavailable');
    fireEvent.click(screen.getByText('deviceShare.revoke'));
    await act(async () => { screen.getByText('revoke-now').click(); });
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([0, 1])('closes only the edit form of the share whose revocation failed (editing row %i)', async editing => {
    const policy = (path: string) => ({ directories: [path], maxPermissionMode: 'plan', worktree: 'disabled' });
    const list = vi.fn().mockResolvedValueOnce({ owned: [{ shareId: 'one', policy: policy('/first') },
      { shareId: 'two', policy: policy('/second') }], received: [], platform: 'darwin' }).mockRejectedValue(new Error('private-detail'));
    vi.stubGlobal('electronAPI', { deviceShare: { list, revoke: vi.fn().mockRejectedValue(new Error('private-detail')) } });
    render(<DeviceSharePanel />);
    fireEvent.click((await screen.findAllByText('deviceShare.edit'))[editing]);
    fireEvent.click(screen.getAllByText('deviceShare.revoke')[0]);
    await act(async () => { screen.getByText('revoke-now').click(); });
    expect(screen.queryByDisplayValue('/first')).toBeNull();
    expect(screen.queryAllByDisplayValue('/second')).toHaveLength(editing);
    expect(screen.queryAllByText('common.save')).toHaveLength(editing);
  });

  it('does not show old permissions from a read that started before a failed revocation', async () => {
    const owned = [{ shareId: 'one', policy: { directories: ['/first'], maxPermissionMode: 'plan', worktree: 'disabled' } }];
    const late = Promise.withResolvers<unknown>();
    const revoking = Promise.withResolvers<void>();
    const list = vi.fn().mockResolvedValueOnce({ owned, received: [], platform: 'darwin' }).mockReturnValueOnce(late.promise)
      .mockRejectedValue(new Error('private-detail'));
    vi.stubGlobal('electronAPI', { deviceShare: { list, revoke: vi.fn(() => revoking.promise) } });
    render(<DeviceSharePanel />);
    fireEvent.click(await screen.findByText('deviceShare.revoke'));
    await act(async () => { screen.getByText('revoke-now').click(); });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await act(async () => { revoking.reject(new Error('private-detail')); });
    await act(async () => { late.resolve({ owned, received: [], platform: 'darwin' }); });
    expect(list).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/\/first/)).toBeNull();
  });

  it('keeps every permission and does not read again when joining fails', async () => {
    const list = vi.fn().mockResolvedValue({ owned: [{ shareId: 'one', guestSubject: 'Guest',
      policy: { directories: ['/first'], maxPermissionMode: 'plan', worktree: 'disabled' } }], received: [], platform: 'darwin' });
    vi.stubGlobal('electronAPI', { deviceShare: { list, join: vi.fn().mockRejectedValue(new Error('private-detail')) } });
    render(<DeviceSharePanel />);
    await screen.findByText(/\/first/);
    fireEvent.click(screen.getByText('deviceShare.join'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'invite' } });
    await act(async () => { screen.getByText('deviceShare.accept').click(); });
    expect(screen.getByRole('alert').textContent).toBe('deviceShare.unavailable');
    expect(screen.getByText(/\/first/)).toBeTruthy();
    expect(list).toHaveBeenCalledOnce();
  });

  it('does not bring a revoked share back when the following refresh fails', async () => {
    const list = vi.fn().mockResolvedValueOnce({ owned: [{ shareId: 'one', guestSubject: 'Guest' }], received: [], platform: 'darwin' })
      .mockRejectedValue(new Error('private-detail'));
    vi.stubGlobal('electronAPI', { deviceShare: { list, revoke: vi.fn().mockResolvedValue(undefined) } });
    render(<DeviceSharePanel />);
    fireEvent.click(await screen.findByText('deviceShare.revoke'));
    await act(async () => { screen.getByText('revoke-now').click(); });
    expect(screen.getByRole('alert').textContent).toBe('deviceShare.unavailable');
    expect(screen.queryByText('Guest')).toBeNull();
  });
});

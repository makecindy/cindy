// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
    vi.stubGlobal('electronAPI', { deviceShare: api });
    render(<DeviceSharePanel />);
    const invite = screen.getByText('deviceShare.invite') as HTMLButtonElement;
    await waitFor(() => expect(invite.disabled).toBe(false));
    fireEvent.click(invite);
    expect(screen.getByText('deviceShare.trust')).toBeTruthy();
    expect((screen.getByRole('radio', { name: 'deviceShare.required' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: 'deviceShare.ask' }));
    fireEvent.click(screen.getByRole('radio', { name: 'deviceShare.required' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: ' C:/project ' } });
    fireEvent.click(screen.getByText('deviceShare.add'));
    fireEvent.change(screen.getAllByRole('textbox')[1], { target: { value: 'D:/second' } });
    fireEvent.click(screen.getByText('deviceShare.generate'));
    expect(await screen.findByDisplayValue('single-use')).toBeTruthy();
    expect(api.create).toHaveBeenCalledWith({ directories: ['C:/project', 'D:/second'], maxPermissionMode: 'ask', worktree: 'required' });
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
});

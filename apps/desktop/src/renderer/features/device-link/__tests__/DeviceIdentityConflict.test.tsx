// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, vars?: { name?: string }) => (vars?.name ? `${key}:${vars.name}` : key) }),
}));
const { confirm, toast } = vi.hoisted(() => ({
  confirm: vi.fn(),
  toast: {
    warning: vi.fn<(message: string, options?: Record<string, unknown>) => string>(() => 'conflict-toast'),
    dismiss: vi.fn(),
    error: vi.fn(),
  },
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm }) }));
vi.mock('@/lib/toast', () => ({ toast }));

import { DeviceIdentityConflictNotice, DeviceIdentityConflictRow } from '../DeviceIdentityConflict';
import type { DeviceLinkIdentityConflict } from '../../../../shared/deviceLinkIpc';

const conflict: DeviceLinkIdentityConflict = { otherDeviceName: 'A-AAA-14', detectedAt: 1, replaceBlockedBy: null };
let push: ((payload: { conflict: DeviceLinkIdentityConflict | null }) => void) | null = null;
const replaceDeviceIdentity = vi.fn();

beforeEach(() => {
  push = null;
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    deviceLink: {
      getState: vi.fn(async () => ({ identityConflict: null })),
      onIdentityConflict: (cb: typeof push) => { push = cb; return () => { push = null; }; },
      replaceDeviceIdentity,
    },
  };
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

describe('DeviceIdentityConflictRow', () => {
  it('shows nothing without a confirmed conflict and only a hint while a self-hosted relay blocks the change', () => {
    const { container, rerender } = render(<DeviceIdentityConflictRow conflict={null} />);
    expect(container.innerHTML).toBe('');
    rerender(<DeviceIdentityConflictRow conflict={{ ...conflict, replaceBlockedBy: 'self-hosted-relay' }} />);
    expect(screen.getByText('settings.devices.identityConflict.blockedSelfHostedRelay:A-AAA-14')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('changes the identity only after the user confirms', async () => {
    render(<DeviceIdentityConflictRow conflict={conflict} />);
    const button = screen.getByRole('button', { name: 'settings.devices.identityConflict.replace' });

    confirm.mockResolvedValueOnce(false);
    fireEvent.click(button);
    await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    expect(replaceDeviceIdentity).not.toHaveBeenCalled();

    confirm.mockResolvedValueOnce(true);
    replaceDeviceIdentity.mockRejectedValueOnce(new Error('PRECONDITION_FAILED'));
    fireEvent.click(button);
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.devices.identityConflict.failed'));
    expect(replaceDeviceIdentity).toHaveBeenCalledTimes(1);
  });
});

describe('DeviceIdentityConflictNotice', () => {
  it('reminds once per conflict and withdraws the reminder when the conflict ends', async () => {
    render(<MemoryRouter><DeviceIdentityConflictNotice /></MemoryRouter>);
    await waitFor(() => expect(push).not.toBeNull());
    expect(toast.warning).not.toHaveBeenCalled();

    act(() => push!({ conflict }));
    act(() => push!({ conflict: { ...conflict } }));
    expect(toast.warning).toHaveBeenCalledTimes(1);
    expect(toast.warning.mock.calls[0]?.[1]).toMatchObject({ duration: 0, title: 'settings.devices.identityConflict.toastTitle:A-AAA-14' });

    act(() => push!({ conflict: null }));
    expect(toast.dismiss).toHaveBeenCalledWith('conflict-toast');
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemoteTerminalSetting } from '../RemoteTerminalSetting';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
});

describe('RemoteTerminalSetting', () => {
  it('hydrates state, toggles via IPC, syncs external push, and reports save errors', async () => {
    let listener: ((payload: { remoteTerminalEnabled: boolean }) => void) | undefined;
    const getState = vi.fn(async () => ({
      remoteControlEnabled: true,
      remoteTerminalEnabled: false,
      keepAwake: false,
    }));
    const setRemoteTerminalEnabled = vi
      .fn<(next: boolean) => Promise<{ remoteTerminalEnabled: boolean }>>()
      .mockResolvedValueOnce({ remoteTerminalEnabled: true })
      .mockRejectedValueOnce(new Error('disk full'));
    const onRemoteTerminalEnabledChanged = vi.fn((cb: (payload: { remoteTerminalEnabled: boolean }) => void) => {
      listener = cb;
      return () => {
        listener = undefined;
      };
    });

    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          getState,
          setRemoteTerminalEnabled,
          onRemoteTerminalEnabledChanged,
        },
      },
    });

    render(<RemoteTerminalSetting />);
    await act(async () => {});

    const toggle = screen.getByRole('switch', { name: 'remoteTerminal.allow' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await act(async () => {});
    expect(setRemoteTerminalEnabled).toHaveBeenCalledWith(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    act(() => {
      listener?.({ remoteTerminalEnabled: false });
    });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await act(async () => {});
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('alert').textContent).toBe('remoteTerminal.saveError');
  });

  it('unlocks switch when IPC broadcasts state change before resolving', async () => {
    let listener: ((payload: { remoteTerminalEnabled: boolean }) => void) | undefined;
    const setRemoteTerminalEnabled = vi.fn(async (next: boolean) => {
      listener?.({ remoteTerminalEnabled: next });
      return { remoteTerminalEnabled: next };
    });

    Object.assign(window, {
      electronAPI: {
        deviceLink: {
          getState: vi.fn(async () => ({
            remoteControlEnabled: true,
            remoteTerminalEnabled: false,
            keepAwake: false,
          })),
          setRemoteTerminalEnabled,
          onRemoteTerminalEnabledChanged: (cb: (payload: { remoteTerminalEnabled: boolean }) => void) => {
            listener = cb;
            return () => {
              listener = undefined;
            };
          },
        },
      },
    });

    render(<RemoteTerminalSetting />);
    await act(async () => {});

    const toggle = screen.getByRole('switch', { name: 'remoteTerminal.allow' }) as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);

    fireEvent.click(toggle);
    await act(async () => {});
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(toggle.disabled).toBe(false);

    fireEvent.click(toggle);
    await act(async () => {});
    expect(setRemoteTerminalEnabled).toHaveBeenLastCalledWith(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.disabled).toBe(false);
  });
});

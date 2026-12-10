// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RemotePowerControlSetting } from '../RemotePowerControlSetting';
import { remoteControlSettings } from '../RemoteControlSection.settings-search';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

afterEach(() => {
  cleanup();
  delete (window as Partial<Window>).electronAPI;
});

function install(hostOwned = false) {
  let listener: ((payload: { remotePowerControlEnabled: boolean }) => void) | undefined;
  const setRemotePowerControlEnabled = vi.fn(async (next: boolean) => ({ remotePowerControlEnabled: next }));
  Object.assign(window, {
    electronAPI: {
      hostSettings: { hostOwned },
      deviceLink: {
        getState: vi.fn(async () => ({ remoteControlEnabled: true, remotePowerControlEnabled: false, keepAwake: false })),
        setRemotePowerControlEnabled,
        onRemotePowerControlChanged: (cb: (payload: { remotePowerControlEnabled: boolean }) => void) => {
          listener = cb;
          return () => {
            listener = undefined;
          };
        },
      },
    },
  });
  return { setRemotePowerControlEnabled, push: (enabled: boolean) => listener?.({ remotePowerControlEnabled: enabled }) };
}

describe('RemotePowerControlSetting', () => {
  it('sits at its search target, toggles through IPC and follows changes from elsewhere', async () => {
    const { setRemotePowerControlEnabled, push } = install();
    render(<RemotePowerControlSetting />);
    await act(async () => {});

    expect(document.getElementById(remoteControlSettings.remotePowerControl.targetId)).not.toBeNull();
    screen.getByText('settings.devices.remotePowerControlHint');
    const toggle = screen.getByRole('switch', { name: 'settings.devices.remotePowerControl' });
    expect(toggle.getAttribute('data-setting-id')).toBe(remoteControlSettings.remotePowerControl.id);
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await act(async () => {});
    expect(setRemotePowerControlEnabled).toHaveBeenCalledWith(true);
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    act(() => push(false));
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  });

  it('stays hidden on a managed cloud instance', async () => {
    install(true);
    render(<RemotePowerControlSetting />);
    await act(async () => {});
    expect(screen.queryByRole('switch')).toBeNull();
  });
});

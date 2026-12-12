// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SharedTaskGuestDelegationSetting } from '../SharedTaskGuestDelegationSetting';
import { sharedTasksSettings } from '@/components/settings/SharedTasks.settings-search';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

type Deferred<T> = { promise: Promise<T>; resolve(value: T): void; reject(error: unknown): void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function install(account: (command: unknown) => Promise<unknown>) {
  const spy = vi.fn(account);
  Object.assign(window, { electronAPI: { sharedTask: { account: spy } } });
  return spy;
}

const toggle = () => screen.getByRole('switch', { name: 'sharedTask.guestDelegation' });

afterEach(() => {
  cleanup();
  delete (window as Partial<Window>).electronAPI;
});

describe('SharedTaskGuestDelegationSetting', () => {
  it('stays off and locked until the saved value arrives, then shows it at its search target', async () => {
    const load = deferred<unknown>();
    const account = install(() => load.promise);
    render(<SharedTaskGuestDelegationSetting />);

    expect(account).toHaveBeenCalledWith({ action: 'settings' });
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().hasAttribute('disabled')).toBe(true);

    await act(async () => load.resolve({ guestDelegation: true }));

    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().hasAttribute('disabled')).toBe(false);
    expect(toggle().getAttribute('data-setting-id')).toBe(sharedTasksSettings.guestDelegation.id);
    expect(document.getElementById(sharedTasksSettings.guestDelegation.targetId)).not.toBeNull();
    const hint = screen.getByText('sharedTask.guestDelegationHint');
    expect(toggle().getAttribute('aria-describedby')).toBe(hint.id);
  });

  it('saves through IPC, locks while saving and shows the value the main process returns', async () => {
    const save = deferred<unknown>();
    const account = install(async (command) =>
      (command as { guestDelegation?: boolean }).guestDelegation === undefined ? { guestDelegation: false } : save.promise);
    render(<SharedTaskGuestDelegationSetting />);
    await act(async () => {});

    fireEvent.click(toggle());
    fireEvent.click(toggle());

    expect(account).toHaveBeenLastCalledWith({ action: 'settings', guestDelegation: true });
    expect(account.mock.calls.filter(([command]) => (command as { guestDelegation?: boolean }).guestDelegation !== undefined)).toHaveLength(1);
    expect(toggle().hasAttribute('disabled')).toBe(true);
    expect(toggle().getAttribute('aria-checked')).toBe('false');

    await act(async () => save.resolve({ guestDelegation: true }));

    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().hasAttribute('disabled')).toBe(false);
  });

  it('keeps the previous value and reports a failed save', async () => {
    install(async (command) => {
      if ((command as { guestDelegation?: boolean }).guestDelegation === undefined) return { guestDelegation: true };
      throw new Error('disk full');
    });
    render(<SharedTaskGuestDelegationSetting />);
    await act(async () => {});

    await act(async () => {
      fireEvent.click(toggle());
    });

    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().hasAttribute('disabled')).toBe(false);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('sharedTask.guestDelegationSaveError');
    expect(toggle().getAttribute('aria-describedby')?.split(' ')).toHaveLength(2);
  });

  it('reports a failed load without claiming the switch is off, and retries on request', async () => {
    let attempts = 0;
    install(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('offline');
      return { guestDelegation: true };
    });
    render(<SharedTaskGuestDelegationSetting />);
    await act(async () => {});

    expect(screen.getByRole('alert').textContent).toContain('sharedTask.guestDelegationLoadError');
    expect(screen.queryByText('sharedTask.guestDelegationSaveError')).toBeNull();
    expect(toggle().hasAttribute('disabled')).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'sharedTask.retryAction' }));
    });

    expect(screen.queryByRole('alert')).toBeNull();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().hasAttribute('disabled')).toBe(false);
  });

  it('renders nothing without the shared task bridge', () => {
    Object.assign(window, { electronAPI: {} });
    const { container } = render(<SharedTaskGuestDelegationSetting />);
    expect(container.innerHTML).toBe('');
  });
});

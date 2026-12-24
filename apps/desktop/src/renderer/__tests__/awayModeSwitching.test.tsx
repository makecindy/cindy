// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AwayFromComputerSection } from '@/components/settings/AwayFromComputerSection';
import type { AwayGuardState } from '../../shared/awayGuard';
import type { KeepAwakePowerSource } from '../../shared/deviceLinkIpc';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/components/settings/AwayGuardShortcutRow', () => ({
  AwayGuardShortcutRow: () => null,
  useAwayGuardShortcutAvailable: () => false,
}));

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function installApi(platform: 'darwin' | 'linux', initiallyEnabled = false, hasBattery = false) {
  let enabled = initiallyEnabled;
  let appearance: AwayGuardState['appearance'] = 'default';
  let keepAwake = false;
  let keepAwakeOnBattery = false;
  const state = (): AwayGuardState => ({ available: true, enabled, delaySeconds: null, appearance, permission: 'granted' });
  const privacyGate = deferred();
  const awakeGate = deferred();
  const setAwayGuardEnabled = vi.fn(async (next: boolean) => {
    await privacyGate.promise;
    enabled = next;
    return state();
  });
  const setAwayGuardAppearance = vi.fn(async (next: AwayGuardState['appearance']) => {
    appearance = next;
    return state();
  });
  const setKeepAwake = vi.fn(async (next: boolean, source?: KeepAwakePowerSource) => {
    await awakeGate.promise;
    if (source === 'battery') keepAwakeOnBattery = next;
    else keepAwake = next;
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform,
      windowBehavior: {
        getAwayGuardState: vi.fn(async () => state()),
        setAwayGuardEnabled,
        setAwayGuardAppearance,
      },
      deviceLink: {
        getState: vi.fn(async () => ({ keepAwake, keepAwakeOnBattery, hasBattery })),
        setKeepAwake,
        onKeepAwakeChanged: () => () => {},
      },
    } as unknown as Window['electronAPI'],
  });
  return { privacyGate, awakeGate, setAwayGuardEnabled, setAwayGuardAppearance, setKeepAwake, state, keepAwake: () => keepAwake };
}

function options() {
  return within(screen.getByRole('radiogroup', { name: 'settings.awayFromComputer.title' })).getAllByRole('radio') as HTMLButtonElement[];
}

async function renderReady() {
  render(<AwayFromComputerSection />);
  await waitFor(() => expect(options()).toHaveLength(3));
}

afterEach(() => {
  cleanup();
  delete (window as Partial<Window>).electronAPI;
});

function batterySwitch() {
  return screen.getByRole('switch', { name: 'settings.awayFromComputer.keepAwakeOnBattery' });
}

it('saves AC and battery preferences independently on a computer with a battery', async () => {
  const api = installApi('darwin', false, true);
  await renderReady();
  await act(async () => api.awakeGate.resolve());
  fireEvent.click(batterySwitch());
  await waitFor(() => expect(batterySwitch().getAttribute('aria-checked')).toBe('true'));
  expect(options()[0].getAttribute('aria-checked')).toBe('true');
  fireEvent.click(options()[1]);
  await waitFor(() => expect(options()[1].getAttribute('aria-checked')).toBe('true'));
  expect(batterySwitch().getAttribute('aria-checked')).toBe('true');
  expect(api.setKeepAwake.mock.calls).toEqual([[true, 'battery'], [true, 'ac']]);
});

it('shows that the privacy screen keeps a battery-powered computer awake without changing the battery preference', async () => {
  const api = installApi('darwin', true, true);
  await renderReady();
  expect(batterySwitch().getAttribute('aria-checked')).toBe('true');
  expect(batterySwitch().hasAttribute('disabled')).toBe(true);
  fireEvent.click(options()[0]);
  await act(async () => api.privacyGate.resolve());
  expect(batterySwitch().getAttribute('aria-checked')).toBe('false');
  expect(batterySwitch().hasAttribute('disabled')).toBe(false);
  expect(api.setKeepAwake).not.toHaveBeenCalled();
});

it('hides the battery switch when the system reports no battery capability', async () => {
  installApi('linux');
  await renderReady();
  expect(screen.queryByRole('switch', { name: 'settings.awayFromComputer.keepAwakeOnBattery' })).toBeNull();
});

it('saves the privacy screen appearance and switches back to the default screen', async () => {
  const api = installApi('darwin', true);
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const black = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.black' });
  const standard = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.default' });
  expect(standard.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(black);
  await waitFor(() => expect(black.getAttribute('aria-checked')).toBe('true'));
  expect(api.setAwayGuardAppearance.mock.calls).toEqual([['black']]);
  expect(api.state().appearance).toBe('black');
  fireEvent.click(standard);
  await waitFor(() => expect(standard.getAttribute('aria-checked')).toBe('true'));
  expect(api.setAwayGuardAppearance.mock.calls).toEqual([['black'], ['default']]);
  expect(api.state().appearance).toBe('default');
});

describe.each(['darwin', 'linux'] as const)('away mode switching on %s', (platform) => {
  it('restores radio focus after a pending save for consecutive keyboard choices', async () => {
    const api = installApi(platform);
    await renderReady();
    options()[0].focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(api.setKeepAwake).toHaveBeenCalledWith(true);
    options()[1].blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => api.awakeGate.resolve());
    expect(document.activeElement).toBe(options()[1]);
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    expect(api.setAwayGuardEnabled).toHaveBeenCalledWith(true);
    options()[2].blur();
    await act(async () => api.privacyGate.resolve());
    expect(document.activeElement).toBe(options()[2]);
    expect(options()[2].getAttribute('aria-checked')).toBe('true');
  });

  it('blocks conflicting clicks and arrow navigation until privacy enable finishes, then allows switching', async () => {
    const api = installApi(platform);
    await renderReady();
    fireEvent.click(options()[2]);
    expect(api.setAwayGuardEnabled).toHaveBeenCalledWith(true);
    expect(options().every((option) => option.disabled)).toBe(true);
    fireEvent.click(options()[1]);
    fireEvent.keyDown(screen.getByRole('radiogroup'), { key: 'ArrowDown' });
    expect(api.setKeepAwake).not.toHaveBeenCalled();
    await act(async () => api.privacyGate.resolve());
    expect(options()[2].getAttribute('aria-checked')).toBe('true');
    expect(options().every((option) => !option.disabled)).toBe(true);
    await act(async () => api.awakeGate.resolve());
    fireEvent.click(options()[1]);
    await waitFor(() => expect(options()[1].getAttribute('aria-checked')).toBe('true'));
    expect(api.state().enabled).toBe(false);
    expect(api.keepAwake()).toBe(true);
    expect(api.setAwayGuardEnabled.mock.calls).toEqual([[true], [false]]);
  });

  it('does not take focus back after the user moves to another control during a save', async () => {
    const api = installApi(platform);
    render(<><AwayFromComputerSection /><button>Other control</button></>);
    await waitFor(() => expect(options()).toHaveLength(3));
    options()[0].focus();
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
    const other = screen.getByRole('button', { name: 'Other control' });
    other.focus();
    await act(async () => api.awakeGate.resolve());
    expect(document.activeElement).toBe(other);
    expect(options()[1].getAttribute('aria-checked')).toBe('true');
  });

  it('locks the whole transition while keep-awake saves before privacy is disabled', async () => {
    const api = installApi(platform, true);
    await renderReady();
    fireEvent.click(options()[1]);
    expect(api.setKeepAwake).toHaveBeenCalledWith(true);
    expect(options().every((option) => option.disabled)).toBe(true);
    fireEvent.click(options()[0]);
    expect(api.setKeepAwake).toHaveBeenCalledTimes(1);
    expect(api.setAwayGuardEnabled).not.toHaveBeenCalled();
    await act(async () => api.awakeGate.resolve());
    expect(api.setAwayGuardEnabled).toHaveBeenCalledWith(false);
    expect(options().every((option) => option.disabled)).toBe(true);
    await act(async () => api.privacyGate.resolve());
    expect(options()[1].getAttribute('aria-checked')).toBe('true');
    expect(options().every((option) => !option.disabled)).toBe(true);
    fireEvent.click(options()[0]);
    await waitFor(() => expect(options()[0].getAttribute('aria-checked')).toBe('true'));
    expect(api.keepAwake()).toBe(false);
    expect(api.state().enabled).toBe(false);
  });

  it('unlocks after privacy saving fails and permits a later awake choice', async () => {
    const api = installApi(platform);
    await renderReady();
    fireEvent.click(options()[2]);
    expect(options().every((option) => option.disabled)).toBe(true);
    await act(async () => api.privacyGate.reject(new Error('isolated save failure')));
    expect(options().every((option) => !option.disabled)).toBe(true);
    expect(options()[0].getAttribute('aria-checked')).toBe('true');
    await act(async () => api.awakeGate.resolve());
    fireEvent.click(options()[1]);
    await waitFor(() => expect(options()[1].getAttribute('aria-checked')).toBe('true'));
    expect(api.keepAwake()).toBe(true);
    expect(api.state().enabled).toBe(false);
  });

  it('keeps privacy enabled and unlocks after keep-awake saving fails', async () => {
    const api = installApi(platform, true);
    await renderReady();
    fireEvent.click(options()[1]);
    expect(options().every((option) => option.disabled)).toBe(true);
    await act(async () => api.awakeGate.reject(new Error('isolated awake failure')));
    expect(options().every((option) => !option.disabled)).toBe(true);
    expect(options()[2].getAttribute('aria-checked')).toBe('true');
    expect(api.setAwayGuardEnabled).not.toHaveBeenCalled();
    expect(api.state().enabled).toBe(true);
  });
});

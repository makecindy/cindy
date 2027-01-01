// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AwayFromComputerSection } from '@/components/settings/AwayFromComputerSection';
import { toast } from '@/lib/toast';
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
  let customImageDataUrl: string | undefined;
  let keepAwake = false;
  let keepAwakeOnBattery = false;
  const state = (): AwayGuardState => ({
    available: true,
    enabled,
    delaySeconds: null,
    appearance,
    permission: 'granted',
    ...(customImageDataUrl ? { customImageDataUrl } : {}),
  });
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
  const chooseAwayGuardCustomImage = vi.fn(async () => {
    customImageDataUrl = 'data:image/webp;base64,AAAA';
    appearance = 'custom';
    return state();
  });
  const clearAwayGuardCustomImage = vi.fn(async () => {
    customImageDataUrl = undefined;
    appearance = 'default';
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
        chooseAwayGuardCustomImage,
        clearAwayGuardCustomImage,
      },
      deviceLink: {
        getState: vi.fn(async () => ({ keepAwake, keepAwakeOnBattery, hasBattery })),
        setKeepAwake,
        onKeepAwakeChanged: () => () => {},
      },
    } as unknown as Window['electronAPI'],
  });
  return {
    privacyGate,
    awakeGate,
    setAwayGuardEnabled,
    setAwayGuardAppearance,
    chooseAwayGuardCustomImage,
    clearAwayGuardCustomImage,
    setKeepAwake,
    state,
    setCustomImage: (dataUrl: string, nextAppearance: AwayGuardState['appearance']) => {
      customImageDataUrl = dataUrl;
      appearance = nextAppearance;
    },
    keepAwake: () => keepAwake,
  };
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

it('opens the image picker for the custom appearance, previews the chosen image, and clears it back to default', async () => {
  const api = installApi('darwin', true);
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const custom = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.custom' });
  expect(custom.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(custom);
  await waitFor(() => expect(api.chooseAwayGuardCustomImage).toHaveBeenCalledOnce());
  expect(api.setAwayGuardAppearance).not.toHaveBeenCalled();
  await waitFor(() => expect(custom.getAttribute('aria-checked')).toBe('true'));
  const preview = screen.getByRole('img', { name: 'settings.windowBehavior.awayGuard.appearance.customPreview' }) as HTMLImageElement;
  expect(preview.getAttribute('src')).toBe('data:image/webp;base64,AAAA');

  fireEvent.click(screen.getByRole('button', { name: 'settings.windowBehavior.awayGuard.appearance.change' }));
  await waitFor(() => expect(api.chooseAwayGuardCustomImage).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: 'settings.windowBehavior.awayGuard.appearance.clear' }));
  await waitFor(() => expect(api.clearAwayGuardCustomImage).toHaveBeenCalledOnce());
  await waitFor(() => expect(
    screen.queryByRole('img', { name: 'settings.windowBehavior.awayGuard.appearance.customPreview' }),
  ).toBeNull());
  const standard = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.default' });
  expect(standard.getAttribute('aria-checked')).toBe('true');
});

it('returns to a remembered custom image without reopening the picker', async () => {
  const api = installApi('darwin', true);
  api.setCustomImage('data:image/webp;base64,BBBB', 'default');
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const custom = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.custom' });
  fireEvent.click(custom);
  await waitFor(() => expect(api.setAwayGuardAppearance.mock.calls).toEqual([['custom']]));
  expect(api.chooseAwayGuardCustomImage).not.toHaveBeenCalled();
  await waitFor(() => expect(custom.getAttribute('aria-checked')).toBe('true'));
  expect(
    screen.getByRole('img', { name: 'settings.windowBehavior.awayGuard.appearance.customPreview' }).getAttribute('src'),
  ).toBe('data:image/webp;base64,BBBB');
});

it('opens the image picker and keeps the current appearance when a cached custom image is no longer available', async () => {
  const api = installApi('darwin', true);
  api.setCustomImage('data:image/webp;base64,STALE', 'black');
  api.setAwayGuardAppearance.mockResolvedValueOnce({
    available: true,
    enabled: true,
    delaySeconds: null,
    appearance: 'black',
    permission: 'granted',
  });
  api.chooseAwayGuardCustomImage.mockResolvedValueOnce({
    available: true,
    enabled: true,
    delaySeconds: null,
    appearance: 'black',
    permission: 'granted',
  });
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const custom = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.custom' });
  const black = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.black' });
  fireEvent.click(custom);
  await waitFor(() => expect(api.chooseAwayGuardCustomImage).toHaveBeenCalledOnce());
  expect(api.setAwayGuardAppearance).toHaveBeenCalledWith('custom');
  await waitFor(() => expect(black.getAttribute('aria-checked')).toBe('true'));
  expect(custom.getAttribute('aria-checked')).toBe('false');
});

it.each(['older save', 'window focus'])('opens the picker once if %s refreshes during the latest custom choice', async (trigger) => {
  const api = installApi('darwin', true);
  api.setCustomImage('data:image/webp;base64,STALE', 'black');
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const [standard, , custom] = within(control).getAllByRole('radio');
  const first = deferred();
  const last = deferred();
  api.setCustomImage('', trigger === 'older save' ? 'default' : 'black');
  const missing = api.state();
  const stale = deferred();
  api.setAwayGuardAppearance.mockImplementationOnce(async () => {
    await stale.promise;
    return missing;
  });
  fireEvent.click(custom);
  if (trigger === 'older save') {
    api.setAwayGuardAppearance.mockImplementationOnce(async () => {
      await first.promise;
      return api.state();
    });
    fireEvent.click(standard);
  }
  api.setAwayGuardAppearance.mockImplementationOnce(async () => {
    await last.promise;
    return api.state();
  });
  fireEvent.click(custom);
  expect(api.setAwayGuardAppearance).toHaveBeenLastCalledWith('custom');
  await act(async () => {
    if (trigger === 'older save') first.resolve();
    else fireEvent.focus(window);
  });
  expect(api.chooseAwayGuardCustomImage).not.toHaveBeenCalled();
  await act(async () => last.resolve());
  expect(api.chooseAwayGuardCustomImage).toHaveBeenCalledTimes(1);
  await act(async () => stale.resolve());
  expect(api.chooseAwayGuardCustomImage).toHaveBeenCalledTimes(1);
  expect(custom.getAttribute('aria-checked')).toBe('true');
});

it('keeps the later keyboard appearance choice when switching back before custom finishes', async () => {
  const api = installApi('darwin', true);
  api.setCustomImage('data:image/webp;base64,STALE', 'black');
  let resolveCustom!: (value: AwayGuardState) => void;
  api.setAwayGuardAppearance.mockImplementationOnce(
    () => new Promise<AwayGuardState>((resolve) => { resolveCustom = resolve; }),
  );
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const black = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.black' });
  const custom = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.custom' });
  black.focus();
  fireEvent.keyDown(black, { key: 'End' });
  expect(document.activeElement).toBe(custom);
  expect(api.setAwayGuardAppearance.mock.calls).toEqual([['custom']]);

  fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
  expect(document.activeElement).toBe(black);
  expect(api.setAwayGuardAppearance.mock.calls).toEqual([['custom'], ['black']]);

  await act(async () => {
    resolveCustom({
      available: true,
      enabled: true,
      delaySeconds: null,
      appearance: 'custom',
      permission: 'granted',
      customImageDataUrl: 'data:image/webp;base64,STALE',
    });
  });
  await waitFor(() => expect(black.getAttribute('aria-checked')).toBe('true'));
  expect(custom.getAttribute('aria-checked')).toBe('false');
  expect(api.state().appearance).toBe('black');
  expect(api.chooseAwayGuardCustomImage).not.toHaveBeenCalled();
});

it('does not open the image picker when a stale custom request resolves after keyboard switch back', async () => {
  const api = installApi('darwin', true);
  api.setCustomImage('data:image/webp;base64,STALE', 'black');
  let resolveCustom!: (value: AwayGuardState) => void;
  api.setAwayGuardAppearance.mockImplementationOnce(
    () => new Promise<AwayGuardState>((resolve) => { resolveCustom = resolve; }),
  );
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const black = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.black' });
  const custom = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.custom' });
  black.focus();
  fireEvent.keyDown(black, { key: 'End' });
  expect(document.activeElement).toBe(custom);
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowLeft' });
  expect(api.setAwayGuardAppearance.mock.calls).toEqual([['custom'], ['black']]);

  await act(async () => {
    resolveCustom({
      available: true,
      enabled: true,
      delaySeconds: null,
      appearance: 'black',
      permission: 'granted',
    });
  });
  await waitFor(() => expect(black.getAttribute('aria-checked')).toBe('true'));
  expect(custom.getAttribute('aria-checked')).toBe('false');
  expect(api.chooseAwayGuardCustomImage).not.toHaveBeenCalled();
});

it('reports an unusable custom image without changing the appearance', async () => {
  const api = installApi('darwin', true);
  vi.mocked(toast.error).mockClear();
  api.chooseAwayGuardCustomImage.mockRejectedValueOnce(
    Object.assign(new Error('invalid image'), { code: 'INVALID_PARAMS' }),
  );
  await renderReady();
  const control = screen.getByRole('radiogroup', { name: 'settings.windowBehavior.awayGuard.appearance.label' });
  const custom = within(control).getByRole('radio', { name: 'settings.windowBehavior.awayGuard.appearance.custom' });
  fireEvent.click(custom);
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(
    'settings.windowBehavior.awayGuard.appearance.customImageInvalid',
  ));
  expect(api.setAwayGuardAppearance).not.toHaveBeenCalled();
  expect(within(control).getByRole('radio', {
    name: 'settings.windowBehavior.awayGuard.appearance.default',
  }).getAttribute('aria-checked')).toBe('true');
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

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PluginFileOpenerSwitch } from '../features/plugin/PluginFileOpenerSwitch';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(declared = true) {
  const fileOpener = vi.fn().mockResolvedValue({ declared, enabled: true, automatic: false });
  const setFileOpener = vi.fn();
  vi.stubGlobal('electronAPI', { ghosts: { fileOpener, setFileOpener } });
  render(<PluginFileOpenerSwitch ghostId="probe" name="Probe" extensions={['.txt']} surfaceClassName="surface" />);
  return { fileOpener, setFileOpener };
}

it('does not expose an undeclared opener', async () => {
  const { fileOpener } = setup(false);
  await waitFor(() => expect(fileOpener).toHaveBeenCalledWith('probe'));
  expect(screen.queryByRole('switch')).toBeNull();
});

it('saves independent choices, locks both while saving and rolls back failures', async () => {
  const { setFileOpener } = setup();
  const manual = await screen.findByRole('switch', { name: 'settings.ghosts.detail.fileOpenerTitle' });
  const automatic = screen.getByRole('switch', { name: 'settings.ghosts.detail.fileOpenerAutomaticTitle' });
  expect(manual.getAttribute('aria-checked')).toBe('true');
  expect(automatic.getAttribute('aria-checked')).toBe('false');
  let rejectSave!: (error: Error) => void;
  setFileOpener.mockReturnValueOnce(new Promise((_, reject) => { rejectSave = reject; }));
  fireEvent.click(automatic);
  expect(setFileOpener).toHaveBeenCalledWith('probe', true, 'automatic');
  expect(automatic.getAttribute('aria-checked')).toBe('true');
  expect(manual.hasAttribute('disabled')).toBe(true);
  expect(automatic.hasAttribute('disabled')).toBe(true);
  rejectSave(new Error('write failed'));
  await waitFor(() => expect(automatic.getAttribute('aria-checked')).toBe('false'));
  setFileOpener.mockResolvedValueOnce({ declared: true, enabled: false, automatic: false });
  fireEvent.click(manual);
  await waitFor(() => expect(manual.hasAttribute('disabled')).toBe(false));
  expect(setFileOpener).toHaveBeenCalledWith('probe', false, 'manual');
  expect(manual.getAttribute('aria-checked')).toBe('false');
  expect(automatic.getAttribute('aria-checked')).toBe('false');
});

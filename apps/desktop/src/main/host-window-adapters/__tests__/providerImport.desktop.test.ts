import type { BrowserWindow } from 'electron';
import { expect, it, vi } from 'vitest';
import { installProviderImportWindow } from '../../provider-import/providerImportWindowCore.js';
import { installProviderImportDialog } from '../providerImport.desktop.js';

vi.mock('electron', () => ({}));
vi.mock('../../appSessionState.js', () => ({}));
vi.mock('../../security/trustedAppRenderer.js', () => ({}));
vi.mock('../../provider-import/providerImportWindowCore.js', () => ({ installProviderImportWindow: vi.fn() }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key + ' {{name}}' }));

it.each([
  ['replace-key', 'gemini', 'Google Gemini', undefined],
  ['replace-key', 'openai-images', 'OpenAI Images', undefined],
  ['replace-key', 'unknown', 'unknown', undefined],
  ['replace-key', 'gemini', 'Google Gemini', 'Ignored Name'],
  ['update', 'gemini', 'gemini', undefined],
  ['update', 'example-ai-08558eef', 'Example AI', 'Example AI'],
  ['create', 'example-ai-08558eef', 'Example AI', 'Example AI'],
] as const)('confirms %s for %s using %s in both the heading and detail', async (action, providerId, name, displayName) => {
  const confirm = vi.fn(async () => false);
  installProviderImportDialog(confirm);
  const services = vi.mocked(installProviderImportWindow).mock.calls.at(-1)![0];
  const window = {} as BrowserWindow;
  const signal = new AbortController().signal;
  await expect(services.approve(window, { providerId, action, ...(displayName ? { displayName } : {}) }, signal)).resolves.toBe(false);
  const message = 'settings.providers.import.action.' + action + ' ' + name;
  expect(confirm).toHaveBeenCalledWith(window, expect.objectContaining({ title: message, message, detail: name }), signal);
});

// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { ProviderAccountUsageModule } from '../components/settings/ProviderAccountUsageModule';

vi.mock('react-i18next', async original => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string) => key,
  }),
}));

const openExternal = vi.fn(async () => ({ success: true }));
const read = vi.fn(async () => null);

const openDesignProvider = {
  id: 'open-design',
  name: 'Open Design',
  source: 'user',
  connected: true,
  auth: { method: 'apiKey' },
  access: { kind: 'api' },
  agents: ['codex'],
  models: {},
  routing: {
    codex: {
      upstream: 'https://amr-link.open-design.ai/v1',
      authStrategy: 'api-key-header',
      catalogPresetId: 'open-design',
    },
  },
} as unknown as ProviderView;

beforeEach(() => {
  openExternal.mockClear();
  read.mockClear();
  Object.assign(window, {
    electronAPI: {
      maker: { fetchProviderAccountUsage: read, onProvidersChanged: () => () => {} },
      openExternal,
    },
  });
});

afterEach(() => {
  cleanup();
});

it('shows a console usage link for Open Design when no quota card is supported', async () => {
  render(<ProviderAccountUsageModule provider={openDesignProvider} />);
  const button = await screen.findByRole('button', { name: 'providerAccountUsage.openDesign.usage' });
  expect(button).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://open-design.ai/cloud/dashboard');
});

it('still returns nothing for unrelated providers without a usage card', () => {
  const custom = {
    ...openDesignProvider,
    id: 'custom-gateway',
    routing: { codex: { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header' } },
  } as unknown as ProviderView;
  const view = render(<ProviderAccountUsageModule provider={custom} />);
  expect(view.container.textContent).toBe('');
  expect(read).not.toHaveBeenCalled();
});

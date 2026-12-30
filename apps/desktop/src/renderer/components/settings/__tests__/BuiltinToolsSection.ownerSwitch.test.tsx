// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { BuiltinToolsSection } from '../BuiltinToolsSection';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('react-i18next', () => {
  const t = (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key;
  const value = { t };
  return { useTranslation: () => value };
});
vi.mock('@/lib/recentWorkdirsStore', () => {
  const entries: never[] = [];
  return { recentWorkdirsStore: { subscribe: () => () => {}, get: () => entries, ensure: async () => {} } };
});
vi.mock('../BuiltinToolsSection.settings-search', () => ({
  builtinToolsSettings: { title: { targetId: 'builtin-tools', titleKey: 'title', descriptionKey: 'description' } },
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../DefaultOverrideControls', () => ({ DefaultOverrideControls: () => null }));

const plugin = (id: string) => ({
  id, name: id, description: `${id} description`, effectiveEnabled: true, source: 'builtin' as const,
  essential: false, productDefaultEnabled: true,
});

beforeEach(() => { __testing.reset(); });
afterEach(cleanup);

it('replaces the previous owner plugin list without remounting when the data owner changes', async () => {
  const list = vi.fn()
    .mockResolvedValueOnce([plugin('owner-a-plugin')])
    .mockResolvedValueOnce([plugin('owner-b-plugin')]);
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { plugins: { list } } } });
  setDataOwnerGeneration('owner-a', 1);
  render(<BuiltinToolsSection />);
  await screen.findByText('owner-a-plugin');

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(screen.queryByText('owner-a-plugin')).toBeNull());
  await screen.findByText('owner-b-plugin');
  expect(list).toHaveBeenCalledTimes(2);
});

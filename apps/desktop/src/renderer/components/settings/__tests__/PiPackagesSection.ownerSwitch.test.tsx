// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { PiPackagesSection } from '../PiPackagesSection';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { PiPackageView } from '../../../../shared/piPackages';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/components/ui/switch', () => ({
  Switch: (props: { checked: boolean; ['aria-label']?: string }) => (
    <button role="switch" aria-checked={props.checked} aria-label={props['aria-label']} />
  ),
}));

const pkg = (name: string): PiPackageView => ({
  source: `npm:${name}`,
  name,
  version: '1.0.0',
  enabled: true,
  resources: [{ kind: 'extension', name: `extensions/${name}.ts`, compatibility: 'supported' }],
});

beforeEach(() => { __testing.reset(); });
afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

it('drops the previous owner packages and refetches without remounting when the data owner changes', async () => {
  const listPiPackages = vi.fn()
    .mockResolvedValueOnce({ available: true, packages: [pkg('owner-a-ext')] })
    .mockResolvedValueOnce({ available: true, packages: [pkg('owner-b-ext')] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
    listPiPackages, mutatePiPackage: vi.fn(), onPiPackagesChanged: () => () => {},
  } } });
  setDataOwnerGeneration('owner-a', 1);
  render(<PiPackagesSection />);
  await screen.findByText('owner-a-ext');

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(screen.queryByText('owner-a-ext')).toBeNull());
  await screen.findByText('owner-b-ext');
  expect(listPiPackages).toHaveBeenCalledTimes(2);
});

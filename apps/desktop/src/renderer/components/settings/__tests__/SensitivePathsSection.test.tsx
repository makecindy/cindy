// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import type { SensitivePathsWire } from '../../../../shared/sensitivePaths';
import { SensitivePathsSection } from '../SensitivePathsSection';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

it('hides the empty state while loading and on read failure, and disables controls when unreadable', async () => {
  const pending = Promise.withResolvers<SensitivePathsWire>();
  Object.assign(window, {
    electronAPI: {
      maker: {
        sensitivePathsGet: () => pending.promise,
        sensitivePathsAdd: vi.fn(),
        sensitivePathsRemove: vi.fn(),
      },
    },
  });
  render(<SensitivePathsSection />);
  expect(screen.queryByText('settings.sensitivePaths.empty')).toBeNull();
  await act(async () => {
    pending.resolve({ patterns: ['**/secrets/**'], unreadable: true, maxPatterns: 100, maxPatternLength: 512 });
  });
  expect(await screen.findByText('settings.sensitivePaths.unreadable')).toBeTruthy();
  expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'settings.sensitivePaths.add' }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole('button', { name: 'settings.sensitivePaths.removeAria' }) as HTMLButtonElement).disabled).toBe(true);
});

it('shows loadFailed without rendering an empty list when reading settings fails', async () => {
  Object.assign(window, {
    electronAPI: {
      maker: {
        sensitivePathsGet: () => Promise.reject(new Error('boom')),
        sensitivePathsAdd: vi.fn(),
        sensitivePathsRemove: vi.fn(),
      },
    },
  });
  render(<SensitivePathsSection />);
  expect(await screen.findByText('settings.sensitivePaths.loadFailed')).toBeTruthy();
  expect(screen.queryByText('settings.sensitivePaths.empty')).toBeNull();
});

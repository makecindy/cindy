// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import { FloatingUpdateBanner, UpdateBanner } from '@/components/sidebar/UpdateBanner';
import {
  isUpdateBannerPinnedFor,
  requestUpdateBannerReveal,
  resetUpdateBannerDismissStoreForTests,
} from '@/hooks/useUpdateBannerDismiss';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useLocale', () => ({
  useLocale: () => ({ effectiveLocale: 'en' }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

afterEach(() => {
  cleanup();
  resetUpdateBannerDismissStoreForTests();
  vi.unstubAllGlobals();
});

it.each([
  ['updater_spawn_failed', 'splash.spawnFailed.title'],
  ['translocated', 'update.translocated.title'],
])('keeps the settings dialog mounted after %s without pinning another version', async (errorCode, title) => {
  const listeners = new Set<(payload: UpdateStatusPayload) => void>();
  const relaunchToUpdate = vi.fn();
  vi.stubGlobal('electronAPI', {
    getUpdateStatus: async () => ({ status: 'ready', version: '1.2.3' }),
    onUpdateStatus(listener: (payload: UpdateStatusPayload) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    anyActivityBlockingRelaunch: async () => false,
    relaunchToUpdate,
  });
  const emit = (payload: UpdateStatusPayload) => act(() => {
    listeners.forEach(listener => listener(payload));
  });

  render(<FloatingUpdateBanner enabled ownsPrerequisiteDialogs />);
  act(() => { requestUpdateBannerReveal(); });
  const restart = { name: 'update.banner.ariaExpanded' };
  fireEvent.click(await screen.findByRole('button', restart));
  await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledOnce());
  emit({ status: 'error', errorCode });
  expect(await screen.findByText(title)).toBeTruthy();
  expect(isUpdateBannerPinnedFor('1.2.3')).toBe(false);

  emit({ status: 'ready', version: '1.2.4' });
  expect(screen.queryByText(title)).toBeNull();
  expect(screen.queryByRole('button', restart)).toBeNull();
  render(<UpdateBanner isCollapsed={false} />);
  emit({ status: 'error', errorCode });
  expect(await screen.findByText(title)).toBeTruthy();
});

it.each([
  ['updater_spawn_failed', 'splash.spawnFailed.title'],
  ['translocated', 'update.translocated.title'],
])('keeps the settings dialog mounted after superseding then %s', async (errorCode, title) => {
  const listeners = new Set<(payload: UpdateStatusPayload) => void>();
  const relaunchToUpdate = vi.fn();
  vi.stubGlobal('electronAPI', {
    getUpdateStatus: async () => ({ status: 'ready', version: '1.2.3' }),
    onUpdateStatus(listener: (payload: UpdateStatusPayload) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    anyActivityBlockingRelaunch: async () => false,
    relaunchToUpdate,
  });
  const emit = (payload: UpdateStatusPayload) => act(() => {
    listeners.forEach(listener => listener(payload));
  });

  render(<FloatingUpdateBanner enabled ownsPrerequisiteDialogs />);
  act(() => { requestUpdateBannerReveal(); });
  const restart = { name: 'update.banner.ariaExpanded' };
  fireEvent.click(await screen.findByRole('button', restart));
  await waitFor(() => expect(relaunchToUpdate).toHaveBeenCalledOnce());
  emit({ status: 'superseding', version: '1.2.3', downloadingVersion: '1.2.4' });
  emit({ status: 'error', errorCode });
  expect(await screen.findByText(title)).toBeTruthy();
  expect(isUpdateBannerPinnedFor('1.2.3')).toBe(false);

  emit({ status: 'ready', version: '1.2.4' });
  expect(screen.queryByText(title)).toBeNull();
  expect(screen.queryByRole('button', restart)).toBeNull();
});

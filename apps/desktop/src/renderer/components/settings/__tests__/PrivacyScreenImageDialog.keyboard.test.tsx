// @vitest-environment jsdom

import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { PrivacyScreenImageDialog } from '../PrivacyScreenImageDialog';
import type { AwayGuardState } from '../../../../shared/awayGuard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useWallpaperAsset', () => ({
  useWallpaperAsset: (id: string, _kind: string, enabled: boolean) => ({
    url: enabled && id !== 'none' ? 'ready' : null,
    loading: false,
    failed: false,
    loaded: 1,
    total: 1,
    retry: () => {},
    reset: () => {},
  }),
}));

const state: AwayGuardState = {
  available: true,
  enabled: true,
  delaySeconds: 60,
  permission: 'granted',
  image: { kind: 'default' },
};

describe('privacy screen image picker', () => {
  it('keeps one tab stop and moves selection with arrow keys', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn(async () => {});
    render(
      <PrivacyScreenImageDialog
        open
        onOpenChange={() => {}}
        state={state}
        onSelect={onSelect}
        onImport={async () => {}}
      />,
    );
    const radios = screen.getAllByRole('radio');
    expect(radios.map((radio) => radio.tabIndex)).toEqual(
      radios.map((_, index) => (index === 0 ? 0 : -1)),
    );

    radios[0]!.focus();
    await user.keyboard('{ArrowRight}');
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith({
      kind: 'wallpaper',
      id: 'cindy-whisper',
    }));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect((screen.getAllByRole('radio')[1] as HTMLButtonElement).disabled).toBe(false);
    expect(document.activeElement).toBe(screen.getAllByRole('radio')[1]);

    await user.keyboard('{End}');
    expect(document.activeElement).toBe(screen.getAllByRole('radio').at(-1));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });
});

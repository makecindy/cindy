// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DEFAULT_APPEARANCE_SETTINGS, type AppearanceSettings } from '../../../../shared/appearanceSettings';
import { applyMotionPreference } from '@/lib/motionPreference';

const mocks = vi.hoisted(() => ({
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: mocks.toastError },
}));

vi.mock('@/components/ui/select', () => ({
  Select: ({
    label,
    value,
    options,
    onValueChange,
    'data-setting-id': settingId,
  }: {
    label: string;
    value: string;
    options?: ReadonlyArray<{ value: string; label: string }>;
    onValueChange: (value: string) => void;
    'data-setting-id'?: string;
  }) => (
    <select
      aria-label={label}
      data-setting-id={settingId}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {(options ?? []).map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));

import { StreamFadeSection } from '../StreamFadeSection';

describe('StreamFadeSection interface motion preference', () => {
  let saved: AppearanceSettings;

  beforeEach(() => {
    mocks.toastError.mockReset();
    saved = { ...DEFAULT_APPEARANCE_SETTINGS };
    applyMotionPreference('system');
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    applyMotionPreference('system');
    delete (window as { electronAPI?: unknown }).electronAPI;
    vi.unstubAllGlobals();
  });

  it('persists motionPreference changes and updates the document attribute immediately', async () => {
    const setPatch = vi.fn(async (patch: Partial<AppearanceSettings>) => {
      saved = { ...saved, ...patch };
      return saved;
    });
    (window as { electronAPI?: unknown }).electronAPI = {
      appearanceSettings: {
        getSync: () => saved,
        setPatch,
      },
    };

    render(<StreamFadeSection />);
    const select = screen.getByLabelText('settings.streamFade.motionPreference.aria') as HTMLSelectElement;
    expect(select.value).toBe('system');

    fireEvent.change(select, { target: { value: 'always' } });

    expect(document.documentElement.dataset.motionPreference).toBe('always');
    await waitFor(() => {
      expect(setPatch).toHaveBeenCalledWith({ motionPreference: 'always' });
    });
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('reverts motionPreference and shows an error toast when saving fails', async () => {
    const setPatch = vi.fn(async () => {
      throw new Error('disk full');
    });
    (window as { electronAPI?: unknown }).electronAPI = {
      appearanceSettings: {
        getSync: () => saved,
        setPatch,
      },
    };

    render(<StreamFadeSection />);
    const select = screen.getByLabelText('settings.streamFade.motionPreference.aria') as HTMLSelectElement;

    fireEvent.change(select, { target: { value: 'always' } });

    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledWith('settings.streamFade.motionPreference.saveFailed');
    });
    expect(document.documentElement.dataset.motionPreference).toBeUndefined();
    expect(select.value).toBe('system');
  });
});

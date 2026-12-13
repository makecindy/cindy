// @vitest-environment jsdom

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetLimitedAppearancePreferenceForTests } from '@/hooks/useLimitedAppearancePreference';

import { SendButton } from '../SendButton';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

describe('SendButton holiday click feedback', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date(2026, 11, 20, 12) });
    localStorage.clear();
    _resetLimitedAppearancePreferenceForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    _resetLimitedAppearancePreferenceForTests();
  });

  it('lets the cookie finish snapping after the send button turns into stop', () => {
    const { rerender } = render(<SendButton disabled={false} onClick={() => {}} />);
    const button = screen.getByRole('button');
    fireEvent.click(button);
    expect(button.hasAttribute('data-cookie-broken')).toBe(true);

    rerender(<SendButton disabled={false} onClick={() => {}} isStreaming />);
    expect(button.hasAttribute('data-cookie-broken')).toBe(true);
    expect(button.querySelector('[data-winter-glyph="cookie"]')).not.toBeNull();
    expect(button.hasAttribute('data-winter-finishing')).toBe(true);

    act(() => { vi.advanceTimersByTime(1400); });
    expect(button.hasAttribute('data-cookie-broken')).toBe(false);
    expect(button.querySelector('.winter-send-art')).toBeNull();
    expect(button.getAttribute('data-send-action')).toBe('stop');
  });

  it('lets the star gift finish opening after the send button turns into stop', () => {
    const { rerender } = render(<SendButton disabled={false} onClick={() => {}} />);
    const button = screen.getByRole('button');
    for (let i = 0; i < 4; i += 1) {
      fireEvent.pointerEnter(button);
      if (i < 3) fireEvent.pointerLeave(button);
    }
    fireEvent.click(button);
    expect(button.querySelector('.ws-star-click')).not.toBeNull();

    rerender(<SendButton disabled={false} onClick={() => {}} isStreaming />);
    expect(button.querySelector('.ws-star-click')).not.toBeNull();

    act(() => { vi.advanceTimersByTime(1500); });
    expect(button.querySelector('.ws-star-click')).toBeNull();
    expect(button.hasAttribute('data-winter-finishing')).toBe(false);
  });

  it('drops the feedback at once when the holiday effect is turned off', () => {
    render(<SendButton disabled={false} onClick={() => {}} />);
    const button = screen.getByRole('button');
    fireEvent.click(button);
    expect(button.hasAttribute('data-cookie-broken')).toBe(true);

    act(() => {
      localStorage.setItem('appearance.limitedAppearancePreference', 'off');
      window.dispatchEvent(new StorageEvent('storage', { key: 'appearance.limitedAppearancePreference', newValue: 'off' }));
    });
    expect(button.hasAttribute('data-cookie-broken')).toBe(false);
  });
});

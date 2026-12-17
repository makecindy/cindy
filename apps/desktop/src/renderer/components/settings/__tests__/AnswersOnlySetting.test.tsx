// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setAnswersOnly, setDisplayDensity, useAnswersOnly, useDisplayDensity } from '../../chat/useAnswersOnly';
import { AnswersOnlySetting } from '../ChatLayoutSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  setDisplayDensity('standard');
});

describe('AnswersOnlySetting (display density)', () => {
  it('defaults to standard and switches through all three tiers live', () => {
    const density = renderHook(() => useDisplayDensity());
    render(<AnswersOnlySetting />);
    expect(density.result.current).toBe('standard');
    const group = screen.getByRole('radiogroup', { name: 'settings.appearance.answersOnly.label' });
    expect(group).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: 'settings.appearance.answersOnly.minimal' }));
    expect(density.result.current).toBe('minimal');
    expect(localStorage.getItem('chat.displayDensity')).toBe('minimal');
    fireEvent.click(screen.getByRole('radio', { name: 'settings.appearance.answersOnly.detailed' }));
    expect(density.result.current).toBe('detailed');
    expect(localStorage.getItem('chat.displayDensity')).toBe('detailed');
  });

  it('restores the persisted density in a later view', () => {
    const first = render(<AnswersOnlySetting />);
    fireEvent.click(screen.getByRole('radio', { name: 'settings.appearance.answersOnly.minimal' }));
    first.unmount();
    render(<AnswersOnlySetting />);
    expect(screen.getByRole('radio', { name: 'settings.appearance.answersOnly.minimal' }).getAttribute('aria-checked')).toBe('true');
  });

  it('migrates the legacy answers-only boolean to minimal', () => {
    act(() => {
      localStorage.setItem('chat.answersOnly', 'true');
      window.dispatchEvent(new StorageEvent('storage', { key: 'chat.answersOnly' }));
    });
    const { result } = renderHook(() => useDisplayDensity());
    expect(result.current).toBe('minimal');
    // Legacy boolean hook still maps minimal → true.
    expect(renderHook(() => useAnswersOnly()).result.current).toBe(true);
    act(() => setDisplayDensity('standard'));
    expect(localStorage.getItem('chat.answersOnly')).toBeNull();
  });

  it('treats a missing or legacy-off value as standard, not detailed', () => {
    const { result } = renderHook(() => useDisplayDensity());
    expect(result.current).toBe('standard');
    act(() => {
      localStorage.setItem('chat.answersOnly', 'true');
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(result.current).toBe('minimal');
    act(() => {
      localStorage.clear();
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(result.current).toBe('standard');
  });

  it('keeps the control usable when the browser blocks writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage disabled');
    });
    const { result } = renderHook(() => useDisplayDensity());
    act(() => setDisplayDensity('detailed'));
    expect(result.current).toBe('detailed');
    act(() => setAnswersOnly(true));
    expect(result.current).toBe('minimal');
    act(() => setDisplayDensity('standard'));
    expect(result.current).toBe('standard');
  });
});

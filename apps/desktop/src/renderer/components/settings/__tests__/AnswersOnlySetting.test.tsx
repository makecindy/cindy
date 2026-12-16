// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setAnswersOnly, useAnswersOnly } from '../../chat/useAnswersOnly';
import { AnswersOnlySetting } from '../ChatLayoutSettings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  setAnswersOnly(false);
});

describe('AnswersOnlySetting', () => {
  it('keeps full history by default and updates mounted chats and later views', () => {
    const chat = renderHook(() => useAnswersOnly());
    const settings = render(<AnswersOnlySetting />);
    const toggle = screen.getByRole('switch', { name: 'settings.appearance.answersOnly.label' });
    expect(chat.result.current).toBe(false);
    fireEvent.click(toggle);
    expect(chat.result.current).toBe(true);
    expect(localStorage.getItem('chat.answersOnly')).toBe('true');
    settings.unmount();
    render(<AnswersOnlySetting />);
    const restored = screen.getByRole('switch');
    expect(restored.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(restored);
    expect(chat.result.current).toBe(false);
    expect(localStorage.getItem('chat.answersOnly')).toBeNull();
  });

  it('receives changes and resets from another window', () => {
    const { result } = renderHook(() => useAnswersOnly());
    act(() => {
      localStorage.setItem('chat.answersOnly', 'true');
      window.dispatchEvent(new StorageEvent('storage', { key: 'chat.answersOnly' }));
    });
    expect(result.current).toBe(true);
    act(() => {
      localStorage.removeItem('chat.answersOnly');
      window.dispatchEvent(new StorageEvent('storage', { key: null }));
    });
    expect(result.current).toBe(false);
  });

  it('keeps the toggle usable when the browser blocks writes', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Storage disabled');
    });
    const { result } = renderHook(() => useAnswersOnly());
    act(() => setAnswersOnly(true));
    expect(result.current).toBe(true);
    act(() => setAnswersOnly(false));
    expect(result.current).toBe(false);
  });
});

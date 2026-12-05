// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { SendButton } from '../SendButton';

function mockReducedMotion(matches: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)' ? matches : false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

afterEach(() => {
  vi.useRealTimers();
  mockReducedMotion(false);
  document.documentElement.style.removeProperty('--motion-base');
  delete document.documentElement.dataset.cindyReducedMotion;
  cleanup();
});

describe('SendButton launch and settle motion state', () => {
  it('launches only when streaming starts from send and clears after the reel duration', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);
    const onClick = vi.fn();

    const { rerender } = render(<SendButton disabled={false} onClick={onClick} />);
    const button = screen.getByRole('button');

    // Click alone never launches optimistically before the turn actually starts streaming.
    fireEvent.pointerDown(button);
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button.dataset.launchPhase).toBeUndefined();

    // Once the accepted send starts streaming, depart launches and clears after 400ms.
    rerender(<SendButton disabled={false} isStreaming onClick={onClick} />);
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.className).not.toContain('opacity-40');

    act(() => {
      vi.advanceTimersByTime(399);
    });
    expect(button.dataset.launchPhase).toBe('depart');

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('does not launch when streaming starts from voice, save, or alternate glyph', () => {
    vi.useFakeTimers();

    const { rerender } = render(
      <SendButton disabled={false} companionVoice action="voice" onClick={vi.fn()} />,
    );
    const button = screen.getByRole('button');
    rerender(<SendButton disabled={false} companionVoice isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();

    rerender(<SendButton disabled={false} action="save" onClick={vi.fn()} />);
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();

    rerender(<SendButton disabled={false} action="send" alternateGlyph="queue" onClick={vi.fn()} />);
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('cancels in-flight depart and settles immediately if a fast turn finishes early', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBe('depart');

    act(() => {
      vi.advanceTimersByTime(150);
    });
    rerender(<SendButton disabled isStreaming={false} onClick={vi.fn()} />);

    expect(button.dataset.launchPhase).toBeUndefined();
    expect(button.dataset.settling).toBe('true');

    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(button.dataset.settling).toBeUndefined();
    expect(button.className).toContain('opacity-40');
  });

  it('clears settling and launches cleanly when a new turn starts during settle', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);

    const { rerender } = render(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    expect(button.dataset.settling).toBe('true');

    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.settling).toBeUndefined();
    expect(button.dataset.launchPhase).toBe('depart');
  });

  it('skips launch choreography under OS or Cindy reduced motion', () => {
    mockReducedMotion(true);
    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();

    mockReducedMotion(false);
    document.documentElement.dataset.cindyReducedMotion = 'true';
    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('scales launch and settle timers with --motion-base and honors animationend', () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--motion-base', '400ms');

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    // 2x motion scale: depart CSS is 760ms, so 400ms must NOT truncate it.
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(button.dataset.launchPhase).toBe('depart');

    // Still active at 750ms, clears at 780ms (760ms + 20ms buffer).
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(button.dataset.launchPhase).toBe('depart');
    act(() => {
      vi.advanceTimersByTime(30);
    });
    expect(button.dataset.launchPhase).toBeUndefined();

    // Settle scales to 1400ms at 2x motion scale.
    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(button.dataset.settling).toBe('true');
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(button.dataset.settling).toBeUndefined();

    // animationend on composer-send-stop-reel-in clears streaming depart immediately.
    const animEndType = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBe('depart');
    const stop = button.querySelector("[data-send-icon='stop']");
    expect(stop).not.toBeNull();
    const stopEnd = new Event(animEndType, { bubbles: true });
    Object.defineProperty(stopEnd, 'animationName', { value: 'composer-send-stop-reel-in' });
    fireEvent(stop as Element, stopEnd);
    expect(button.dataset.launchPhase).toBeUndefined();
  });
});

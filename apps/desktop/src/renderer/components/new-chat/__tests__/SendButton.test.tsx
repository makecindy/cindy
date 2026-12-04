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
  it('runs click launch into streaming and clears once the reel finishes', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);
    const onClick = vi.fn();

    const { rerender } = render(<SendButton disabled={false} onClick={onClick} />);
    const button = screen.getByRole('button');

    fireEvent.pointerDown(button);
    fireEvent.click(button);

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.dataset.launchSource).toBe('click');
    expect(button.className).not.toContain('opacity-40');

    // Draft clears before streaming arrives: button stays full opacity during launch.
    rerender(<SendButton disabled onClick={onClick} />);
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.className).not.toContain('opacity-40');

    act(() => {
      vi.advanceTimersByTime(100);
    });
    rerender(<SendButton disabled={false} isStreaming onClick={onClick} />);
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.dataset.launchSource).toBe('click');

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('falls back to plane return when a click send stays non-streaming', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    fireEvent.click(button);
    rerender(<SendButton disabled onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBe('depart');

    act(() => {
      vi.advanceTimersByTime(650);
    });
    expect(button.dataset.launchPhase).toBe('return');

    act(() => {
      vi.advanceTimersByTime(260);
    });
    expect(button.dataset.launchPhase).toBeUndefined();
    expect(button.className).toContain('opacity-40');
  });

  it('triggers stream-source launch for Enter-to-send without a button click', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.dataset.launchSource).toBe('stream');

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('cancels in-flight depart and settles immediately if a fast turn finishes early', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    fireEvent.click(button);
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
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
  });

  it('clears settling when the user clicks send again during settle', () => {
    vi.useFakeTimers();
    mockReducedMotion(false);

    const { rerender } = render(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    expect(button.dataset.settling).toBe('true');

    fireEvent.click(button);
    expect(button.dataset.settling).toBeUndefined();
    expect(button.dataset.launchPhase).toBe('depart');
  });

  it('skips launch choreography when prefers-reduced-motion is enabled', () => {
    mockReducedMotion(true);

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBeUndefined();

    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('skips launch choreography when Cindy reduced motion or zero --motion-base is set', () => {
    document.documentElement.dataset.cindyReducedMotion = 'true';

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBeUndefined();

    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('does not launch when the send callback rejects the click', () => {
    vi.useFakeTimers();
    const onClick = vi.fn(() => false);

    const { rerender } = render(<SendButton disabled={false} isStreaming onClick={onClick} />);
    const button = screen.getByRole('button');

    rerender(<SendButton disabled={false} isStreaming={false} onClick={onClick} />);
    expect(button.dataset.settling).toBe('true');

    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(button.dataset.launchPhase).toBeUndefined();
    expect(button.dataset.settling).toBe('true');
  });

  it('awaits async send acceptance and avoids false or double launch during long preflight', async () => {
    vi.useFakeTimers();

    // Case 1: async preflight (e.g. waitForFolders / dictation refinement) fails -> never launches.
    let resolveFailed!: (accepted: boolean) => void;
    const failedSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFailed = resolve;
        }),
    );
    const { rerender } = render(<SendButton disabled={false} onClick={failedSend} />);
    const button = screen.getByRole('button');

    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBeUndefined();
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(button.dataset.launchPhase).toBeUndefined();
    await act(async () => {
      resolveFailed(false);
      await Promise.resolve();
    });
    expect(button.dataset.launchPhase).toBeUndefined();

    // Case 2: long preflight (>650ms) then streaming starts -> launches ONCE with click source,
    // and resolving the promise afterwards does not trigger a second launch.
    let resolveStream!: (accepted: boolean) => void;
    const streamSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveStream = resolve;
        }),
    );
    rerender(<SendButton disabled={false} onClick={streamSend} />);
    fireEvent.click(button);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(button.dataset.launchPhase).toBeUndefined();

    rerender(<SendButton disabled={false} isStreaming onClick={streamSend} />);
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.dataset.launchSource).toBe('click');

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(button.dataset.launchPhase).toBeUndefined();

    await act(async () => {
      resolveStream(true);
      await Promise.resolve();
    });
    expect(button.dataset.launchPhase).toBeUndefined();

    // Case 3: async non-streaming send accepted -> launches on resolve, skipped if switched to voice.
    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    let resolveNonStream!: (accepted: boolean) => void;
    const nonStreamSend = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveNonStream = resolve;
        }),
    );
    rerender(<SendButton disabled={false} onClick={nonStreamSend} />);
    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBeUndefined();
    await act(async () => {
      resolveNonStream(true);
      await Promise.resolve();
    });
    expect(button.dataset.launchPhase).toBe('depart');
    expect(button.dataset.launchSource).toBe('click');
  });

  it('cancels in-flight launch immediately when switching to voice, save, or alternate glyph', () => {
    vi.useFakeTimers();

    const { rerender } = render(
      <SendButton disabled={false} companionVoice action="send" onClick={vi.fn()} />,
    );
    const button = screen.getByRole('button');

    // Sending a non-streaming command (e.g. /plan) clears draft and returns to voice.
    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBe('depart');
    rerender(<SendButton disabled={false} companionVoice action="voice" onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();

    // Switching to save mode mid-launch also cancels depart.
    rerender(<SendButton disabled={false} action="send" onClick={vi.fn()} />);
    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBe('depart');
    rerender(<SendButton disabled={false} action="save" onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBeUndefined();

    // Switching to an alternate delivery glyph mid-launch cancels depart.
    rerender(<SendButton disabled={false} action="send" onClick={vi.fn()} />);
    fireEvent.click(button);
    expect(button.dataset.launchPhase).toBe('depart');
    rerender(
      <SendButton disabled={false} action="send" alternateGlyph="queue" onClick={vi.fn()} />,
    );
    expect(button.dataset.launchPhase).toBeUndefined();
  });

  it('scales launch and return timers with --motion-base and honors animationend', () => {
    vi.useFakeTimers();
    document.documentElement.style.setProperty('--motion-base', '400ms');

    const { rerender } = render(<SendButton disabled={false} onClick={vi.fn()} />);
    const button = screen.getByRole('button');

    // 2x motion scale: depart CSS is 760ms, so 400ms must NOT truncate it.
    fireEvent.click(button);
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

    // Non-streaming fallback at 2x motion scale waits 780ms, then return stays active past 260ms.
    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(1400);
    });
    fireEvent.click(button);
    rerender(<SendButton disabled onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(700);
    });
    expect(button.dataset.launchPhase).toBe('depart');
    act(() => {
      vi.advanceTimersByTime(80);
    });
    expect(button.dataset.launchPhase).toBe('return');
    act(() => {
      vi.advanceTimersByTime(260);
    });
    expect(button.dataset.launchPhase).toBe('return');

    // Still active at 260ms, clears via scaled timer at 510ms (500ms + 10ms buffer).
    act(() => {
      vi.advanceTimersByTime(240);
    });
    expect(button.dataset.launchPhase).toBe('return');
    act(() => {
      vi.advanceTimersByTime(10);
    });
    expect(button.dataset.launchPhase).toBeUndefined();

    // animationend clears streaming depart and non-streaming return early when fired.
    const animEndType = 'AnimationEvent' in window ? 'animationend' : 'webkitAnimationEnd';
    const dispatchAnimEnd = (el: Element, animationName: string) => {
      const event = new Event(animEndType, { bubbles: true });
      Object.defineProperty(event, 'animationName', { value: animationName });
      fireEvent(el, event);
    };

    rerender(<SendButton disabled={false} onClick={vi.fn()} />);
    fireEvent.click(button);
    rerender(<SendButton disabled={false} isStreaming onClick={vi.fn()} />);
    expect(button.dataset.launchPhase).toBe('depart');
    const stop = button.querySelector("[data-send-icon='stop']");
    expect(stop).not.toBeNull();
    dispatchAnimEnd(stop as Element, 'composer-send-stop-reel-in');
    expect(button.dataset.launchPhase).toBeUndefined();

    rerender(<SendButton disabled={false} isStreaming={false} onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(1400);
    });
    fireEvent.click(button);
    rerender(<SendButton disabled onClick={vi.fn()} />);
    act(() => {
      vi.advanceTimersByTime(780);
    });
    expect(button.dataset.launchPhase).toBe('return');
    const plane = button.querySelector("[data-send-icon='plane']");
    expect(plane).not.toBeNull();
    dispatchAnimEnd(plane as Element, 'composer-send-plane-return');
    expect(button.dataset.launchPhase).toBeUndefined();
  });
});

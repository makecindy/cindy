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
});

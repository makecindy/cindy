// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RunningIndicator } from '../RunningIndicator';
import { RunningText, runningTextClass } from '../RunningStatusText';

function getReactAnimationIterationProp(el: Element | null): unknown {
  if (!el) return undefined;
  const propsKey = Object.keys(el).find((key) => key.startsWith('__reactProps$'));
  expect(propsKey).toBeDefined();
  return (el as unknown as Record<string, Record<string, unknown>>)[propsKey!]?.onAnimationIteration;
}

function dispatchAnimationIteration(el: Element): void {
  const eventName = 'AnimationEvent' in window ? 'animationiteration' : 'webkitAnimationIteration';
  fireEvent(el, new Event(eventName, { bubbles: true }));
}

describe('RunningIndicator sparkle animationiteration lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('attaches no onAnimationIteration listener in steady state and ignores loop iterations', () => {
    const onRender = vi.fn();
    const { container } = render(
      <Profiler id="sparkle" onRender={onRender}>
        <RunningIndicator variant="sparkle" phase="thinking" reducedMotion={false} />
      </Profiler>,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    const main = container.querySelector('.star-main')!;
    const sparkA = container.querySelector('.star-spark-a')!;
    const sparkB = container.querySelector('.star-spark-b')!;

    expect(wrapper.className).toContain('star-twinkle');
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();
    expect(getReactAnimationIterationProp(main)).toBeUndefined();
    expect(getReactAnimationIterationProp(sparkA)).toBeUndefined();
    expect(getReactAnimationIterationProp(sparkB)).toBeUndefined();

    const initialRenders = onRender.mock.calls.length;
    dispatchAnimationIteration(main);
    dispatchAnimationIteration(sparkA);
    dispatchAnimationIteration(sparkB);
    expect(onRender).toHaveBeenCalledTimes(initialRenders);
    expect(wrapper.className).toContain('star-twinkle');
  });

  it('listens only on .star-main while awaiting a phase switch and detaches immediately after switching', () => {
    const { container, rerender } = render(
      <RunningIndicator variant="sparkle" phase="thinking" reducedMotion={false} />,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    const main = container.querySelector('.star-main')!;
    const mainInner = main.querySelector('.star-inner')!;
    const sparkA = container.querySelector('.star-spark-a')!;
    const sparkB = container.querySelector('.star-spark-b')!;

    rerender(<RunningIndicator variant="sparkle" phase="writing" reducedMotion={false} />);
    act(() => {
      vi.advanceTimersByTime(1200);
    });

    expect(wrapper.className).toContain('star-twinkle');
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();
    expect(typeof getReactAnimationIterationProp(main)).toBe('function');
    expect(getReactAnimationIterationProp(sparkA)).toBeUndefined();
    expect(getReactAnimationIterationProp(sparkB)).toBeUndefined();

    dispatchAnimationIteration(sparkA);
    dispatchAnimationIteration(sparkB);
    dispatchAnimationIteration(mainInner);
    expect(wrapper.className).toContain('star-twinkle');

    dispatchAnimationIteration(main);
    expect(wrapper.className).toContain('star-spin');
    expect(wrapper.className).not.toContain('star-twinkle');
    expect(getReactAnimationIterationProp(main)).toBeUndefined();
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();

    rerender(<RunningIndicator variant="sparkle" phase="thinking" reducedMotion={false} />);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(typeof getReactAnimationIterationProp(main)).toBe('function');

    rerender(<RunningIndicator variant="sparkle" phase="writing" reducedMotion={false} />);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(wrapper.className).toContain('star-spin');
    expect(getReactAnimationIterationProp(main)).toBeUndefined();

    rerender(<RunningIndicator variant="sparkle" phase="thinking" reducedMotion={false} />);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    rerender(<RunningIndicator variant="sparkle" phase="tool" reducedMotion={false} />);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(wrapper.className).toContain('star-spin');
    expect(typeof getReactAnimationIterationProp(main)).toBe('function');
    dispatchAnimationIteration(main);
    expect(wrapper.className).toContain('star-burst');
    expect(getReactAnimationIterationProp(main)).toBeUndefined();
  });

  it('switches immediately without binding animationiteration when reducedMotion is enabled', () => {
    const { container, rerender } = render(
      <RunningIndicator variant="sparkle" phase="thinking" reducedMotion={true} />,
    );

    const wrapper = container.firstElementChild as HTMLElement;
    const main = container.querySelector('.star-main')!;

    expect(wrapper.className).not.toContain('star-twinkle');
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();
    expect(getReactAnimationIterationProp(main)).toBeUndefined();

    rerender(<RunningIndicator variant="sparkle" phase="tool" reducedMotion={true} />);
    act(() => {
      vi.advanceTimersByTime(1200);
    });
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();
    expect(getReactAnimationIterationProp(main)).toBeUndefined();

    rerender(<RunningIndicator variant="sparkle" phase="tool" reducedMotion={false} />);
    expect(wrapper.className).toContain('star-burst');
    expect(getReactAnimationIterationProp(main)).toBeUndefined();
  });

  it('applies layout/style containment without paint clipping so burst sparks stay visible', () => {
    const { container } = render(
      <RunningIndicator variant="sparkle" phase="tool" reducedMotion={false} />,
    );
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.style.contain).toBe('layout style');
    expect(wrapper.style.contain).not.toContain('paint');
  });

  it('renders an aria-hidden compositor sheen overlay for active orb running text', () => {
    expect(runningTextClass('orb', 'active')).toBe('status-text-sweep');
    expect(runningTextClass('orb', 'done')).toBe('text-[var(--text-primary)]');

    const { container, rerender } = render(
      <RunningText style="orb" state="active" text="Thinking..." />,
    );
    expect(container.textContent).toBe('Thinking...');
    const sheen = container.querySelector<HTMLElement>('.status-text-sweep-sheen');
    expect(sheen).not.toBeNull();
    expect(sheen!.getAttribute('aria-hidden')).toBe('true');
    expect(sheen!.getAttribute('data-label')).toBe('Thinking...');

    rerender(<RunningText style="orb" state="done" text="Done" />);
    expect(container.querySelector('.status-text-sweep-sheen')).toBeNull();

    rerender(<RunningText style="orb" state={null} text="Thinking..." />);
    expect(container.querySelector('.status-text-sweep-sheen')).toBeNull();
  });
});

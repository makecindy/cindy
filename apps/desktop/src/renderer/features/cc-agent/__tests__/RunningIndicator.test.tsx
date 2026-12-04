// @vitest-environment jsdom
// 回归测试：RunningIndicator（闪光样式）按需挂接 animationiteration 与阶段平滑切换。
// 依据：线上 trace（CN-KYEH-YGRJ / CN-YXE4-43QR）显示 SparkleIndicator 在父节点常驻
// onAnimationIteration，导致稳态下三颗星每圈冒泡触发 React 合成事件派发。
// 缺口：既有 runningIndicatorPhase.test.ts 只覆盖纯映射函数，未渲染真实 RunningIndicator。
// 最小输入：稳态 thinking、切相 thinking -> writing、切相后回到稳态、reducedMotion 切换。
// tier: unit（jsdom + fake timers）。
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

// jsdom 缺少全局 AnimationEvent 时 React 会把 onAnimationIteration 映射到 webkitAnimationIteration；
// 真实 Chromium 有 AnimationEvent，走标准 animationiteration。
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

    // 等待本圈结束期间：仍保持旧动作，仅 .star-main 挂接监听，其余节点保持无监听。
    expect(wrapper.className).toContain('star-twinkle');
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();
    expect(typeof getReactAnimationIterationProp(main)).toBe('function');
    expect(getReactAnimationIterationProp(sparkA)).toBeUndefined();
    expect(getReactAnimationIterationProp(sparkB)).toBeUndefined();

    // 小星与大星内层 .star-inner 冒泡不得提前切相。
    dispatchAnimationIteration(sparkA);
    dispatchAnimationIteration(sparkB);
    dispatchAnimationIteration(mainInner);
    expect(wrapper.className).toContain('star-twinkle');

    // 大星外层本圈结束时平滑切到新动作，并立即卸载监听回到零回调稳态。
    dispatchAnimationIteration(main);
    expect(wrapper.className).toContain('star-spin');
    expect(wrapper.className).not.toContain('star-twinkle');
    expect(getReactAnimationIterationProp(main)).toBeUndefined();
    expect(getReactAnimationIterationProp(wrapper)).toBeUndefined();

    // 等待切相期间若目标又切回原动作（writing -> thinking -> writing），立即卸载监听、不中断当前动画；
    // 若同圈内连续切换多个目标（writing -> thinking -> tool），本圈结束直达最新目标（burst）。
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

    // 恢复动效时已同步到最新目标动作（burst），无需挂接切相监听。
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

  // 回归测试：光球运行态文字使用 compositor-only 扫光覆层（.status-text-sweep-sheen），
  // 保持纯文本可访问性且不退回非合成层 background-position 高频 Paint。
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

    // 离屏预览传入 state={null} 时不渲染扫光层，确保离屏零动画。
    rerender(<RunningText style="orb" state={null} text="Thinking..." />);
    expect(container.querySelector('.status-text-sweep-sheen')).toBeNull();
  });
});

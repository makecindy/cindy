// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Effort } from '@/lib/userPreferences.types';

const i18nValue = { t: (key: string) => key };
vi.mock('react-i18next', () => ({ useTranslation: () => i18nValue }));

import {
  ComposerEffortTrigger,
  EFFORT_DRAG_START_PX,
  EFFORT_LONG_PRESS_MS,
  effortScrubStepPx,
  type ComposerEffortShortcut,
} from '../ComposerEffortTrigger';

const EFFORTS: readonly Effort[] = ['low', 'medium', 'high', 'max'];
const COMPACT_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
};
const FULL_LABELS: Record<string, string> = {
  low: '低',
  medium: '中',
  high: '高',
  max: '最高',
};

function makeShortcut(
  overrides: Partial<ComposerEffortShortcut> = {},
): ComposerEffortShortcut {
  const effort = overrides.effort ?? 'medium';
  return {
    kind: 'model',
    label: COMPACT_LABELS[effort] ?? effort,
    title: FULL_LABELS[effort] ?? effort,
    efforts: EFFORTS,
    effort,
    recommended: 'medium',
    labelOf: (e) => FULL_LABELS[e] ?? e,
    compactLabelOf: (e) => COMPACT_LABELS[e] ?? e,
    onEffortChange: vi.fn(),
    speed: null,
    ...overrides,
  };
}

function createPointerEvent(
  type: string,
  init: {
    clientX?: number;
    clientY?: number;
    pointerId?: number;
    button?: number;
    isPrimary?: boolean;
  } = {},
): Event {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
    button: init.button ?? 0,
  });
  Object.defineProperty(event, 'pointerId', { value: init.pointerId ?? 1 });
  Object.defineProperty(event, 'isPrimary', { value: init.isPrimary ?? true });
  return event;
}

describe('ComposerEffortTrigger long-press drag scrubbing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
  });

  it('supports long-press then horizontal drag right and commits on release', async () => {
    const onEffortChange = vi.fn();
    const onOpenPopover = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'medium', efforts: ['max', 'high', 'low', 'medium'], onEffortChange })}
        ariaLabel="思考强度 · 中"
        menuLabel="思考强度"
        onOpenPopover={onOpenPopover}
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 中' });
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    expect(trigger.getAttribute('data-scrubbing')).toBe('true');
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    expect(onOpenPopover).toHaveBeenCalledTimes(1);
    expect(document.body.style.cursor).toBe('ew-resize');

    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 500 }));
    expect(trigger.textContent).toContain('高');
    expect(document.querySelector('[data-effort-quick-value]')?.getAttribute('data-effort-quick-value')).toBe('high');
    expect(onEffortChange).not.toHaveBeenCalled();

    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step * 2, clientY: 500 }));
    expect(trigger.textContent).toContain('最高');
    expect(document.querySelector('[data-effort-quick-value]')?.getAttribute('data-effort-quick-value')).toBe('max');

    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + step * 2, clientY: 500 }));
      fireEvent.click(trigger, { detail: 1 });
    });

    expect(onEffortChange).toHaveBeenCalledTimes(1);
    expect(onEffortChange).toHaveBeenCalledWith('max');
    expect(trigger.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(document.body.style.cursor).toBe('');
  });

  it('does not commit a different tier when a catalog refresh shifts stops mid-drag', () => {
    const onEffortChange = vi.fn();
    const view = (efforts: readonly Effort[]) => (
      <ComposerEffortTrigger
        shortcut={makeShortcut({ efforts, onEffortChange })}
        ariaLabel="思考强度"
        menuLabel="思考强度"
      />
    );
    const { rerender } = render(view(EFFORTS));
    const trigger = screen.getByRole('button', { name: '思考强度' });
    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200 }));
    act(() => { vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS); });
    const clientX = 200 + effortScrubStepPx(EFFORTS.length);
    fireEvent(document, createPointerEvent('pointermove', { clientX }));
    expect(trigger.textContent).toContain('高');
    rerender(view(['low', 'medium', 'xhigh', 'max']));
    fireEvent(document, createPointerEvent('pointerup', { clientX }));
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(document.body.style.cursor).toBe('');
  });

  it('allows dragging onto a newly loaded persistent tier after previewing it', () => {
    const onEffortChange = vi.fn();
    const view = (efforts: readonly Effort[]) => (
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'ultra', efforts, onEffortChange })}
        ariaLabel="思考强度"
        menuLabel="思考强度"
      />
    );
    const tiers = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
    const { rerender } = render(view(tiers));
    const trigger = screen.getByRole('button', { name: '思考强度' });
    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200 }));
    act(() => { vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS); });
    rerender(view([...tiers, 'persistent']));
    const clientX = 200 + effortScrubStepPx(tiers.length);
    fireEvent(document, createPointerEvent('pointermove', { clientX }));
    expect(trigger.textContent).toContain('persistent');
    fireEvent(document, createPointerEvent('pointerup', { clientX }));
    expect(onEffortChange).toHaveBeenCalledExactlyOnceWith('persistent');
  });

  it('keeps the latest selected effort while an earlier write is still being applied', async () => {
    const firstWrite = Promise.withResolvers<boolean>();
    const secondWrite = Promise.withResolvers<boolean>();
    const onEffortChange = vi.fn()
      .mockReturnValueOnce(firstWrite.promise)
      .mockReturnValueOnce(secondWrite.promise);
    const view = (effort: Effort) => (
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort, onEffortChange })}
        ariaLabel="思考强度"
        menuLabel="思考强度"
      />
    );
    const { rerender } = render(view('medium'));
    const trigger = screen.getByRole('button', { name: '思考强度' });
    const distance = EFFORT_DRAG_START_PX + effortScrubStepPx(EFFORTS.length);
    const drag = (offset: number) => {
      fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200 }));
      fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + offset }));
      fireEvent(document, createPointerEvent('pointerup', { clientX: 200 + offset }));
    };

    drag(distance);
    expect(trigger.textContent).toContain('高');
    drag(-distance);
    expect(onEffortChange.mock.calls).toEqual([['high'], ['medium']]);

    await act(async () => {
      rerender(view('high'));
      firstWrite.resolve(true);
    });
    expect(trigger.textContent).toContain('中');

    await act(async () => {
      rerender(view('medium'));
      secondWrite.resolve(true);
    });
    expect(trigger.textContent).toContain('中');
  });

  it('supports dragging left and clamps at bounds', async () => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'high', onEffortChange })}
        ariaLabel="思考强度 · 高"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 高' });
    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 300, clientY: 500 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });

    fireEvent(document, createPointerEvent('pointermove', { clientX: 20, clientY: 500 }));
    expect(trigger.textContent).toContain('低');

    await act(async () => {
      fireEvent(document, createPointerEvent('pointerup', { clientX: 20, clientY: 500 }));
    });
    expect(onEffortChange).toHaveBeenCalledTimes(1);
    expect(onEffortChange).toHaveBeenCalledWith('low');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('enters scrubbing immediately when dragging horizontally past threshold before long-press timer', async () => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'low', onEffortChange })}
        ariaLabel="思考强度 · 低"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 低' });
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 100, clientY: 500 }));
    fireEvent(
      document,
      createPointerEvent('pointermove', { clientX: 100 + EFFORT_DRAG_START_PX + step, clientY: 500 }),
    );
    expect(trigger.getAttribute('data-scrubbing')).toBe('true');
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    expect(trigger.textContent).toContain('中');

    await act(async () => {
      fireEvent(
        document,
        createPointerEvent('pointerup', { clientX: 100 + EFFORT_DRAG_START_PX + step, clientY: 500 }),
      );
    });
    expect(onEffortChange).toHaveBeenCalledTimes(1);
    expect(onEffortChange).toHaveBeenCalledWith('medium');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('preserves normal short click to toggle the popover', () => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'medium', onEffortChange })}
        ariaLabel="思考强度 · 中"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 中' });
    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 500 }));
    fireEvent.click(trigger);

    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
    expect(onEffortChange).not.toHaveBeenCalled();

    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 500 }));
    fireEvent.click(trigger);

    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('keeps popover open when long-pressed without dragging', () => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'medium', onEffortChange })}
        ariaLabel="思考强度 · 中"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 中' });
    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();

    fireEvent(document, createPointerEvent('pointerup', { clientX: 200, clientY: 500 }));
    fireEvent.click(trigger, { detail: 1 });

    expect(onEffortChange).not.toHaveBeenCalled();
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
  });

  it.each(['Escape', 'blur'] as const)('cancels on %s without reopening on delayed release', (reason) => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'medium', onEffortChange })}
        ariaLabel="思考强度 · 中"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 中' });
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS);
    });
    fireEvent(document, createPointerEvent('pointermove', { clientX: 200 + step, clientY: 500 }));
    expect(trigger.textContent).toContain('高');

    if (reason === 'Escape') {
      fireEvent.keyDown(document, { key: 'Escape' });
    } else {
      fireEvent.blur(window);
    }

    expect(onEffortChange).not.toHaveBeenCalled();
    expect(trigger.getAttribute('data-scrubbing')).toBeNull();
    expect(trigger.textContent).toContain('中');
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(document.body.style.cursor).toBe('');

    act(() => {
      vi.advanceTimersByTime(500);
    });
    fireEvent(trigger, createPointerEvent('pointerup', { clientX: 200, clientY: 500 }));
    fireEvent.click(trigger, { detail: 1 });
    expect(onEffortChange).not.toHaveBeenCalled();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    fireEvent(trigger, createPointerEvent('pointerup', { clientX: 200, clientY: 500 }));
    fireEvent.click(trigger, { detail: 1 });
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();
  });

  it('cancels a pending press on Escape before activation without reopening a dismissed popover', () => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'medium', onEffortChange })}
        ariaLabel="思考强度 · 中"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 中' });
    const step = effortScrubStepPx(EFFORTS.length);

    fireEvent.click(trigger);
    expect(document.querySelector('[data-effort-quick-menu]')).not.toBeNull();

    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS / 2);
    });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS + 50);
    });
    fireEvent(
      document,
      createPointerEvent('pointermove', { clientX: 200 + EFFORT_DRAG_START_PX + step, clientY: 500 }),
    );
    fireEvent(
      document,
      createPointerEvent('pointerup', { clientX: 200 + EFFORT_DRAG_START_PX + step, clientY: 500 }),
    );
    fireEvent.click(trigger, { detail: 1 });

    expect(trigger.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
    expect(onEffortChange).not.toHaveBeenCalled();
  });

  it('does not start scrubbing when disabled', () => {
    const onEffortChange = vi.fn();
    render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({ effort: 'medium', onEffortChange })}
        ariaLabel="思考强度 · 中"
        menuLabel="思考强度"
        disabled
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 中' });
    fireEvent(trigger, createPointerEvent('pointerdown', { clientX: 200, clientY: 500 }));
    act(() => {
      vi.advanceTimersByTime(EFFORT_LONG_PRESS_MS + 50);
    });
    expect(trigger.getAttribute('data-scrubbing')).toBeNull();
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();
  });

  it('handles unselected mixed-effort custom state, commits medium on selection, and supports reset and settings action', async () => {
    const onEffortChange = vi.fn();
    const onManage = vi.fn();
    const onReset = vi.fn();
    const { rerender } = render(
      <ComposerEffortTrigger
        shortcut={makeShortcut({
          kind: 'route',
          label: '自定义',
          title: '专家',
          effort: null,
          recommended: null,
          unselectedLabel: '自定义',
          onEffortChange,
          action: { label: '智能路由设置', onClick: onManage },
        })}
        ariaLabel="思考强度 · 专家"
        menuLabel="思考强度"
      />,
    );

    const trigger = screen.getByRole('button', { name: '思考强度 · 专家' });
    expect(trigger.textContent).toContain('自定义');
    fireEvent.click(trigger);

    const valueBadge = document.querySelector('[data-effort-quick-value="custom"]');
    expect(valueBadge?.textContent).toContain('自定义');
    const thumb = document.querySelector('[data-effort-thumb]');
    expect(thumb?.getAttribute('data-unselected')).toBe('true');

    const slider = document.querySelector('[role="slider"]') as HTMLElement;
    fireEvent.keyDown(slider, { key: 'Enter' });
    expect(onEffortChange).toHaveBeenCalledExactlyOnceWith('medium');

    const settingsBtn = document.querySelector('[data-effort-quick-action]') as HTMLElement;
    fireEvent.click(settingsBtn);
    expect(onManage).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-effort-quick-menu]')).toBeNull();

    rerender(
      <ComposerEffortTrigger
        shortcut={makeShortcut({
          kind: 'route',
          label: '中',
          title: '专家',
          effort: 'medium',
          recommended: null,
          unselectedLabel: '自定义',
          resetAction: { label: '恢复自定义', onClick: onReset },
          onEffortChange,
        })}
        ariaLabel="思考强度 · 专家"
        menuLabel="思考强度"
      />,
    );
    fireEvent.click(trigger);
    const resetBtn = document.querySelector('[data-effort-quick-reset]') as HTMLElement;
    expect(resetBtn?.textContent).toContain('恢复自定义');
    fireEvent.click(resetBtn);
    expect(onReset).toHaveBeenCalledTimes(1);
  });
});

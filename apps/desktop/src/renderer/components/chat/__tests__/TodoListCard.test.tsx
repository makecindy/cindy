// @vitest-environment jsdom

import { useEffect, useState } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useRightSidebarMaximizeEscape } from '@/components/layout/useRightSidebarMaximizeEscape';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';

import { InlinePlanCard, TodoListCard } from '../TodoListCard';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { current: number; total: number }) =>
      key === 'chat.planPill.dismiss' ? 'Close Plan' : `Step ${values?.current} / ${values?.total}`,
  }),
}));

const TODOS = [
  { content: 'Inspect interaction state', status: 'in_progress' as const },
  { content: 'Verify toggle behavior', status: 'pending' as const },
];

afterEach(cleanup);

describe('TodoListCard flyout interaction', () => {
  it('uses a compact 28px pill inside the 32px plan slot', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    expect(trigger.classList.contains('py-1.5')).toBe(true);
    expect(trigger.classList.contains('py-2')).toBe(false);
  });

  it('shrinks to the plan pill width when it shares the centered row', () => {
    const { container } = render(<TodoListCard todos={TODOS} />);

    expect(container.firstElementChild?.classList.contains('w-auto')).toBe(true);
    expect(container.firstElementChild?.classList.contains('shrink-0')).toBe(true);
    expect(container.firstElementChild?.classList.contains('w-full')).toBe(false);
  });

  it('uses a static grayscale progress ring without spin or pulse', () => {
    const { container } = render(
      <TodoListCard todos={[{ content: 'Queued step', status: 'pending' }]} animated />,
    );

    const trigger = screen.getByRole('button', { name: 'Step 1 / 1' });

    expect(container.firstElementChild?.classList.contains('pointer-events-none')).toBe(true);
    expect(trigger.parentElement?.classList.contains('pointer-events-auto')).toBe(true);
    expect(trigger.querySelector('svg[data-plan-progress-ring="true"]')).not.toBeNull();
    expect(container.querySelector('.animate-spinner')).toBeNull();
    expect(container.querySelector('.animate-pulse')).toBeNull();
  });

  it('keeps the active row static when the session is idle', () => {
    const { container } = render(<TodoListCard todos={TODOS} animated={false} />);
    fireEvent.mouseEnter(screen.getByRole('button').parentElement!);
    const active = container.querySelector('[data-plan-step-active]');
    expect(active?.querySelector('[data-plan-step-light-dot]')).not.toBeNull();
    expect(active?.querySelector('.plan-step-light-breathing')).toBeNull();
  });

  it('breathes only the dot inside the active ring when the flyout opens', () => {
    const { container } = render(<TodoListCard todos={TODOS} animated />);
    fireEvent.mouseEnter(screen.getByRole('button').parentElement!);
    const active = container.querySelector('[data-plan-step-active]');
    const ring = active?.querySelector('svg[data-plan-step-ring="true"]');
    const dotWrapper = active?.querySelector('span[data-plan-step-light-dot].plan-step-light-breathing');
    const dotSvg = dotWrapper?.querySelector('svg');
    const ringCircle = ring?.querySelector('circle');
    const dotCircle = dotSvg?.querySelector('circle');

    expect(ring?.getAttribute('width')).toBe('18');
    expect(ring?.getAttribute('height')).toBe('18');
    expect(ring?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(ring?.classList.contains('plan-step-light-breathing')).toBe(false);
    expect(dotSvg?.getAttribute('width')).toBe('18');
    expect(dotSvg?.getAttribute('height')).toBe('18');
    expect(dotSvg?.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(dotSvg?.classList.contains('plan-step-light-breathing')).toBe(false);
    expect(ringCircle?.getAttribute('cx')).toBe('12');
    expect(ringCircle?.getAttribute('cy')).toBe('12');
    expect(dotCircle?.getAttribute('cx')).toBe('12');
    expect(dotCircle?.getAttribute('cy')).toBe('12');
    expect(dotCircle?.getAttribute('fill')).toBe('currentColor');
    expect(container.querySelector('.animate-spinner')).toBeNull();
  });

  it('opens transiently on hover and closes when the pointer leaves', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseEnter(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.mouseLeave(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('pins the hover flyout on click and closes it immediately on the second click', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    fireEvent.mouseEnter(hoverRegion);
    fireEvent.click(trigger);
    fireEvent.mouseLeave(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.mouseEnter(hoverRegion);
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    fireEvent.mouseLeave(hoverRegion);
    fireEvent.mouseEnter(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('closes a pinned flyout when the pointer goes outside the card', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.pointerDown(document.body);

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('closes a pinned flyout with Escape', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.keyDown(document, { key: 'Escape' });

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('consumes Escape so closing a pinned flyout does not also exit right sidebar maximize', () => {
    function Harness() {
      const [maximized, setMaximized] = useState(true);
      useRightSidebarMaximizeEscape(maximized, () => setMaximized(false));
      return (
        <>
          <output data-testid="maximized">{String(maximized)}</output>
          <TodoListCard todos={TODOS} animated={false} />
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const first = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(first);
    });
    expect(first.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(screen.getByTestId('maximized').textContent).toBe('true');

    const second = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(second);
    });
    expect(second.defaultPrevented).toBe(true);
    expect(screen.getByTestId('maximized').textContent).toBe('false');
  });

  it('does not intercept Escape when the flyout is closed or only opened on hover', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    const whileClosed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(whileClosed);
    });
    expect(whileClosed.defaultPrevented).toBe(false);

    fireEvent.mouseEnter(hoverRegion);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    const whileHovered = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(whileHovered);
    });
    expect(whileHovered.defaultPrevented).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
  });

  it('ignores composing, already-handled, repeated, and modified Escape events', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);

    const composing = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      isComposing: true,
    });
    act(() => {
      document.body.dispatchEvent(composing);
    });
    expect(composing.defaultPrevented).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const imeKeyCode = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    Object.defineProperty(imeKeyCode, 'keyCode', { value: 229 });
    act(() => {
      document.body.dispatchEvent(imeKeyCode);
    });
    expect(imeKeyCode.defaultPrevented).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const consumed = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    consumed.preventDefault();
    act(() => {
      document.body.dispatchEvent(consumed);
    });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    for (const init of [
      { repeat: true },
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { shiftKey: true },
    ]) {
      const ignored = new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
        ...init,
      });
      act(() => {
        document.body.dispatchEvent(ignored);
      });
      expect(ignored.defaultPrevented).toBe(false);
      expect(trigger.getAttribute('aria-expanded')).toBe('true');
    }
  });

  it('yields Escape to a lightbox opened after pinning, then closes the flyout on the second press', () => {
    function ForegroundLightbox({ onClose }: { onClose: () => void }) {
      useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
          event.preventDefault();
          onClose();
        };
        document.addEventListener('keydown', onKeyDown);
        return () => document.removeEventListener('keydown', onKeyDown);
      }, [onClose]);
      return <div data-lightbox-layer="" data-testid="foreground-lightbox" />;
    }

    function Harness() {
      const [lightboxOpen, setLightboxOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setLightboxOpen(true)}>
            Open Lightbox
          </button>
          <TodoListCard todos={TODOS} animated={false} />
          {lightboxOpen && <ForegroundLightbox onClose={() => setLightboxOpen(false)} />}
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Open Lightbox' }));
    expect(screen.getByTestId('foreground-lightbox')).toBeTruthy();

    const first = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(first);
    });
    expect(first.defaultPrevented).toBe(true);
    expect(screen.queryByTestId('foreground-lightbox')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const second = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(second);
    });
    expect(second.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('yields Escape to open modal dialogs and app interaction locks, but still closes when its own tooltip is open', async () => {
    render(<TodoListCard todos={TODOS} animated={false} onDismiss={vi.fn()} />);
    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    const overDialog = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(overDialog);
    });
    expect(overDialog.defaultPrevented).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    dialog.remove();

    const releaseLock = acquireAppInteractionLock();
    const whileLocked = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(whileLocked);
    });
    expect(whileLocked.defaultPrevented).toBe(false);
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    releaseLock();

    const closeButton = screen.getByRole('button', { name: 'Close Plan' });
    fireEvent.focus(closeButton);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Close Plan');

    const dismissTooltip = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(dismissTooltip);
    });
    expect(dismissTooltip.defaultPrevented).toBe(true);
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    const popper = document.createElement('div');
    popper.setAttribute('data-radix-popper-content-wrapper', '');
    document.body.appendChild(popper);
    const closeAfterTooltip = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      document.body.dispatchEvent(closeAfterTooltip);
    });
    popper.remove();
    expect(closeAfterTooltip.defaultPrevented).toBe(true);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('toggles the pinned flyout for keyboard-generated clicks', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });

    fireEvent.click(trigger, { detail: 0 });
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    fireEvent.click(trigger, { detail: 0 });
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
  });

  it('offers an accessible close action with a keyboard-visible shared tooltip', async () => {
    const onDismiss = vi.fn();
    render(<TodoListCard todos={TODOS} animated={false} onDismiss={onDismiss} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    fireEvent.click(trigger);
    const closeButton = screen.getByRole('button', { name: 'Close Plan' });

    expect(closeButton.classList.contains('hover:bg-[var(--model-item-hover)]')).toBe(true);
    expect(closeButton.classList.contains('hover:bg-[var(--surface-hover)]')).toBe(false);
    expect(closeButton.classList.contains('focus-visible:outline-none')).toBe(true);
    expect(closeButton.getAttribute('title')).toBeNull();

    fireEvent.focus(closeButton);
    expect((await screen.findByRole('tooltip')).textContent).toBe('Close Plan');

    fireEvent.click(closeButton);

    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('keeps centering and entrance animation transforms on separate elements', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    fireEvent.mouseEnter(hoverRegion);

    const flyoutId = trigger.getAttribute('aria-controls') as string;
    const positioner = document.getElementById(flyoutId) as HTMLElement;
    const animatedContent = positioner.firstElementChild as HTMLElement;

    expect(positioner.classList.contains('-translate-x-1/2')).toBe(true);
    expect(positioner.className).not.toContain('animate-float-');
    expect(animatedContent.classList.contains('animate-float-in')).toBe(true);
    expect(animatedContent.classList.contains('-translate-x-1/2')).toBe(false);
  });

  it('positions the flyout outside the shifted plan pill anchor', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const pillAnchor = trigger.closest('[data-plan-pill-anchor="true"]') as HTMLElement;
    fireEvent.mouseEnter(pillAnchor);

    const flyoutId = trigger.getAttribute('aria-controls') as string;
    const positioner = document.getElementById(flyoutId) as HTMLElement;

    expect(positioner.dataset.planFlyoutPositioner).toBe('composer');
    expect(positioner.dataset.wallpaperOpaque).toBe('true');
    expect(positioner.parentElement).toBe(pillAnchor.parentElement);
    expect(positioner.parentElement).not.toBe(pillAnchor);
    expect(pillAnchor.querySelector('.h-3')).not.toBeNull();
    expect(trigger.closest('[data-wallpaper-opaque="true"]')).toBeNull();
  });

  it('hides the flyout from assistive technology while its exit animation remains mounted', () => {
    render(<TodoListCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button', { name: 'Step 1 / 2' });
    const hoverRegion = trigger.parentElement as HTMLElement;

    fireEvent.mouseEnter(hoverRegion);

    const flyoutId = trigger.getAttribute('aria-controls') as string;
    const positioner = document.getElementById(flyoutId) as HTMLElement;
    const animatedContent = positioner.firstElementChild as HTMLElement;

    expect(animatedContent.getAttribute('aria-hidden')).toBe('false');

    fireEvent.mouseLeave(hoverRegion);

    expect(document.getElementById(flyoutId)).toBe(positioner);
    expect(animatedContent.getAttribute('aria-hidden')).toBe('true');
  });
});

describe('InlinePlanCard', () => {
  it('shows the shared focus ring when the collapse control is keyboard-focused', () => {
    render(<InlinePlanCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button');
    expect(trigger.classList.contains('focus-visible:outline-none')).toBe(true);
    expect(trigger.classList.contains('focus-visible:ring-2')).toBe(true);
    expect(trigger.classList.contains('focus-visible:ring-[var(--focus-ring)]')).toBe(true);
  });

  it('starts expanded and can collapse back to a compact summary', () => {
    const { container } = render(<InlinePlanCard todos={TODOS} animated={false} />);

    const trigger = screen.getByRole('button');
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-inline-plan-step-active="true"]')).not.toBeNull();

    fireEvent.click(trigger);

    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    expect(container.querySelector('[data-inline-plan-step-active="true"]')).toBeNull();
  });

  it('stops breathing when the session becomes idle', () => {
    const view = render(<InlinePlanCard todos={TODOS} animated />);
    const active = view.container.querySelector('[data-inline-plan-step-active]')!;
    expect(active.querySelector('.plan-step-light-breathing')).not.toBeNull();
    view.rerender(<InlinePlanCard todos={TODOS} animated={false} />);
    expect(active.querySelector('.plan-step-light-breathing')).toBeNull();
    expect(active.querySelector('[data-plan-step-light-dot]')).not.toBeNull();
  });
});

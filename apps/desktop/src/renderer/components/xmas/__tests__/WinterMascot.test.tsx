// @vitest-environment jsdom

import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WinterMascot } from '../WinterMascot';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/cindy-brain/PluginMascotPopover', () => ({ PluginMascotPopover: () => null, useMascotContributions: () => [{}] }));

let frames: FrameRequestCallback[] = [];

function flushFrames() {
  const due = frames; frames = [];
  for (const run of due) run(performance.now());
}

function pointer(type: string, x: number, y: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX: x, clientY: y, button: 0 });
  Object.assign(event, { pointerId: 1, pointerType: 'mouse', isPrimary: true });
  return event;
}

beforeEach(() => {
  vi.spyOn(document, 'hasFocus').mockReturnValue(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 400, 40, 40));
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', { configurable: true, value: () => null });
  Object.defineProperty(Element.prototype, 'animate', { configurable: true, value: vi.fn(() => ({ cancel() {}, finished: Promise.resolve() })) });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (SVGElement.prototype as { getScreenCTM?: unknown }).getScreenCTM;
  delete (Element.prototype as { animate?: unknown }).animate;
  frames = [];
});

describe('WinterMascot', () => {
  it('keeps the daily action draggable without holiday art or typing reactions', () => {
    const typing = { caretLeft: () => null, listen: vi.fn(() => vi.fn()) };
    const view = (seasonal: boolean) => <div><WinterMascot busy={false} seasonal={seasonal} typing={typing} /></div>;
    const { container, rerender } = render(view(false));
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    expect(cat.querySelector('.lucide-cat')).not.toBeNull();
    expect(cat.querySelector('.winter-powder-air, .winter-cat-perched')).toBeNull();
    expect(typing.listen).not.toHaveBeenCalled();
    vi.advanceTimersByTime(4_277);
    expect(cat.hasAttribute('data-blinking')).toBe(false);
    const send = (type: string, x: number) => act(() => { cat.dispatchEvent(pointer(type, x, 420)); });
    send('pointerdown', 120);
    send('pointermove', 140);
    send('pointerup', 120);
    send('pointerdown', 120);
    send('pointercancel', 120);
    send('pointerup', 120);
    expect(cat.getAttribute('aria-expanded')).toBe('false');
    send('pointerdown', 120);
    send('pointerup', 122);
    expect(cat.getAttribute('aria-expanded')).toBe('true');
    rerender(view(true));
    expect(container.querySelector('.winter-powder-air')).not.toBeNull();
    expect(typing.listen).toHaveBeenCalledOnce();
    rerender(view(false));
    expect(typing.listen.mock.results[0].value).toHaveBeenCalledOnce();
    expect(container.querySelector('.winter-powder-air')).toBeNull();
    expect(container.querySelector('.winter-mascot')?.getAttribute('aria-expanded')).toBe('true');
  });

  it('opens and closes on an accessibility click without pointer events', () => {
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    act(() => cat.click());
    expect(cat.getAttribute('aria-expanded')).toBe('true');
    act(() => cat.click());
    expect(cat.getAttribute('aria-expanded')).toBe('false');
  });

  it('opens on a small click after the double-click interval and closes on the next click', () => {
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    const click = () => act(() => {
      cat.dispatchEvent(pointer('pointerdown', 120, 420));
      cat.dispatchEvent(pointer('pointerup', 122, 421));
      vi.advanceTimersByTime(321);
    });
    click();
    expect(cat.getAttribute('aria-expanded')).toBe('true');
    click();
    expect(cat.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps dragging and double-click petting from opening chat', () => {
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    act(() => {
      cat.dispatchEvent(pointer('pointerdown', 120, 420));
      document.dispatchEvent(pointer('pointermove', 150, 380));
      flushFrames();
      document.dispatchEvent(pointer('pointerup', 150, 380));
      vi.advanceTimersByTime(400);
    });
    expect(cat.getAttribute('aria-expanded')).toBe('false');
    act(() => {
      for (let i = 0; i < 2; i++) {
        cat.dispatchEvent(pointer('pointerdown', 120, 420));
        cat.dispatchEvent(pointer('pointerup', 120, 420));
        vi.advanceTimersByTime(100);
      }
      vi.advanceTimersByTime(400);
    });
    expect(cat.getAttribute('aria-expanded')).toBe('false');
  });

  it('blinks only at the scheduled boundaries and releases blinking when blurred or unmounted', async () => {
    const { container, unmount } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    vi.advanceTimersByTime(4_277);
    expect(cat.hasAttribute('data-blinking')).toBe(true);

    vi.mocked(document.hasFocus).mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    await Promise.resolve();
    expect(cat.hasAttribute('data-blinking')).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(cat.hasAttribute('data-blinking')).toBe(false);

    vi.mocked(document.hasFocus).mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await Promise.resolve();
    vi.advanceTimersByTime(4_277);
    expect(cat.hasAttribute('data-blinking')).toBe(true);
    unmount();
    expect(cat.hasAttribute('data-blinking')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('interrupts the bored glance on input and waits a full idle cycle before napping', () => {
    const { container } = render(<div><WinterMascot busy={false} /><input /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    vi.advanceTimersByTime(5_000);
    expect(cat.hasAttribute('data-bored')).toBe(true);
    container.querySelector('input')!.dispatchEvent(new Event('input'));
    expect(cat.hasAttribute('data-bored')).toBe(false);
    vi.advanceTimersByTime(7_000);
    expect(cat.hasAttribute('data-napping')).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(cat.hasAttribute('data-bored')).toBe(false);
    expect(cat.hasAttribute('data-napping')).toBe(true);
  });

  it('keeps the cat in hand when the task starts or stops mid-drag', () => {
    const { container, rerender } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;

    act(() => {
      document.dispatchEvent(pointer('pointerdown', 120, 420));
      document.dispatchEvent(pointer('pointermove', 140, 380));
      flushFrames();
    });
    expect(cat.hasAttribute('data-held')).toBe(true);

    rerender(<div><WinterMascot busy /></div>);
    expect(cat.hasAttribute('data-held')).toBe(true);
    expect(cat.hasAttribute('data-task-start')).toBe(true);

    rerender(<div><WinterMascot busy={false} /></div>);
    expect(cat.hasAttribute('data-task-done')).toBe(true);
    vi.advanceTimersByTime(12_000);
    expect(cat.hasAttribute('data-held')).toBe(true);
    expect(cat.hasAttribute('data-napping')).toBe(false);
  });

  it('reacts to committed typing without changing the cat position', () => {
    let typed: (() => void) | undefined;
    const typing = {
      caretLeft: () => 120,
      listen: (next: () => void) => { typed = next; return () => {}; },
    };
    const { container } = render(<div><WinterMascot busy={false} typing={typing} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;

    act(() => typed?.());
    expect(cat.hasAttribute('data-typing')).toBe(true);
    expect(cat.style.getPropertyValue('--winter-perch-left')).toBe('');

    vi.advanceTimersByTime(700);
    expect(cat.hasAttribute('data-typing')).toBe(false);
  });

  it('listens when the pointer pauses near the cat', () => {
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;

    act(() => {
      document.dispatchEvent(pointer('pointermove', 160, 420));
      flushFrames();
      vi.advanceTimersByTime(300);
    });

    expect(cat.hasAttribute('data-listening')).toBe(true);
  });

  it('opens the compact menu on the cat context menu', () => {
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;

    act(() => {
      cat.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 160, clientY: 420 }));
    });

    expect(cat.getAttribute('data-context-menu')).toBe('');
    expect(document.body.textContent).toContain('settings.appearance.limitedAppearance.menu.hideMascot');
    expect(document.body.textContent).toContain('settings.appearance.limitedAppearance.menu.closeAll');
    expect(document.body.textContent).toContain('settings.appearance.limitedAppearance.menu.openSettings');
  });

  it('keeps the cat static when mounted without focus and suspends idle work on blur', () => {
    vi.mocked(document.hasFocus).mockReturnValue(false);
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;
    expect(cat.hasAttribute('data-motion-paused')).toBe(true);
    vi.advanceTimersByTime(12_000);
    expect(cat.hasAttribute('data-napping')).toBe(false);

    vi.mocked(document.hasFocus).mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    expect(cat.hasAttribute('data-motion-paused')).toBe(false);
    vi.advanceTimersByTime(5_000);
    expect(cat.hasAttribute('data-bored')).toBe(true);

    vi.mocked(document.hasFocus).mockReturnValue(false);
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(12_000);
    expect(cat.hasAttribute('data-motion-paused')).toBe(true);
    expect(cat.matches('[data-bored], [data-napping]')).toBe(false);
  });

  it('does not start idle animation while the native window is hidden', () => {
    let setHidden: ((hidden: boolean) => void) | undefined;
    Object.assign(window, {
      electronAPI: {
        onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
          setHidden = listener;
          return () => {};
        },
      },
    });
    const { container, unmount } = render(<div><WinterMascot busy={false} /></div>);
    const cat = container.querySelector<HTMLElement>('.winter-mascot')!;

    act(() => setHidden?.(true));
    vi.advanceTimersByTime(12_000);
    expect(cat.hasAttribute('data-bored')).toBe(false);
    expect(cat.hasAttribute('data-napping')).toBe(false);

    act(() => setHidden?.(false));
    vi.advanceTimersByTime(5_000);
    expect(cat.hasAttribute('data-bored')).toBe(true);

    unmount();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });
});

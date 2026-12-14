// @vitest-environment jsdom

import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetLimitedAppearancePreferenceForTests, setLimitedAppearanceCatSkin } from '@/hooks/useLimitedAppearancePreference';
import { WinterMascot } from '../WinterMascot';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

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
  _resetLimitedAppearancePreferenceForTests();
  localStorage.clear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 400, 40, 40));
  Object.defineProperty(SVGElement.prototype, 'getScreenCTM', { configurable: true, value: () => null });
});

afterEach(() => {
  _resetLimitedAppearancePreferenceForTests();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (SVGElement.prototype as { getScreenCTM?: unknown }).getScreenCTM;
  frames = [];
});

describe('WinterMascot', () => {
  it('wears a saved cat skin and returns to the default black cat on reset', () => {
    setLimitedAppearanceCatSkin({
      name: '奶咖三花',
      pattern: 'calico',
      fur: '#4a3a32',
      eye: '#e7b45a',
      collar: '#b83f47',
      accent: '#d8895f',
      belly: '#f4e8d7',
      tag: '#e3e6ec',
    });
    const { container } = render(<div><WinterMascot busy={false} /></div>);
    expect(container.querySelector('.winter-cat-flank')?.getAttribute('fill')).toBe('#4a3a32');
    expect(container.querySelector('.winter-iris-color')?.getAttribute('fill')).toBe('#e7b45a');
    expect(container.querySelectorAll('.winter-skin-markings')).toHaveLength(2);

    act(() => setLimitedAppearanceCatSkin(null));
    expect(container.querySelector('.winter-cat-flank')?.getAttribute('fill')).toBe('var(--cat-fur, #1c1b21)');
    expect(container.querySelector('.winter-iris-color')).toBeNull();
    expect(container.querySelector('.winter-skin-markings')).toBeNull();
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

// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Globe } from 'lucide-react';
import { AppearanceMotionContext } from '@/appearance/AppearanceMotionContext';
import { installHiddenAnimationGate } from '@/lib/hiddenAnimationGate';
import { PluginNavIcon, PluginNavIconVisibilityContext } from '../PluginNavIcon';

vi.mock('@/hooks/useSelectedSourceIconScheme', () => ({ useSelectedSourceIconScheme: () => ({ current: null }) }));

const src = 'data:image/svg+xml;base64,YW5pbWF0ZWQ=';
const staticSrc = 'data:image/svg+xml;base64,c3RhdGlj';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('PluginNavIcon animation power saving', () => {
  it('uses the same image node while focus, visibility, reduced motion and sidebar visibility change', () => {
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    const tree = (visible = true, reduced = false) => <AppearanceMotionContext.Provider value={reduced}>
      <PluginNavIconVisibilityContext.Provider value={visible}>
        <button><PluginNavIcon src={src} staticSrc={staticSrc} fallback={Globe} size={16} /></button>
      </PluginNavIconVisibilityContext.Provider>
    </AppearanceMotionContext.Provider>;
    const { container, rerender } = render(tree());
    const img = container.querySelector('img')!;
    const assertSrc = (expected: string) => {
      expect(container.querySelector('img')).toBe(img);
      expect(img.getAttribute('src')).toBe(expected);
    };
    assertSrc(src);
    act(() => { focus.mockReturnValue(false); window.dispatchEvent(new Event('blur')); });
    assertSrc(staticSrc);
    act(() => { focus.mockReturnValue(true); window.dispatchEvent(new Event('focus')); });
    assertSrc(src);
    act(() => { visibility.mockReturnValue('hidden'); document.dispatchEvent(new Event('visibilitychange')); });
    assertSrc(staticSrc);
    act(() => { visibility.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange')); });
    assertSrc(src);
    rerender(tree(true, true));
    assertSrc(staticSrc);
    rerender(tree(false, false));
    assertSrc(staticSrc);
    rerender(tree());
    assertSrc(src);
  });

  it('resumes on native restore even when document visibility remains hidden, but not while unfocused', () => {
    const listeners = new Set<(hidden: boolean) => void>();
    const api = window.electronAPI;
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      onWindowHiddenChange: (listener: (hidden: boolean) => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } });
    const dispose = installHiddenAnimationGate();
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const native = (hidden: boolean) => act(() => { for (const listener of listeners) listener(hidden); });
    try {
      const { container, unmount } = render(<PluginNavIcon src={src} staticSrc={staticSrc} fallback={Globe} size={16} />);
      const img = container.querySelector('img')!;
      const assertSrc = (expected: string) => {
        expect(container.querySelector('img')).toBe(img);
        expect(img.getAttribute('src')).toBe(expected);
      };
      assertSrc(staticSrc);
      native(true);
      assertSrc(staticSrc);
      native(false);
      assertSrc(src);
      act(() => { focus.mockReturnValue(false); window.dispatchEvent(new Event('blur')); });
      assertSrc(staticSrc);
      native(false);
      assertSrc(staticSrc);
      act(() => { focus.mockReturnValue(true); window.dispatchEvent(new Event('focus')); });
      assertSrc(src);
      native(true);
      assertSrc(staticSrc);
      unmount();
      expect(listeners.size).toBe(1);
    } finally {
      dispose();
      delete (window as Window & { __xdtHiddenAnimationGateLastHidden?: boolean }).__xdtHiddenAnimationGateLastHidden;
      Object.defineProperty(window, 'electronAPI', { configurable: true, value: api });
    }
  });

  it('does not replace a navigation image without an animated variant', () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const { container } = render(<AppearanceMotionContext.Provider value={true}>
      <PluginNavIconVisibilityContext.Provider value={false}>
        <PluginNavIcon src={src} fallback={Globe} size={16} />
      </PluginNavIconVisibilityContext.Provider>
    </AppearanceMotionContext.Provider>);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(src);
  });
});

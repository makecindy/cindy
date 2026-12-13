// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Globe } from 'lucide-react';
import { AppearanceMotionContext } from '@/appearance/AppearanceMotionContext';
import { useSidebarIconMotion } from '@/components/sidebar/sidebarIconMotion';
import { PluginNavIcon } from '../PluginNavIcon';

vi.mock('@/hooks/useSelectedSourceIconScheme', () => ({ useSelectedSourceIconScheme: () => ({ current: null }) }));

const playableSrc = 'data:image/svg+xml,%3Csvg%3E%3C%2Fsvg%3E';
const staticSrc = 'data:image/svg+xml;base64,c3RhdGlj';
const playbackDurationMs = 180;

function Fixture({ reduced = false, variant = 'button', animated = true, inScope = true }: {
  reduced?: boolean; variant?: 'button' | 'menuitem'; animated?: boolean; inScope?: boolean;
}) {
  useSidebarIconMotion();
  const icon = <PluginNavIcon src={animated ? playableSrc : staticSrc} staticSrc={animated ? staticSrc : undefined}
    playbackDurationMs={animated ? playbackDurationMs : undefined} fallback={Globe} size={16} />;
  return <AppearanceMotionContext.Provider value={reduced}>
    <div data-sidebar-icon-motion={inScope ? '' : undefined}>
      {variant === 'button' ? <button>{icon}<span>Plugin</span></button> : <div role="menuitem" tabIndex={0}>{icon}</div>}
    </div>
  </AppearanceMotionContext.Provider>;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function completeImageLoad(image: HTMLImageElement) {
  const source = image.getAttribute('src')!;
  vi.spyOn(image, 'currentSrc', 'get').mockReturnValue(source);
  fireEvent.load(image);
}

describe('PluginNavIcon on-demand animation', () => {
  it('returns to the static image after leaving and replays using a fresh image URL', () => {
    const { container, getByRole } = render(<Fixture />);
    const button = getByRole('button');
    const image = container.querySelector('img')!;
    expect(image.getAttribute('src')).toBe(staticSrc);
    fireEvent.pointerOver(button);
    const first = image.getAttribute('src')!;
    expect(first).toMatch(/^data:image\/svg\+xml,/);
    expect(decodeURIComponent(first)).toContain('</svg><!--');
    fireEvent.pointerOver(image, { relatedTarget: button });
    expect(image.getAttribute('src')).toBe(first);
    fireEvent.pointerLeave(button);
    expect(image.getAttribute('src')).toBe(staticSrc);
    fireEvent.pointerOver(button);
    const second = image.getAttribute('src')!;
    expect(second).not.toBe(first);
    expect(decodeURIComponent(second)).toContain('</svg><!--');
    completeImageLoad(image);
    act(() => vi.advanceTimersByTime(playbackDurationMs - 1));
    expect(image.getAttribute('src')).toBe(second);
    act(() => vi.advanceTimersByTime(1));
    expect(image.getAttribute('src')).toBe(staticSrc);
    expect(container.querySelector('img')).toBe(image);
  });

  it('shares the system focus rules and stops when a menu item loses focus', () => {
    const { container, rerender, getByRole } = render(<Fixture />);
    fireEvent.focusIn(getByRole('button'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(staticSrc);
    rerender(<Fixture variant="menuitem" />);
    const item = getByRole('menuitem');
    fireEvent.focusIn(item);
    expect(container.querySelector('img')?.getAttribute('src')).not.toBe(staticSrc);
    fireEvent.focusOut(item);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(staticSrc);
  });

  it('does not start with Cindy motion off and cancels an existing playback when turned off', () => {
    const { container, getByRole, rerender } = render(<Fixture reduced />);
    const image = container.querySelector('img')!;
    fireEvent.pointerOver(getByRole('button'));
    expect(image.getAttribute('src')).toBe(staticSrc);
    rerender(<Fixture />);
    fireEvent.pointerOver(getByRole('button'));
    expect(image.getAttribute('src')).not.toBe(staticSrc);
    rerender(<Fixture reduced />);
    expect(image.getAttribute('src')).toBe(staticSrc);
  });

  it('honors the system reduced-motion preference', () => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const { container, getByRole } = render(<Fixture />);
    fireEvent.pointerOver(getByRole('button'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(staticSrc);
  });

  it('keeps ordinary images and images outside the motion scope static', () => {
    const { container, getByRole, rerender } = render(<Fixture animated={false} />);
    fireEvent.pointerOver(getByRole('button'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(staticSrc);
    rerender(<Fixture inScope={false} />);
    fireEvent.pointerOver(getByRole('button'));
    expect(container.querySelector('img')?.getAttribute('src')).toBe(staticSrc);
  });
});

// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Chromium has AnimationEvent; without it React DOM listens for the webkit
// alias and never sees the standard `animationend`. Defined before React loads.
vi.hoisted(() => {
  if (!('AnimationEvent' in globalThis)) Object.assign(globalThis, { AnimationEvent: class AnimationEvent extends Event {} });
});

import { ThemeBrandLockup } from '../ThemeBrandLockup';
import { ThemeSignature } from '../ThemeSignature';
import type { Theme } from '@/themes/types';
import type { ThemeSignatureDecoration } from '../../../../shared/themeDecorations';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const signature: ThemeSignatureDecoration = {
  viewBox: [0, 0, 120, 40],
  lines: ['M8 30 C30 4 50 36 70 12', 'M96 10 L96 11'],
  lineWidth: 3,
  writeMs: 1000,
};

describe('ThemeBrandLockup', () => {
  it('keeps the approved fixed slots and renders both custom assets', () => {
    const theme: Theme = {
      id: 'custom-local',
      name: 'Custom',
      type: 'light',
      colors: {},
      brand: {
        icon: { src: 'icon.png' },
        logo: { src: 'logo.png' },
      },
    };
    const view = render(<ThemeBrandLockup theme={theme} testId="brand" />);
    expect(view.getByTestId('brand').className).toContain('h-[50px]');
    expect(view.getByTestId('brand').className).toContain('gap-[9px]');
    expect(view.getByTestId('brand-icon').className).toContain('h-[50px]');
    expect(view.getByTestId('brand-icon').className).toContain('w-[50px]');
    expect(view.getByTestId('brand-icon').className).toContain('rounded-full');
    expect(view.getByTestId('brand-logo').className).toContain('h-[37.5px]');
    expect(view.getByTestId('brand-logo').className).toContain('w-[110px]');
    expect(view.getByTestId('brand-icon').querySelector('img')?.getAttribute('src')).toBe(
      'icon.png',
    );
    expect(view.getByTestId('brand-logo').querySelector('img')?.getAttribute('src')).toBe(
      'logo.png',
    );
  });

  it('uses alpha-visible bounds instead of transparent canvas dimensions', () => {
    const theme: Theme = {
      id: 'trimmed-local',
      name: 'Trimmed',
      type: 'light',
      colors: {},
      brand: {
        logo: {
          src: 'logo.png',
          visibleBounds: {
            x: 100,
            y: 100,
            width: 800,
            height: 200,
            sourceWidth: 1000,
            sourceHeight: 500,
          },
        },
      },
    };
    const view = render(<ThemeBrandLockup theme={theme} testId="brand" />);
    const image = view.getByTestId('brand-logo').querySelector('img') as HTMLImageElement;
    expect(image.style.width).toBe('137.5px');
    expect(image.style.height).toBe('68.75px');
    expect(Number.parseFloat(image.style.left)).toBeCloseTo(-13.75);
    expect(Number.parseFloat(image.style.top)).toBeCloseTo(-8.75);
  });

  it('retries a failed custom asset when refresh supplies a new object with the same src', () => {
    const makeTheme = (): Theme => ({
      id: 'retry-local',
      name: 'Retry',
      type: 'light',
      colors: {},
      brand: { icon: { src: 'same-icon.png' } },
    });
    const view = render(<ThemeBrandLockup theme={makeTheme()} testId="brand" />);
    const customImage = view.getByTestId('brand-icon').querySelector('img') as HTMLImageElement;

    fireEvent.error(customImage);
    expect(view.getByTestId('brand-icon').querySelector('img')?.getAttribute('src')).not.toBe(
      'same-icon.png',
    );

    view.rerender(<ThemeBrandLockup theme={makeTheme()} testId="brand" />);
    expect(view.getByTestId('brand-icon').querySelector('img')?.getAttribute('src')).toBe(
      'same-icon.png',
    );
  });

  // A package signature replaces the logo with the same vector the startup
  // stage writes; the new-chat page shows it static. Unit, real component.
  it('renders a theme signature statically in place of the logo', () => {
    const theme: Theme = { id: 'signed-local', name: 'Signed', type: 'light', colors: {},
      brand: { logo: { src: 'logo.png' } }, decorations: { signature } };
    const view = render(<ThemeBrandLockup theme={theme} testId="brand" />);
    const logo = view.getByTestId('brand-logo');
    expect(logo.querySelector('img')).toBeNull();
    expect(logo.querySelector('svg[role="img"]')?.getAttribute('aria-label')).toBe('Cindy');
    expect(logo.querySelectorAll('path')).toHaveLength(2);
    expect(logo.querySelector('mask')).toBeNull();
  });
});

/**
 * Real-client regression 2026-12-04: writing ended on a timer before the last
 * pen stroke finished, cutting the final dot short. The mask must stay until
 * every stroke reports its end, and a missed animationend must not leave the
 * signature masked. Unit, jsdom, fake timers only for the fallback.
 */
describe('ThemeSignature writing', () => {
  it('keeps writing until the last pen stroke ends, then drops the mask', () => {
    const view = render(<ThemeSignature signature={signature} write label="Cindy" />);
    const pens = Array.from(view.container.querySelectorAll<SVGPathElement>('mask path'));
    expect(pens.map(pen => [pen.getAttribute('class'), pen.style.animationDelay])).toEqual([
      ['cindy-signature-pen', '0ms'], ['cindy-signature-pen', '500ms'],
    ]);
    fireEvent.animationEnd(pens[0]);
    expect(view.container.querySelector('mask')).not.toBeNull();
    fireEvent.animationEnd(pens[1]);
    expect(view.container.querySelector('mask')).toBeNull();
    expect(view.container.querySelector('svg')?.hasAttribute('data-signature-writing')).toBe(false);
  });

  it.each([{ lines: ['M1 2 L3 4', 'M5 6 L7 8'] }, { lines: ['M1 2 L3 4'] }])('settles instead of replaying when a different signature takes over: $lines', ({ lines }) => {
    const view = render(<ThemeSignature signature={signature} write label="Cindy" />);
    expect(view.container.querySelector('mask')).not.toBeNull();
    view.rerender(<ThemeSignature signature={{ ...signature, lines }} write label="Cindy" />);
    expect(view.container.querySelector('mask')).toBeNull();
    expect(view.container.querySelector('g path')?.getAttribute('d')).toBe(lines[0]);
    view.rerender(<ThemeSignature signature={signature} write label="Cindy" />);
    expect(view.container.querySelector('mask')).toBeNull();
  });

  it('finishes from the fallback when stroke ends are never delivered', () => {
    vi.useFakeTimers();
    const view = render(<ThemeSignature signature={signature} write label="Cindy" />);
    act(() => { vi.advanceTimersByTime(1499); });
    expect(view.container.querySelector('mask')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(1); });
    expect(view.container.querySelector('mask')).toBeNull();
  });
});

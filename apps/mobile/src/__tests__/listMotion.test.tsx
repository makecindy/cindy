// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisclosureChevron, StatusSwap } from '@/session/listMotion';
import { listDisclosureMotion } from '@/theme/tokens';

const h = vi.hoisted(() => ({
  reduceMotion: false as boolean | null,
  views: [] as Array<{ entering: unknown; style: Record<string, unknown> | undefined }>,
}));

vi.mock('lucide-react-native', () => ({
  ChevronRight: () => <span data-icon="chevron-right" />,
}));

vi.mock('react-native-reanimated', () => ({
  default: {
    View: ({ children, entering, style }: {
      children?: React.ReactNode;
      entering?: unknown;
      style?: Record<string, unknown>;
    }) => {
      h.views.push({ entering, style });
      return <div data-entering={entering ? 'yes' : 'no'}>{children}</div>;
    },
  },
  cubicBezier: (...points: number[]) => ({ points }),
  Easing: { bezier: () => (t: number) => t },
  withTiming: (toValue: number) => toValue,
}));

vi.mock('@/hooks/useReduceMotion', () => ({
  getCachedReduceMotionEnabled: () => h.reduceMotion,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  h.reduceMotion = false;
  h.views.length = 0;
  host = document.createElement('div');
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
});

function renderStatus(statusKey: string | null) {
  act(() => {
    root.render(
      <StatusSwap statusKey={statusKey}>
        <i>{statusKey}</i>
      </StatusSwap>,
    );
  });
}

describe('StatusSwap', () => {
  it('lands without motion on first mount, so rows scrolled into view do not flash in', () => {
    renderStatus('running');
    expect(host.querySelector('[data-entering]')?.getAttribute('data-entering')).toBe('no');
    expect(host.textContent).toBe('running');
  });

  it('plays the entrance only when the status really changes after mount', () => {
    renderStatus('running');
    renderStatus('done');
    expect(host.querySelector('[data-entering]')?.getAttribute('data-entering')).toBe('yes');
    expect(host.textContent).toBe('done');
  });

  it('animates a status that appears on an already mounted row', () => {
    renderStatus(null);
    expect(host.innerHTML).toBe('');
    renderStatus('running');
    expect(host.querySelector('[data-entering]')?.getAttribute('data-entering')).toBe('yes');
  });

  it.each([true, null])('skips the entrance when reduce motion is %s', (preference) => {
    h.reduceMotion = preference;
    renderStatus('running');
    renderStatus('done');
    expect(host.querySelector('[data-entering]')?.getAttribute('data-entering')).toBe('no');
  });
});

describe('DisclosureChevron', () => {
  function renderChevron(open: boolean) {
    act(() => {
      root.render(<DisclosureChevron open={open} color="#000" size={22} />);
    });
    return h.views[h.views.length - 1]?.style;
  }

  it('rotates a single chevron with the list disclosure timing instead of swapping icons', () => {
    expect(renderChevron(false)).toMatchObject({
      transform: [{ rotate: '0deg' }],
      transitionProperty: 'transform',
      transitionDuration: listDisclosureMotion.duration,
    });
    expect(renderChevron(true)).toMatchObject({ transform: [{ rotate: '90deg' }] });
    expect(host.querySelectorAll('[data-icon="chevron-right"]')).toHaveLength(1);
  });

  it.each([true, null])('snaps to the end state when reduce motion is %s', (preference) => {
    h.reduceMotion = preference;
    expect(renderChevron(true)).toMatchObject({
      transform: [{ rotate: '90deg' }],
      transitionDuration: 0,
    });
  });
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { BrowserSplitDivider, useBrowserSplit } from '../BrowserSplit';
import type { TabState } from '../types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(cleanup);

const first: TabState = { id: 'a', kind: 'web-browser', state: {} };
const second: TabState = { id: 'b', kind: 'web-browser', state: {} };
const other: TabState = { id: 'c', kind: 'terminal', state: {} };
const initialProps = { session: 'one', tabs: [first, second, other], active: 'a', hydrated: true };

function setup() {
  return renderHook(
    ({ session, tabs, active, hydrated }) => useBrowserSplit(session, tabs, active, hydrated),
    { initialProps },
  );
}

describe('sidebar browser panes', () => {
  it('requires two browsers and keeps a single copy of each tab', () => {
    const { result, rerender } = setup();
    rerender({ ...initialProps, tabs: [first, other] });
    expect(result.current.splitBelow).toBeUndefined();
    rerender(initialProps);
    act(() => result.current.splitBelow?.('b'));
    expect(result.current.upperTabs).toEqual([first, other]);
    expect(result.current.bottom).toEqual(second);
    expect(result.current.splitBelow).toBeUndefined();
    act(() => result.current.swap());
    expect(result.current.bottom).toEqual(first);
    act(() => result.current.merge());
    expect(result.current.upperTabs).toEqual(initialProps.tabs);
    expect(result.current.pair).toBeUndefined();
  });

  it('keeps the pair local to its session and restores it after hydration', () => {
    const { result, rerender } = setup();
    act(() => result.current.splitBelow?.('a'));
    act(() => result.current.resize(64));
    rerender({ ...initialProps, active: 'c' });
    expect(result.current.pair).toBeUndefined();
    rerender({ ...initialProps, session: 'two' });
    expect(result.current.pair).toBeUndefined();
    rerender({ ...initialProps, tabs: [], hydrated: false });
    rerender({ ...initialProps, active: 'b' });
    expect(result.current.pair).toEqual({ top: 'b', bottom: 'a', ratio: 64 });
  });

  it.each([first, second])('dissolves when $id is closed or moved away', (tab) => {
    const { result, rerender } = setup();
    act(() => result.current.splitBelow?.('b'));
    rerender({ ...initialProps, tabs: initialProps.tabs.filter((t) => t !== tab) });
    expect(result.current.pair).toBeUndefined();
    rerender(initialProps);
    expect(result.current.pair).toBeUndefined();
  });

  it('keeps both regions accessible and supports resetting the divider', () => {
    const { result } = setup();
    act(() => result.current.splitBelow?.('b'));
    act(() => result.current.resize(99));
    expect(result.current.pair?.ratio).toBe(80);
    act(() => result.current.resize(0));
    expect(result.current.pair?.ratio).toBe(20);
    const { getByRole } = render(<BrowserSplitDivider ratio={20} resize={result.current.resize} />);
    const divider = getByRole('separator');
    fireEvent.keyDown(divider, { key: 'ArrowDown' });
    expect(result.current.pair?.ratio).toBe(25);
    fireEvent.doubleClick(divider);
    expect(result.current.pair?.ratio).toBe(50);
  });
});

import { createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { swipeRowPropsEqual } from '@/session/swipeRowPropsEqual';

const Probe = (props: { marker?: number; accessories?: ReactNode[]; badge?: ReactNode; onClick?: () => void }) => null;

const shared = { session: { id: 'cmp', status: 'active' }, onMarkRead: vi.fn() };

function row(children: ReactNode) {
  return { ...shared, children };
}

describe('swipeRowPropsEqual', () => {
  it('treats a changed callback anywhere inside nested children elements as a change', () => {
    const first = vi.fn();
    const second = vi.fn();
    const nested = (onClick: () => void) =>
      createElement('div', null, createElement('div', null, createElement('span', { onClick })));
    expect(swipeRowPropsEqual(row(nested(first)), row(nested(second)))).toBe(false);
    expect(swipeRowPropsEqual(
      row(createElement(Probe, { onClick: first })),
      row(createElement(Probe, { onClick: second })),
    )).toBe(false);
  });

  it('compares fresh nested children elements by reference', () => {
    const nested = () => createElement('div', null, createElement('span', null, 'pinned'));
    expect(swipeRowPropsEqual(row(nested()), row(nested()))).toBe(false);
  });

  it('keeps skipping when the nested children element is the same reference', () => {
    const nested = createElement('div', null, createElement('span', null, 'pinned'));
    const wrap = () => createElement('div', null, nested);
    expect(swipeRowPropsEqual(row(wrap()), row(wrap()))).toBe(true);
  });

  it('detects elements inside arrays and plain objects in child props', () => {
    const withAccessories = () => row(createElement(Probe, { accessories: [createElement('span', { key: 'a' })] }));
    expect(swipeRowPropsEqual(withAccessories(), withAccessories())).toBe(false);
    const withBadge = () => row(createElement(Probe, { badge: createElement('span') }));
    expect(swipeRowPropsEqual(withBadge(), withBadge())).toBe(false);
    const accessories = [createElement('span', { key: 'a' })];
    const shared = () => row(createElement(Probe, { accessories }));
    expect(swipeRowPropsEqual(shared(), shared())).toBe(true);
  });

  it('compares plain data props of the direct child by value', () => {
    const fresh = (marker: { value: number }) => row(createElement(Probe, { marker: marker.value }));
    expect(swipeRowPropsEqual(fresh({ value: 1 }), fresh({ value: 1 }))).toBe(true);
    expect(swipeRowPropsEqual(fresh({ value: 1 }), fresh({ value: 2 }))).toBe(false);
  });

  it('falls back to reference comparison for children that are not a single element', () => {
    expect(swipeRowPropsEqual(row('pinned'), row('pinned'))).toBe(true);
    expect(swipeRowPropsEqual(row('pinned'), row('other'))).toBe(false);
    expect(swipeRowPropsEqual(row([createElement('span', { key: 'a' })]), row([createElement('span', { key: 'a' })]))).toBe(false);
  });
});

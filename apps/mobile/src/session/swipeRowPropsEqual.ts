import { isValidElement, type ReactNode } from 'react';
import { homeRowPropsEqual } from './homeRowPropsEqual';

function holdsElement(value: unknown, seen: Set<object>): boolean {
  if (value === null || typeof value !== 'object') return false;
  if (isValidElement(value)) return true;
  if (seen.has(value)) return false;
  seen.add(value);
  const nested = Array.isArray(value) ? value : Object.values(value);
  return nested.some((entry) => holdsElement(entry, seen));
}

function propsHoldElement(value: unknown): boolean {
  try {
    return holdsElement(value, new Set<object>());
  } catch {
    return true;
  }
}

export function elementFreePropsEqual(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): boolean {
  const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
  for (const key of keys) {
    const a = previous[key];
    const b = next[key];
    if (Object.is(a, b)) continue;
    if (propsHoldElement(a) || propsHoldElement(b)) return false;
  }
  return homeRowPropsEqual(previous, next);
}

export function swipeRowPropsEqual<P extends { children?: ReactNode }>(previous: P, next: P): boolean {
  const prevChildren = previous.children;
  const nextChildren = next.children;
  if (!Object.is(prevChildren, nextChildren)) {
    if (!isValidElement(prevChildren) || !isValidElement(nextChildren)) return false;
    if (prevChildren.type !== nextChildren.type || prevChildren.key !== nextChildren.key) return false;
    if (!elementFreePropsEqual(
      prevChildren.props as Readonly<Record<string, unknown>>,
      nextChildren.props as Readonly<Record<string, unknown>>,
    )) return false;
  }
  return homeRowPropsEqual(
    { ...previous, children: undefined } as Readonly<Record<string, unknown>>,
    { ...next, children: undefined } as Readonly<Record<string, unknown>>,
  );
}

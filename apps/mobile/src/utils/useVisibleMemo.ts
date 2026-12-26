import { useRef, type DependencyList } from 'react';

const sameDeps = (before: DependencyList, after: DependencyList) =>
  before.length === after.length && before.every((value, index) => Object.is(value, after[index]));

export function useVisibleMemo<T>(visible: boolean, create: () => T, deps: DependencyList): T {
  const held = useRef<{ value: T; deps: DependencyList } | null>(null);
  if (held.current === null || (visible && !sameDeps(held.current.deps, deps))) {
    held.current = { value: create(), deps };
  }
  return held.current.value;
}

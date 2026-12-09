import { useCallback, useRef, useState, type SetStateAction } from 'react';
import { reuseJsonSnapshot } from './reuseJsonSnapshot';

export function useStableValue<T>(value: T, isEqual: (a: T, b: T) => boolean): T {
  const ref = useRef(value);
  if (!Object.is(ref.current, value) && !isEqual(ref.current, value)) {
    ref.current = value;
  }
  return ref.current;
}

export function useJsonSnapshotState<T>(initial: T | (() => T)) {
  const [value, publish] = useState(initial);
  const setValue = useCallback((update: SetStateAction<T>) => {
    publish(previous => reuseJsonSnapshot(previous,
      typeof update === 'function' ? (update as (previous: T) => T)(previous) : update));
  }, []);
  return [value, setValue] as const;
}

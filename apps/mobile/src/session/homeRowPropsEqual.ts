import { dataPropsEqual } from '@/utils/valueEquality';

export function homeRowPropsEqual(
  previous: Readonly<Record<string, unknown>>,
  next: Readonly<Record<string, unknown>>,
): boolean {
  for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
    const a = previous[key];
    const b = next[key];
    if ((typeof a === 'function' || typeof b === 'function'
      || key === 'swipe' || key === 'registry' || key === 'projectHeaderRefs' || key === 'homeScrollY')
      && !Object.is(a, b)) return false;
  }
  return dataPropsEqual(previous, next);
}

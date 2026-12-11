const ACTIVE_SCROLL_SAMPLE_MS = 250;
const PASSIVE_SCROLL_SAMPLE_MS = 1000;
const INTERACTIVE_SCROLL_FLAGS_MASK = 0b0111;

export function createScrollDebugSampler(now = () => performance.now()) {
  let lastAt = -Infinity;
  let lastFlags = -1;
  return (flags: number, finalSample: boolean): boolean => {
    const at = now();
    const minInterval = (flags & INTERACTIVE_SCROLL_FLAGS_MASK) === 0
      ? PASSIVE_SCROLL_SAMPLE_MS
      : ACTIVE_SCROLL_SAMPLE_MS;
    if (!finalSample && flags === lastFlags && at - lastAt < minInterval) return false;
    lastAt = at;
    lastFlags = flags;
    return true;
  };
}

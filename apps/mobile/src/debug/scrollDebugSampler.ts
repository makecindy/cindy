const ACTIVE_SCROLL_SAMPLE_MS = 250;
const PASSIVE_SCROLL_SAMPLE_MS = 1000;
/** Bits 0..2 mark interactive/reading-older state (dragging | momentum | readingOlder). */
const INTERACTIVE_SCROLL_FLAGS_MASK = 0b0111;

/**
 * Per-list sampling: retain interaction flag changes and final drag samples immediately,
 * sample active dragging/momentum/reading-older at up to 4 Hz, and throttle passive
 * non-interactive auto-follow scrolling to 1 Hz to keep debug logs compact.
 */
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

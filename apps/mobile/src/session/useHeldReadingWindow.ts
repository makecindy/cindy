import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { shouldHoldMobileReadingRow, type MobileReadingRows } from './messageHistoryAnchor';

const RELEASE_CHECK_MS = 80;
const SCROLL_STILL_MS = 160;

export function createMobileScrollMotion() {
  let offset: number | null = null;
  let movedAt = Number.NEGATIVE_INFINITY;
  return {
    note: (next: number, programmatic: boolean) => {
      if (next !== offset && !programmatic) movedAt = Date.now();
      offset = next;
    },
    isMoving: () => Date.now() - movedAt < SCROLL_STILL_MS,
  };
}

export interface MobileReadingWindowProps {
  items: readonly { key: string }[];
  detachedReading?: boolean;
  detachedReadingPosition?: unknown;
  focusedRequestKey?: MobileReadingRows['focusKey'];
  followLatestRequestKey?: MobileReadingRows['followKey'];
  remoteDeviceId?: string | null;
  scrollResetKey?: string | null;
  historyReceipt?: unknown;
  readingTailFresh?: boolean | (() => boolean);
  isSessionStreaming?: boolean;
  makerTurnRunning?: boolean;
  hasPendingInteraction?: boolean;
  loadEarlierProgressKey?: string | null;
  canLoadEarlier?: boolean;
  loadingEarlier?: boolean;
  onLoadEarlier?: unknown;
  onLoadNewer?: unknown;
  onExitDetachedReading?: unknown;
}

const WINDOW_FIELDS = [
  'items', 'detachedReading', 'detachedReadingPosition', 'historyReceipt', 'readingTailFresh', 'isSessionStreaming',
  'makerTurnRunning', 'hasPendingInteraction', 'loadEarlierProgressKey', 'canLoadEarlier', 'loadingEarlier',
  'onLoadEarlier', 'onLoadNewer', 'onExitDetachedReading',
] as const satisfies readonly (keyof MobileReadingWindowProps)[];

function readingRows(props: MobileReadingWindowProps): MobileReadingRows {
  return {
    detached: props.detachedReading === true,
    firstKey: props.items[0]?.key ?? null,
    viewportKey: JSON.stringify([props.remoteDeviceId, props.scrollResetKey]),
    focusKey: props.focusedRequestKey,
    followKey: props.followLatestRequestKey,
  };
}

export function useHeldReadingWindow<Props extends MobileReadingWindowProps>(
  incoming: Props,
  isScrolling: () => boolean,
  usesAppOwnedAnchor: boolean,
): Props {
  const committed = useRef(incoming);
  const [, setReleased] = useState(0);
  const hold = isScrolling()
    && shouldHoldMobileReadingRow(readingRows(committed.current), readingRows(incoming), usesAppOwnedAnchor);
  const shown = hold
    ? { ...incoming, ...Object.fromEntries(WINDOW_FIELDS.map(field => [field, committed.current[field]])) }
    : incoming;
  useLayoutEffect(() => { committed.current = shown; });
  useEffect(() => {
    if (!hold) return;
    const timer = setInterval(() => {
      if (!isScrolling()) setReleased(count => count + 1);
    }, RELEASE_CHECK_MS);
    return () => clearInterval(timer);
  }, [hold, isScrolling]);
  return shown;
}

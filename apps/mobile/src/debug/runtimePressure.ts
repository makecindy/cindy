import { getMobileMessageWebViewMetrics } from '../session/mobileMessageWebViewMetrics';
import { countHeldHistoryMessages, countRemoteHistoryHolders } from '../session/remoteHistoryViews';
import { countRemoteSessionStoreSubscribers } from '../session/remoteSessionStore';
import type { StallTiming } from './jsStallWatchdog';
import type { JsHeapSnapshot } from './jankMetrics';
import { readJsHeapSnapshot } from './runtimeHealth';

export type HeapContext = ReturnType<typeof readHeapContext>;
export type JsStallContext = ReturnType<typeof readJsStallContext> & Partial<StallTiming>;

export function readHeapContext(heap: JsHeapSnapshot) {
  return {
    ...countRemoteHistoryHolders(),
    heapSizeMiBTotal: heap.heapMb,
    externalMiBTotal: heap.externalMb,
    historyMessageCount: countHeldHistoryMessages(),
    storeSubscriberCount: countRemoteSessionStoreSubscribers(),
  };
}

export function readJsStallContext() {
  const heap = readJsHeapSnapshot();
  return {
    heapMiBTotal: heap?.usedMb,
    heapSizeMiBTotal: heap?.heapMb,
    externalMiBTotal: heap?.externalMb,
    gcCount: heap?.gcCount,
    historyConsumerCount: countRemoteHistoryHolders().historyConsumerCount,
    storeSubscriberCount: countRemoteSessionStoreSubscribers(),
    mountedWebViewCount: getMobileMessageWebViewMetrics().mounted,
  };
}

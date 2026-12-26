import { afterEach, expect, it, vi } from 'vitest';
import { registerMobileMessageWebView, resetMobileMessageWebViewMetrics } from '../session/mobileMessageWebViewMetrics';
import { remoteSessionStore } from '../session/remoteSessionStore';
import { readHeapContext, readJsStallContext } from './runtimePressure';

const MIB = 1024 * 1024;

afterEach(() => {
  vi.unstubAllGlobals();
  resetMobileMessageWebViewMetrics();
});

it('describes a stall with one engine reading and the current holders', () => {
  const getInstrumentedStats = vi.fn(() => ({
    js_allocatedBytes: 1_500 * MIB, js_heapSize: 1_700 * MIB, js_externalBytes: 18 * MIB, js_numGCs: 41,
  }));
  vi.stubGlobal('HermesInternal', { getInstrumentedStats });
  const subscribers = readJsStallContext().storeSubscriberCount;
  getInstrumentedStats.mockClear();
  registerMobileMessageWebView('mermaid');
  const release = remoteSessionStore.subscribe(() => undefined);
  try {
    expect(readJsStallContext()).toEqual({
      heapMiBTotal: 1_500, heapSizeMiBTotal: 1_700, externalMiBTotal: 18, gcCount: 41,
      historyConsumerCount: 0, storeSubscriberCount: subscribers + 1, mountedWebViewCount: 1,
    });
    expect(getInstrumentedStats).toHaveBeenCalledOnce();
  } finally {
    release();
  }
});

it('still describes the holders when the engine offers no heap reading', () => {
  expect(readJsStallContext()).toMatchObject({ heapMiBTotal: undefined, historyConsumerCount: 0, mountedWebViewCount: 0 });
  expect(readHeapContext({ usedMb: 900, heapMb: 1_000 })).toMatchObject({
    heapSizeMiBTotal: 1_000, externalMiBTotal: undefined, historyMessageCount: 0, historyConsumerCount: 0, detachedCount: 0,
  });
});

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLongTaskReader } from './longTaskTime';

const debugLog = vi.hoisted(() => vi.fn());
vi.mock('./mobileDebugLog', () => ({ mobileDebugLog: debugLog }));

type Entry = { startTime: number; duration: number };
let buffered: Entry[] = [];
let constructed = 0;
const registered = new Set<LongTaskObserver>();

class LongTaskObserver {
  static supportedEntryTypes = ['longtask'];
  private records: Entry[] = [];
  constructor() { constructed += 1; }
  observe(options: { type: string; buffered: boolean }) {
    if (options.type === 'longtask' && options.buffered) this.records.push(...buffered);
    registered.add(this);
  }
  takeRecords() { return this.records.splice(0); }
  disconnect() { registered.delete(this); }
}

beforeEach(() => {
  buffered = [];
  constructed = 0;
  registered.clear();
  vi.stubGlobal('PerformanceObserver', LongTaskObserver);
});

afterEach(() => { vi.unstubAllGlobals(); });

it('measures the part of the interval covered by long tasks without double counting nested ones', () => {
  buffered = [
    { startTime: 0, duration: 500 },
    { startTime: 900, duration: 1100 },
    { startTime: 1200, duration: 100 },
    { startTime: 1800, duration: 400 },
    { startTime: 2900, duration: 700 },
  ];
  expect(createLongTaskReader()(1000, 3000)).toBe(1300);
});

it('reports zero when no long task touches the interval', () => {
  buffered = [{ startTime: 0, duration: 900 }];
  expect(createLongTaskReader()(1000, 3000)).toBe(0);
});

it('leaves nothing registered between reads and reuses one observer', () => {
  buffered = [{ startTime: 1000, duration: 600 }];
  const read = createLongTaskReader();
  expect(constructed).toBe(0);
  for (let visit = 0; visit < 3; visit += 1) {
    expect(read(1000, 3000)).toBe(600);
    expect(registered.size).toBe(0);
  }
  expect(constructed).toBe(1);
});

it('returns unknown when the native buffer may have dropped part of the interval', () => {
  const fill = (startTime: number) => Array.from({ length: 200 }, (_, index) => ({ startTime: startTime + index * 60, duration: 60 }));
  buffered = fill(1001);
  expect(createLongTaskReader()(1000, 3000)).toBeUndefined();
  buffered = fill(1000);
  expect(createLongTaskReader()(1000, 3000)).toBe(2000);
  buffered = [...fill(1000), { startTime: 13_000, duration: 60 }];
  expect(createLongTaskReader()(1000, 3000)).toBeUndefined();
});

it('returns unknown when long tasks are unsupported', () => {
  vi.stubGlobal('PerformanceObserver', undefined);
  expect(createLongTaskReader()(1000, 3000)).toBeUndefined();
});

it('unregisters and stops reading after a failure', () => {
  const observe = vi.spyOn(LongTaskObserver.prototype, 'observe');
  vi.spyOn(LongTaskObserver.prototype, 'takeRecords').mockImplementationOnce(() => { throw new Error('unavailable'); });
  const read = createLongTaskReader();
  expect(read(1000, 3000)).toBeUndefined();
  expect(registered.size).toBe(0);
  expect(read(1000, 3000)).toBeUndefined();
  expect(observe).toHaveBeenCalledTimes(1);
  expect(debugLog).toHaveBeenCalledExactlyOnceWith('warn', 'performance', 'long task sampling stopped', { reason: 'read_failed' });
  vi.restoreAllMocks();
});

// Unit tier, real host collector + strict SDK + fake Electron ports.
// Gap: light auxiliary entries have no main renderer observer; host must record
// their lifecycle/process identity without granting them the main preload API.
// Minimal regressions: two windows sharing a PID, a hidden newly loaded window,
// or navigation while a heap request is pending. No real process/clock waiting.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { BrowserWindow, ProcessMetric } from 'electron';
import type { PerformanceObservation } from '@cindy/maker-shared/performance-observation';
import { configureCollectionPolicy, collectionDiagnostics, setCollectionSink } from '../collection-context';
import { ownedWindowMemoryRole, startWindowMemoryCollection, type WindowMemoryPorts } from '../collection-window-memory';

const rows: PerformanceObservation[] = [];
beforeEach(() => {
  vi.useFakeTimers(); vi.stubEnv('CINDY_PERFORMANCE_COLLECTION', '1'); vi.stubEnv('CINDY_PERFORMANCE_CONFIG', '');
  configureCollectionPolicy(); rows.length = 0; setCollectionSink(event => rows.push(event));
});
afterEach(() => { setCollectionSink(undefined); vi.unstubAllEnvs(); configureCollectionPolicy(); vi.useRealTimers(); });
function windowFixture(id: number, query = '', pid = id * 10) {
  let attached = false;
  const state = { destroyed: false, visible: false, minimized: false, trusted: true, pid, birth: 1000 + pid, query };
  const debug = Object.assign(new EventEmitter(), {
    isAttached: () => attached,
    attach: vi.fn(() => { attached = true; }),
    detach: vi.fn(() => { attached = false; debug.emit('detach', {}, 'target_closed'); }),
    sendCommand: vi.fn(async (): Promise<unknown> => ({ usedSize: 120, totalSize: 200, backingStorageSize: 30, embedderHeapUsedSize: 40 })),
  });
  const contents = Object.assign(new EventEmitter(), { id: id + 100,
    isDestroyed: () => state.destroyed, getOSProcessId: () => state.pid,
    getURL: () => 'file:///app/index.html?' + state.query, debugger: debug });
  const window = Object.assign(new EventEmitter(), { id, webContents: contents,
    isDestroyed: () => state.destroyed, isVisible: () => state.visible, isMinimized: () => state.minimized });
  return { window: window as unknown as BrowserWindow, contents, debug, state,
    metric: () => ({ pid: state.pid, creationTime: state.birth, memory: { workingSetSize: 12, privateBytes: 8 } }) as ProcessMetric,
    foreignAttach: () => { attached = true; } };
}
function fixture(...initial: ReturnType<typeof windowFixture>[]) {
  const windows = [...initial]; let created: ((win: BrowserWindow) => void) | undefined;
  const unsubscribe = vi.fn(() => { created = undefined; });
  const ports: WindowMemoryPorts = {
    getWindows: vi.fn(() => windows.filter(t => !t.state.destroyed).map(t => t.window)),
    getMetrics: vi.fn(() => [...new Map(windows.filter(t => !t.state.destroyed).map(t => [t.state.pid, t.metric()])).values()]),
    getMainWindow: () => initial[0]?.window ?? null,
    isOwnedWindow: win => windows.some(t => t.window === win && t.state.trusted),
    onWindowCreated: vi.fn(listener => { created = listener; return unsubscribe; }),
  };
  return { ports, unsubscribe, add: (t: ReturnType<typeof windowFixture>) => { windows.push(t); created?.(t.window); } };
}
const memory = () => rows.filter(row => row.eventName === 'window.memory');
const heaps = () => rows.filter(row => row.eventName === 'renderer.heap-probe');

it('continuously covers main and hidden auxiliary windows without adding their shared process totals', async () => {
  const main = windowFixture(1), aux = windowFixture(2, 'quotaTray=1', main.state.pid); aux.state.birth = main.state.birth;
  const f = fixture(main, aux), collector = startWindowMemoryCollection(f.ports, { heapProbeEnabled: true });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(memory()).toHaveLength(2); expect(heaps()).toHaveLength(2);
    expect(memory().map(e => e.attributes?.role)).toEqual(['main', 'quota-tray']);
    expect(memory().every(e => e.attributes?.visible === false && e.attributes?.memoryScope === 'process-shared-by-windows')).toBe(true);
    expect(memory()[1].measurements).toContainEqual(expect.objectContaining({ name: 'workingSet', value: 12 * 1024 }));
    await vi.advanceTimersByTimeAsync(60000);
    expect(heaps()).toHaveLength(6); // one probe per window per interval, not duplicate timers
    expect(collector.coverage()).toMatchObject({ eligibleWindows: 2, coveredWindows: 2, missingWindowIds: [] });
    expect(collector.coverage().active.map(e => e.successfulHeapSamples)).toEqual([3, 3]);
    expect(collectionDiagnostics()['invalid-event'] ?? 0).toBe(0);
    expect(JSON.stringify(memory())).not.toContain('file:///');
  } finally { collector.close(); }
  expect(f.unsubscribe).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0);
  expect(main.contents.listenerCount('did-finish-load')).toBe(0);
});

it('adopts a late hidden document, keeps visibility transitions, and seals a real close', async () => {
  const main = windowFixture(3), late = windowFixture(4, 'sidebarWindow=1&sidebarTabWindow=1');
  late.state.trusted = false;
  const f = fixture(main), collector = startWindowMemoryCollection(f.ports);
  try {
    f.add(late); expect(memory()).toHaveLength(1);
    late.state.trusted = true; late.contents.emit('did-finish-load'); await vi.advanceTimersByTimeAsync(0);
    late.state.visible = true; late.window.emit('show');
    late.state.visible = false; late.window.emit('hide');
    late.state.destroyed = true; late.window.emit('closed');
    const events = memory().filter(e => e.attributes?.webContentsId === late.contents.id);
    expect(events.map(e => e.attributes?.phase)).toEqual(['loaded', 'shown', 'hidden', 'window-closed']);
    expect(events.at(-1)?.attributes).toMatchObject({ role: 'sidebar-tab', pid: 40, processCreatedAt: 1040 });
    expect(events.at(-1)?.measurements[0]).toMatchObject({ value: null, missingReason: 'lifecycle-only' });
    expect(collector.coverage().retired).toHaveLength(1);
    expect(late.debug.attach).not.toHaveBeenCalled();
  } finally { collector.close(); }
});

it('revokes a navigating generation and never accepts its late heap as the replacement document', async () => {
  const main = windowFixture(5), f = fixture(main); let finish!: (value: unknown) => void;
  main.debug.sendCommand.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const collector = startWindowMemoryCollection(f.ports, { heapProbeEnabled: true });
  try {
    main.contents.emit('did-start-navigation', {}, 'https://untrusted.invalid', false, true);
    main.state.trusted = false; main.contents.emit('did-finish-load');
    finish({ usedSize: 987654, totalSize: 999999, backingStorageSize: 1, embedderHeapUsedSize: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(heaps().some(e => e.measurements.some(m => m.value === 987654))).toBe(false);
    expect(collector.coverage().coveredWindows).toBe(0);
    main.state.pid = 55; main.state.birth = 1055; main.state.trusted = true; main.contents.emit('did-finish-load');
    await vi.advanceTimersByTimeAsync(0);
    expect(collector.coverage().active[0]).toMatchObject({ generation: 2, pid: 55, processCreatedAt: 1055, successfulHeapSamples: 1 });
    main.foreignAttach(); await collector.sample();
    expect(collector.coverage().active[0].lastHeapStatus).toBe('debugger-busy');
    expect(main.debug.isAttached()).toBe(true);
  } finally { collector.close(); }
  expect(main.debug.isAttached()).toBe(true); // never detach somebody else's debugger
});

it.each([{ enabled: false }, { capabilities: { D01: false } }, { modules: { 'desktop.renderer': false } }])('disabled policy creates no observers or timers: %j', async policy => {
  configureCollectionPolicy(policy);
  const f = fixture(windowFixture(6)), collector = startWindowMemoryCollection(f.ports, { heapProbeEnabled: true });
  await collector.sample(); expect(collector.coverage().enabled).toBe(false); collector.close();
  expect(f.ports.getWindows).not.toHaveBeenCalled(); expect(f.ports.getMetrics).not.toHaveBeenCalled();
  expect(f.ports.onWindowCreated).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0); expect(rows).toHaveLength(0);
});

it('keeps finite roles and treats unknown or data-bearing queries as other-owned', () => {
  const win = windowFixture(7, 'secondaryWindow=1&spare=1&sessionId=private');
  expect(ownedWindowMemoryRole(win.window, null)).toBe('secondary-spare');
  win.state.query = 'remoteDesktopViewer=1'; expect(ownedWindowMemoryRole(win.window, null)).toBe('remote-desktop');
  win.state.query = 'sessionId=private'; expect(ownedWindowMemoryRole(win.window, null)).toBe('other-owned');
});

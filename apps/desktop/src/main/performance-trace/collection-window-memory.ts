import type { BrowserWindow, ProcessMetric } from 'electron';
import type { EventEmitter } from 'node:events';
import { collectionEnabled, metric, observeCollection } from './collection-context';
import { startRendererHeapProbe, type RendererHeapProbeReceipt } from './collection-renderer-heap';

type WindowRole = 'main' | 'secondary-spare' | 'secondary' | 'quota-tray' | 'resource-usage'
  | 'sidebar-tab' | 'sidebar' | 'cloud-login' | 'recording-preview' | 'remote-desktop'
  | 'screenshot' | 'screenshot-editor' | 'screenshot-pin' | 'voice-overlay' | 'other-owned';
type Phase = 'observed' | 'sample' | 'shown' | 'hidden' | 'minimized' | 'restored' | 'navigation'
  | 'loaded' | 'renderer-gone' | 'window-closed' | 'no-longer-owned' | 'collector-stopped';
export interface WindowMemoryPorts {
  getWindows(): BrowserWindow[];
  getMetrics(): ProcessMetric[];
  getMainWindow(): BrowserWindow | null;
  /** Host-created BrowserWindow AND current trusted Cindy document. Not renderer-reported identity. */
  isOwnedWindow(win: BrowserWindow): boolean;
  onWindowCreated(listener: (win: BrowserWindow) => void): () => void;
}
interface Identity { browserWindowId: number; webContentsId: number; pid: number | null; processCreatedAt: number | null; role: WindowRole }
interface State {
  win: BrowserWindow; generation: number; last?: Identity; samples: number;
  probe?: ReturnType<typeof startRendererHeapProbe>; lastProbe?: RendererHeapProbeReceipt;
  heapSamples: number; successfulHeapSamples: number; removers: Array<() => void>;
}

/** Finite role labels only. URL, title, route, task IDs and query values never leave Main. */
export function ownedWindowMemoryRole(win: BrowserWindow, main: BrowserWindow | null): WindowRole {
  if (win === main) return 'main';
  try {
    const params = new URL(win.webContents.getURL()).searchParams;
    const is = (key: string) => params.get(key) === '1';
    if (is('secondaryWindow')) return is('spare') ? 'secondary-spare' : 'secondary';
    if (is('quotaTray')) return 'quota-tray';
    if (is('resourceUsageWindow')) return 'resource-usage';
    if (is('sidebarTabWindow')) return 'sidebar-tab';
    if (is('sidebarWindow')) return 'sidebar';
    if (is('cloudLoginWindow')) return 'cloud-login';
    if (is('recordingPreview')) return 'recording-preview';
    if (is('remoteDesktopViewer')) return 'remote-desktop';
    if (is('regionScreenshotPin')) return 'screenshot-pin';
    if (is('regionScreenshotEditor')) return 'screenshot-editor';
    if (is('regionScreenshot')) return 'screenshot';
    if (params.get('view') === 'voice-input-overlay') return 'voice-overlay';
  } catch { /* No guessed role from a missing document. */ }
  return 'other-owned';
}

/** Host-side memory coverage includes lightweight windows without widening their IPC.
 * OS values are process-level and repeat for windows sharing a PID. Never sum by window.
 * Optional fixed-command heap probes share the existing debugger-ownership boundary.
 */
export function startWindowMemoryCollection(ports: WindowMemoryPorts, options: { heapProbeEnabled?: boolean; intervalMs?: number } = {}) {
  const admitted = () => collectionEnabled('D01', 'desktop.renderer');
  const entries = new Map<BrowserWindow, State>();
  const retired: ReturnType<typeof receipt>[] = [];
  let stopped = false, observed = 0, retiredCount = 0;
  const trusted = (win: BrowserWindow) => {
    try { return !win.isDestroyed() && !win.webContents.isDestroyed() && ports.isOwnedWindow(win); }
    catch { return false; }
  };
  function receipt(state: State) {
    return { ...state.last, generation: state.generation, samples: state.samples,
      heapSamples: state.heapSamples, successfulHeapSamples: state.successfulHeapSamples,
      lastHeapStatus: state.lastProbe?.status ?? (options.heapProbeEnabled ? 'not-yet-sampled' : 'disabled'),
      lastProbeId: state.lastProbe?.probeId ?? null };
  }
  const coverage = () => {
    const eligible = stopped || !admitted() ? [] : ports.getWindows().filter(trusted);
    return { boundary: 'host-owned-window-memory-not-renderer-observer-registration',
      enabled: admitted(), heapProbeEnabled: options.heapProbeEnabled === true,
      eligibleWindows: eligible.length, coveredWindows: eligible.filter(win => entries.get(win)?.last).length,
      missingWindowIds: eligible.filter(win => !entries.get(win)?.last).map(win => win.id),
      observedGenerations: observed, retiredGenerations: retiredCount,
      active: [...entries.values()].filter(s => s.last).map(receipt), retired: [...retired],
      retiredHistoryTruncated: retiredCount > retired.length };
  };
  if (!admitted()) return { sample: async () => {}, coverage, close() {} };
  function retire(state: State) {
    state.probe?.close(); state.probe = undefined;
    if (state.last) { retired.push(receipt(state)); retiredCount++; if (retired.length > 256) retired.shift(); }
    state.last = undefined; state.lastProbe = undefined; state.samples = 0; state.heapSamples = 0; state.successfulHeapSamples = 0;
  }
  function emit(state: State, phase: Phase, metrics?: ProcessMetric[]) {
    if (!admitted() || stopped) return;
    const win = state.win;
    const live = trusted(win) && !['renderer-gone', 'window-closed', 'collector-stopped', 'no-longer-owned'].includes(phase);
    let row: ProcessMetric | undefined, visible: boolean | null = null, minimized: boolean | null = null;
    if (live) {
      const pid = win.webContents.getOSProcessId();
      const matches = (metrics ?? ports.getMetrics()).filter(item => item.pid === pid);
      row = matches.length === 1 ? matches[0] : undefined;
      const birth = row?.creationTime;
      const identity: Identity = { browserWindowId: win.id, webContentsId: win.webContents.id,
        pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
        processCreatedAt: typeof birth === 'number' && Number.isFinite(birth) && birth > 0 ? birth : null,
        role: ownedWindowMemoryRole(win, ports.getMainWindow()) };
      if (state.last && (state.last.pid !== identity.pid || state.last.processCreatedAt !== identity.processCreatedAt)) {
        retire(state); state.generation++;
      }
      if (!state.last) observed++;
      state.last = identity;
      visible = win.isVisible(); minimized = win.isMinimized(); state.samples++;
    }
    if (!state.last) return;
    const memory = row?.memory as { workingSetSize?: number; privateBytes?: number } | undefined;
    observeCollection('window.memory', 'D01', [
      metric('workingSet', memory?.workingSetSize === undefined ? null : memory.workingSetSize * 1024, 'bytes', live ? 'process-metrics-unavailable' : 'lifecycle-only'),
      metric('privateCommit', memory?.privateBytes === undefined ? null : memory.privateBytes * 1024, 'bytes', live ? 'process-metrics-unavailable' : 'lifecycle-only'),
    ], { ...state.last, generation: state.generation, phase, visible, minimized,
      identityStatus: state.last.pid !== null && state.last.processCreatedAt !== null ? 'collected' : 'unavailable',
      memoryScope: 'process-shared-by-windows', heapProbeEnabled: options.heapProbeEnabled === true });
  }
  function safeEmit(state: State, phase: Phase, metrics?: ProcessMetric[]) {
    try { emit(state, phase, metrics); } catch { /* Window lifetime races do not change product lifecycle. */ }
  }
  async function sampleState(state: State, phase: Phase, metrics?: ProcessMetric[]) {
    if (stopped || !admitted()) return;
    if (!trusted(state.win)) {
      if (state.last) { safeEmit(state, 'no-longer-owned'); retire(state); state.generation++; }
      return;
    }
    safeEmit(state, phase, metrics);
    if (options.heapProbeEnabled && state.last) {
      const generation = state.generation;
      state.probe ??= startRendererHeapProbe(() => trusted(state.win) ? state.win.webContents : null,
        ports.getMetrics, { enabled: true, manual: true, onSample: result => {
          if (state.generation !== generation || result.status === 'late-completion') return;
          state.lastProbe = result; state.heapSamples++;
          if (result.status === 'collected') state.successfulHeapSamples++;
        } });
      await state.probe.sample();
    }
  }
  function watch(win: BrowserWindow) {
    if (stopped || entries.has(win) || win.isDestroyed()) return;
    const state: State = { win, generation: 1, samples: 0, heapSamples: 0, successfulHeapSamples: 0, removers: [] };
    entries.set(win, state);
    const listen = (target: EventEmitter, name: string, fn: (...args: unknown[]) => void) => {
      target.on(name, fn); state.removers.push(() => target.removeListener(name, fn));
    };
    const forget = () => {
      safeEmit(state, 'window-closed'); retire(state);
      for (const remove of state.removers.splice(0)) remove(); entries.delete(win);
    };
    for (const [name, phase] of [['show','shown'],['hide','hidden'],['minimize','minimized'],['restore','restored']] as const)
      listen(win, name, () => { safeEmit(state, phase); });
    listen(win, 'closed', forget);
    listen(win.webContents, 'destroyed', forget);
    listen(win.webContents, 'did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (inPlace || !mainFrame) return;
      safeEmit(state, 'navigation'); retire(state); state.generation++;
    });
    listen(win.webContents, 'did-finish-load', () => { void sampleState(state, 'loaded'); });
    listen(win.webContents, 'render-process-gone', () => { safeEmit(state, 'renderer-gone'); retire(state); state.generation++; });
  }
  async function sample() {
    if (stopped || !admitted()) return;
    try {
      const windows = ports.getWindows(), metrics = ports.getMetrics();
      windows.forEach(watch);
      await Promise.all([...entries.values()].map(state => sampleState(state, state.last ? 'sample' : 'observed', metrics)));
    } catch { /* OS API failure leaves explicit missing coverage, never product failure. */ }
  }
  const unsubscribe = ports.onWindowCreated(win => { watch(win); const state = entries.get(win); if (state) void sampleState(state, 'observed'); });
  void sample();
  const timer = setInterval(() => { void sample(); }, options.intervalMs ?? 30_000); timer.unref?.();
  return { sample, coverage, close() {
    if (stopped) return;
    clearInterval(timer); unsubscribe();
    for (const state of entries.values()) {
      safeEmit(state, 'collector-stopped'); retire(state);
      for (const remove of state.removers.splice(0)) remove();
    }
    entries.clear(); stopped = true;
  } };
}

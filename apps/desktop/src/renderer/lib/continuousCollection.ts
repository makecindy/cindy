import { collectionEnabled as policyEnabled, pointNames, resolveCollectionPolicy, type EffectiveCollectionPolicy } from '@cindy/maker-shared/performance-sdk';
import { performanceCatalog } from '@cindy/maker-shared/performance-catalog';
import type { PerformanceCapabilityId } from '@cindy/maker-shared/performance-observation';
import type { RefCallback } from 'react';
import type { RendererCollectionEvent } from '../../shared/performanceTrace';

let activeRecord: ((name: RendererCollectionEvent['name'], values?: Partial<RendererCollectionEvent>) => void) | undefined;
let activePolicy:EffectiveCollectionPolicy|undefined;
const rendererPoints=new Map(performanceCatalog.filter(point=>point.renderer).flatMap(point=>pointNames(point).map(name=>[name,point] as const)));
export const continuousCollectionEnabled = (capability?:PerformanceCapabilityId,module='desktop.renderer') => !!activeRecord && !!activePolicy && (capability?policyEnabled(activePolicy,{capability,module}):activePolicy.enabled);
export function recordContinuousCollection(name: RendererCollectionEvent['name'], values: Partial<RendererCollectionEvent> = {}): void {
  activeRecord?.(name, values);
}
let producerSequence = 0;
const operationWindows=new Map<string,string>();
let inputSequence=0;
type DatabaseReceipt = { operationId: string; at: number; generation: number; renderRef?: RefCallback<HTMLElement> };
let databaseGeneration = 0;
const databaseRows = new WeakMap<object, DatabaseReceipt>();
const mountedDatabaseRows = new WeakMap<HTMLElement, Map<HTMLElement, DatabaseReceipt>>();
const pendingDatabaseRenderRoots = new WeakSet<HTMLElement>();
const renderedQueries = new Set<string>();
/** Attach only to exact returned row objects; rejected/stale pages cannot get a receipt. */
export function bindDatabaseResultRows(rows: readonly object[], operationId: string | undefined): void {
  if (!operationId || !continuousCollectionEnabled('D05','desktop.database')) return;
  const receipt = { operationId, at: performance.now(), generation: databaseGeneration };
  databaseRows.set(rows,receipt);
  for (const row of rows) databaseRows.set(row,receipt);
}
export function inheritDatabaseResultIdentity<T extends object>(source: object, target: T): T {
  const receipt = databaseRows.get(source);
  if (receipt?.generation === databaseGeneration) databaseRows.set(target, receipt);
  return target;
}
/** Exact accepted result version; zero rows means accepted empty query result, not a DOM claim. */
export function noteDatabaseResultAccepted(rows: readonly object[]): void {
  const receipt = databaseRows.get(rows);
  if (receipt?.generation !== databaseGeneration) return;
  recordContinuousCollection('db.result-accepted',{operationId:receipt.operationId,count:rows.length,durationMs:performance.now()-receipt.at});
}
/** Bind the exact accepted row to its committed DOM element, including nested work rows. */
export function databaseRenderedRowRef(row: object): RefCallback<HTMLElement> | undefined {
  const receipt = databaseRows.get(row);
  if (receipt?.generation !== databaseGeneration || !continuousCollectionEnabled('D05', 'desktop.database')) return;
  return receipt.renderRef ??= element => {
    if (!element || receipt.generation !== databaseGeneration || renderedQueries.has(receipt.operationId)) return;
    const root = element.closest<HTMLElement>('[data-scroll-container]');
    if (!root) return;
    let rows = mountedDatabaseRows.get(root);
    if (!rows) mountedDatabaseRows.set(root, rows = new Map());
    rows.set(element, receipt);
    // Virtualized rows can mount in a child-only commit, without the owner layout effect.
    if (!pendingDatabaseRenderRoots.has(root)) {
      pendingDatabaseRenderRoots.add(root);
      queueMicrotask(() => {
        if (pendingDatabaseRenderRoots.has(root)) noteDatabaseRendered(root);
      });
    }
    return () => { rows.delete(element); };
  };
}

export function noteDatabaseRendered(root: HTMLElement | null): void {
  if (!root) return;
  pendingDatabaseRenderRoots.delete(root);
  if (!continuousCollectionEnabled('D05', 'desktop.database')) return;
  const rows = mountedDatabaseRows.get(root);
  if (!rows?.size) return;
  const now = performance.now();
  let viewport: DOMRect | undefined;
  for (const [element, receipt] of rows) {
    if (receipt.generation !== databaseGeneration || now - receipt.at > 120_000 || renderedQueries.has(receipt.operationId)) {
      rows.delete(element);
      continue;
    }
    if (element.closest('[data-message-placeholder],[aria-hidden="true"]')) continue;
    viewport ??= root.getBoundingClientRect();
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
    recordContinuousCollection('db.render-proxy', { operationId: receipt.operationId, durationMs: now - receipt.at, count: 1 });
    rows.delete(element);
    renderedQueries.add(receipt.operationId);
    if (renderedQueries.size > 128) renderedQueries.delete(renderedQueries.values().next().value!);
  }
}
/** Independent of explicit CPU recording; observes empty-composer input without reading it. */
export function installContinuousCollection(send: (events: RendererCollectionEvent[]) => void): () => void {
  const policy=window.electronAPI?.performanceTrace?.collectionPolicy?.()??resolveCollectionPolicy({defaultEnabled:true});
  const gate=(capability:PerformanceCapabilityId,module:string)=>policyEnabled(policy,{capability,module});
  const inputEnabled=gate('D03','desktop.renderer'),resourceEnabled=gate('D01','desktop.renderer'),dbEnabled=gate('D05','desktop.database'),streamEnabled=gate('D11','desktop.stream');
  const integrityEnabled=[...rendererPoints.values()].some(point=>point.essential&&policyEnabled(policy,point));
  if(!policy.enabled||(!inputEnabled&&!resourceEnabled&&!dbEnabled&&!streamEnabled&&!integrityEnabled))return ()=>{};
  activePolicy=policy;
  let queue: RendererCollectionEvent[] = [], dropped = 0, composing = false, stopped = false, transportFailed = false;
  const frames = new Set<number>();
  const record = (name: RendererCollectionEvent['name'], values: Partial<RendererCollectionEvent> = {}) => {
    const point=rendererPoints.get(name);if(!point||!policyEnabled(policy,point))return;
    const eventSequence = ++producerSequence;
    const currentWindow=window.electronAPI?.performanceTrace?.collectionWindowId?.();
    if(values.operationId && currentWindow && !operationWindows.has(values.operationId)){operationWindows.set(values.operationId,currentWindow);if(operationWindows.size>8192)operationWindows.delete(operationWindows.keys().next().value!);}
    const collectionWindowId=values.operationId?operationWindows.get(values.operationId)??currentWindow:currentWindow;
    queue.push({ name, at: performance.now(), origin: performance.timeOrigin, hidden: document.hidden, collectionWindowId, ...values, sequence: eventSequence });
    // 64 is the IPC packet limit, not a per-second observation quota. Flush a
    // full packet immediately; the heartbeat still drains low-volume tails.
    // Retained queue size and Main's validated packet bound stay unchanged.
    if (queue.length === 64) flush();
  };
  activeRecord = record;
  const stopDb = dbEnabled ? window.electronAPI?.performanceTrace?.onDbDelivery?.((sessionId, operationId, durationMs) => {
    record('db.delivery', { operationId, durationMs });
    // Roundtrip receipt only. It cannot claim that the result entered the store.
  }) : undefined;
  function flush() { const batch = queue; queue = []; if (batch.length) { try { send(batch); } catch { dropped += batch.length; transportFailed = true; } } }
  const stopFlush=window.electronAPI?.performanceTrace?.onCollectionFlush?.(()=>{
    flush();
    // Only the control barrier reports failure by throwing; ordinary producers
    // and page disposal remain isolated from transport exceptions.
    if(transportFailed)throw Error('collection-transport-failed');
  });
  const input = (event: Event) => {
    const started = performance.now();
    const operationId = `input:${Math.trunc(performance.timeOrigin)}:${++inputSequence}`;
    const delay = event.timeStamp >= 0 && event.timeStamp <= started ? started - event.timeStamp : undefined;
    record('input.handler', { operationId, durationMs: delay, composing });
    if (frames.size >= 16) { dropped++; return; }
    const frame = requestAnimationFrame(() => { frames.delete(frame); if (!stopped) record('input.raf-proxy', { operationId, durationMs: performance.now() - started, composing }); });
    frames.add(frame);
  };
  const compositionStart = () => { composing = true; };
  const compositionEnd = () => { composing = false; };
  if(inputEnabled){document.addEventListener('beforeinput', input, true);
  document.addEventListener('compositionstart', compositionStart, true);
  document.addEventListener('compositionend', compositionEnd, true);}
  let due = performance.now() + 1000;
  const timer = setInterval(() => {
    const now = performance.now(); record('renderer.heartbeat', { durationMs: Math.max(0, now - due), count: dropped }); due = now + 1000;
    if(resourceEnabled){const memory = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit?: number } }).memory;
    record('renderer.resource', { size: memory?.usedJSHeapSize, limit: memory?.jsHeapSizeLimit });}
    flush();
  }, 1000);
  return () => {
    if (stopped) return;
    stopped = true;
    activeRecord = undefined;
    activePolicy = undefined;
    stopFlush?.();
    stopDb?.();
    databaseGeneration++;
    renderedQueries.clear();
    clearInterval(timer);
    for (const frame of frames) cancelAnimationFrame(frame);
    document.removeEventListener('beforeinput', input, true);
    document.removeEventListener('compositionstart', compositionStart, true);
    document.removeEventListener('compositionend', compositionEnd, true);
    flush();
  };
}

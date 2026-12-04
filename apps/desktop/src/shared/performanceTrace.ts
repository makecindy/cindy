import type { rendererPerformanceCatalog } from '@cindy/maker-shared/performance-renderer';
/** Local desktop diagnostics. These channels intentionally do not cross device-link. */
export const PERFORMANCE_TRACE_CHANNEL = 'performance-trace:command';
export const PERFORMANCE_TRACE_EVENTS_CHANNEL = 'performance-trace:events';
export const PERFORMANCE_TRACE_STATE_CHANNEL = 'performance-trace:state';
export const PERFORMANCE_COLLECTION_CONTROL_CHANNEL = 'performance-trace:collection-control';
export const PERFORMANCE_COLLECTION_CHANNEL = 'performance-trace:collection';
type RendererProjection = typeof rendererPerformanceCatalog[keyof typeof rendererPerformanceCatalog];
type MeasurementAliases<T> = T extends {readonly aliases:readonly (infer Name)[]} ? Name & string : never;
type MeasurementFields<T> = T extends Record<string,infer Field> ? MeasurementAliases<Field> : never;
type RendererNumericField = MeasurementFields<RendererProjection['measurements']>;
export type RendererCollectionEvent = Partial<Record<RendererNumericField,number>> & {
  name: keyof typeof rendererPerformanceCatalog;
  at: number;
  origin: number;
  collectionWindowId?: string;
  sequence?: number;
  terminal?: boolean;
  operationId?: string;
  /** Transient ingress identity; Main validates and HMACs, never persists raw IDs. */
  sessionId?: string;
  persistId?: string;
  hidden: boolean;
  composing?: boolean;
  animation?: boolean;
  wholeDocument?: boolean;
}
/** Main-to-preload receipt barrier only; not exposed as a Renderer API or remote channel. */
export const PERFORMANCE_TRACE_DELIVERY_CHANNEL = 'performance-trace:delivery';
export { PERFORMANCE_REPLY_RECEIPT_CHANNEL, type PerformanceReplyReceipt } from './performanceReplyReceipt';
export const TRACE_MAX_DURATION_MS = 60_000;
export const TASK_TRACE_MAX_DURATION_MS = 30 * 60_000;
export type PerformanceTraceMode = 'performance' | 'task-chain';
export const TRACE_MAX_EVENTS = 3000;
/** Lightweight dispatch operations; targeted reply DOM receipts use a separate fixed event. */
export const TASK_TRACE_UI_OPERATIONS: ReadonlySet<string> = new Set([
  'composer.submit.prepare', 'composer.submit.handoff', 'maker:send.roundtrip', 'maker:input:enqueue.roundtrip',
]);

export type PerformanceTracePhase =
  'idle' | 'starting' | 'recording' | 'saving' | 'ready' | 'uploading';
export interface PerformanceTraceState {
  phase: PerformanceTracePhase;
  startedAt: number | null;
  reportId: string | null;
  uploaded: boolean;
  partial: boolean;
  durationMs: number;
  mode?: PerformanceTraceMode;
}
export type PerformanceTraceCommand = 'state' | 'start' | 'start-task-chain' | 'stop' | 'stop-if-idle' | 'show-local' | 'upload';
export interface PerformanceTraceEvent {
  /** Epoch milliseconds; renderer uses performance.timeOrigin + entry.startTime. */
  at: number;
  kind: 'long-task' | 'input' | 'composition' | 'visibility' | 'ipc' | 'operation' | 'reply-stream';
  durationMs: number;
  outcome?: 'ok' | 'error' | 'cancelled';
  /** Fixed vocabulary, never DOM text, keys, identifiers or IPC arguments. */
  label: string;
  inputDelayMs?: number;
  processingMs?: number;
  /** Reply-stream only: counts local text deltas and store flushes covered by one DOM commit. */
  deltaCount?: number;
  storeBatchCount?: number;
  /** Reply-stream only: latest delta ingress to the same DOM commit, on Renderer clock. */
  latestAgeMs?: number;
}
export type QuotaTraySurface = {
  enabled: boolean;
  boundsDip: { x: number; y: number; width: number; height: number };
  centerScreenPixels: { x: number; y: number };
  displayScreenPixels: { x: number; y: number; width: number; height: number };
};
export type QuotaTraySurfaceReceipt = { located: false; reason: string } | (QuotaTraySurface & {
  located: true; mainPid: number; processInstanceId: string;
  runId: string; buildId: string; scenarioId: string; captureWindowId: string;
});
export interface PerformanceTraceAPI {
  /** Suite-authorized read-only coordinates of this process's native tray icon. */
  quotaTraySurface?(windowId: string): Promise<QuotaTraySurfaceReceipt>;
  collectionPolicy?(): import('@cindy/maker-shared/performance-sdk').EffectiveCollectionPolicy;
  /** Local numeric-only continuous collection; Main validates and bounds every batch. */
  onDbDelivery?(listener: (sessionId: string, operationId: string, durationMs: number) => void): () => void;
  markCollectionWindowBoundary?(windowId: string): Promise<{marked:boolean;windowId?:string}>;
  collectionWindowId?(): string | undefined;
  switchCollectionWindow?(windowId: string): Promise<{switched:boolean;windowId?:string;frozen:boolean;exported:boolean}>;
  freezeCollection?(): Promise<{ frozen: boolean; exported: boolean }>;
  collection?(events: RendererCollectionEvent[]): void;
  onCollectionFlush?(listener: () => void): () => void;
  onCollectionState?(listener: (enabled: boolean) => void): () => void;
  /** Pass the recording ID for stop-if-idle, or an optional note for upload. */
  command(command: PerformanceTraceCommand, noteOrRecordingId?: string): Promise<PerformanceTraceState>;
  events(events: PerformanceTraceEvent[]): void;
  /** Returns false outside a local recording; payload contains identifiers only and is never exported. */
  replyReceipt?(receipt: import('./performanceReplyReceipt').PerformanceReplyReceipt): boolean;
  /** Local preload state; avoids scanning every text delta when recording is off. */
  replyReceiptActive?(): boolean;
  /** Local recording identity. A new recording must not inherit a previous receipt's dedupe cache. */
  replyReceiptRecordingId?(): string | null;
  onState(listener: (state: PerformanceTraceState) => void): () => void;
}

export const PERFORMANCE_TRACE_CHANNEL = 'performance-trace:command';
export const PERFORMANCE_TRACE_EVENTS_CHANNEL = 'performance-trace:events';
export const PERFORMANCE_TRACE_STATE_CHANNEL = 'performance-trace:state';
export const TRACE_MAX_DURATION_MS = 60_000;
export const TRACE_MAX_EVENTS = 3000;

export type PerformanceTracePhase =
  'idle' | 'starting' | 'recording' | 'saving' | 'ready' | 'uploading';
export interface PerformanceTraceState {
  phase: PerformanceTracePhase;
  startedAt: number | null;
  reportId: string | null;
  uploaded: boolean;
  partial: boolean;
  durationMs: number;
}
export type PerformanceTraceCommand = 'state' | 'start' | 'stop' | 'show-local' | 'upload';
export interface PerformanceTraceEvent {
  at: number;
  kind: 'long-task' | 'input' | 'composition' | 'visibility' | 'ipc';
  durationMs: number;
  label: string;
  inputDelayMs?: number;
  processingMs?: number;
}
export interface PerformanceTraceAPI {
  command(command: PerformanceTraceCommand, note?: string): Promise<PerformanceTraceState>;
  events(events: PerformanceTraceEvent[]): void;
  onState(listener: (state: PerformanceTraceState) => void): () => void;
}

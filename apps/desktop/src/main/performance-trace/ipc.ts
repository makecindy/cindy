import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import {
  PERFORMANCE_TRACE_STATE_CHANNEL,
  type PerformanceTraceState,
} from '../../shared/performanceTrace';
import { isIpcError } from '../../shared/ipc-errors';
import { throwIpcError } from '../utils/ipcValidate';
import type { PerformanceTraceController } from './controller';
import { randomUUID } from 'node:crypto';
import { currentLocalTrace, type LocalTraceRecording, type DiagnosticSpan } from './otel';

/** Ordered receipt barrier: round-trip to the recording source's preload, never React paint. */
export function createTraceDeliveryProbe(deps: {
  sourceId(): number | undefined;
  send(token: string): void;
}) {
  const pending = new WeakMap<LocalTraceRecording, Map<string, { source: number; span: DiagnosticSpan }>>();
  return {
    request(recording: LocalTraceRecording, parent: DiagnosticSpan): void {
      if (currentLocalTrace() !== recording) return;
      const source = deps.sourceId();
      if (source === undefined) { recording.skipObservation('delivery_source_unavailable'); return; }
      let entries = pending.get(recording);
      if (!entries) {
        entries = new Map(); pending.set(recording, entries);
        recording.onFinish(() => pending.delete(recording));
      }
      if (entries.size >= 256) { recording.skipObservation('delivery_capacity'); return; }
      const span = parent.run(() => recording.start('agent.delivery.preload_roundtrip'));
      if (!span) return;
      const token = randomUUID(); entries.set(token, { source, span });
      try { deps.send(token); }
      catch { entries.delete(token); span.end(false); }
    },
    acknowledge(source: number, token: unknown): void {
      if (typeof token !== 'string' || token.length !== 36) return;
      const recording = currentLocalTrace(); if (!recording) return;
      const entries = pending.get(recording); const entry = entries?.get(token);
      if (!entry || entry.source !== source) return;
      entries!.delete(token); entry.span.end(true);
    },
  };
}

/** Status follows the current trusted main window; capture ownership stays with its source. */
export function createTraceStatePublisher(deps: {
  getMainWindow(): BrowserWindow | null;
  isTrustedWindow(window: BrowserWindow): boolean;
}) {
  return (state: PerformanceTraceState): void => {
    const window = deps.getMainWindow();
    if (!window || window.isDestroyed() || !deps.isTrustedWindow(window)) return;
    if (!window.webContents.isDestroyed())
      window.webContents.send(PERFORMANCE_TRACE_STATE_CHANNEL, state);
  };
}

export function createTraceCommandHandler(deps: {
  controller: PerformanceTraceController;
  authorize(event: IpcMainInvokeEvent): void;
  isSource(event: IpcMainInvokeEvent): boolean;
  isSourceDestroyed(): boolean;
  isMainWindow(event: IpcMainInvokeEvent): boolean;
  selectSource(event: IpcMainInvokeEvent): void;
  showFolder(): Promise<void>;
}) {
  return async (event: IpcMainInvokeEvent, command: unknown, note: unknown) => {
    deps.authorize(event);
    if (
      typeof command !== 'string' ||
      !['state', 'start', 'start-task-chain', 'stop', 'stop-if-idle', 'show-local', 'upload'].includes(command)
    )
      throwIpcError('INVALID_PARAMS', 'Invalid trace command');
    if (note !== undefined && (typeof note !== 'string' || note.length > 1000))
      throwIpcError('INVALID_PARAMS', 'Invalid trace note');
    const controller = deps.controller;
    const starting = command === 'start' || command === 'start-task-chain';
    try {
      // A completed report belongs to the account, not to a destroyed renderer.
      // snapshot() hides reports from invalidated owners; active captures stay source-bound.
      if (
        !starting &&
        controller.snapshot().phase === 'ready' &&
        !deps.isSource(event) &&
        deps.isSourceDestroyed() &&
        deps.isMainWindow(event)
      )
        deps.selectSource(event);
      if (command === 'state') return controller.snapshot();
      if (command === 'show-local' && controller.snapshot().phase === 'idle') {
        await deps.showFolder();
        return controller.snapshot();
      }
      if (!starting && !deps.isSource(event))
        throwIpcError('PRECONDITION_FAILED', 'Use the window that started this recording');
      if (starting) {
        if (!deps.isMainWindow(event))
          throwIpcError('PRECONDITION_FAILED', 'Start recording from the main window');
        if (!controller.canStart()) throwIpcError('PRECONDITION_FAILED', 'Recording is busy');
        deps.selectSource(event);
        return await controller.start(command === 'start-task-chain' ? 'task-chain' : 'performance');
      }
      if (command === 'stop-if-idle') return await controller.stopIfIdle(note);
      if (command === 'stop') return await controller.stop();
      if (command === 'show-local') return await controller.reveal();
      return await controller.upload(typeof note === 'string' ? note : '');
    } catch (error) {
      if (
        isIpcError(error) &&
        [
          'PRECONDITION_FAILED',
          'LOG_UPLOAD_FAILED',
          'LOG_UPLOAD_UNAVAILABLE',
          'PRIVACY_CONSENT_REQUIRED',
        ].includes(error.code)
      )
        throw error;
      throwIpcError(
        'INTERNAL',
        'Performance recording operation failed; retry or keep the local report',
      );
    }
  };
}

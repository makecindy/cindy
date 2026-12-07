/**
 * Zero-Electron Pi kernel IPC body shared by the Desktop adapter and the Node
 * Host binding: argument validation, manager calls and the redacted error map.
 */
import type { PiKernelManager } from '../agent-binaries/pi-kernel-manager.js';
import { PiKernelError } from '../agent-binaries/pi-kernel-selection.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('pi-kernel');

export function createPiKernelIpc<Event>(deps: {
  assertSender: (event: Event) => void;
  manager: () => Pick<PiKernelManager, 'state' | 'check' | 'install'>;
  /** Desktop passes the manifest-aware stage probe; the Host logs none. */
  failureStage?: (error: unknown) => string | null | undefined;
}) {
  return {
    async state(event: Event, check: unknown = false) {
      deps.assertSender(event);
      if (typeof check !== 'boolean') throwIpcError('INVALID_PARAMS', 'check must be boolean');
      try { return await (check ? deps.manager().check() : deps.manager().state()); }
      catch { throwIpcError('INTERNAL', 'Pi kernel state unavailable'); }
    },
    /**
     * `writeGuard` runs immediately before the install starts and again in the manager's
     * publish step. The Host uses it to refuse a write that began between admission and
     * the publish, including one that crossed a whole profile-hold cycle, and passes the
     * caller's `signal` so an install the caller abandoned (a timeout or a closed
     * connection) is not published afterwards.
     */
    async install(event: Event, input: unknown, writeGuard?: () => void, signal?: AbortSignal) {
      deps.assertSender(event);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid Pi install request');
      const body = input as Record<string, unknown>;
      if ((body.source !== 'official' && body.source !== 'upstream') || typeof body.version !== 'string'
        || !/^\d+\.\d+\.\d+$/.test(body.version) || Object.keys(body).some(key => !['source', 'version'].includes(key))) {
        throwIpcError('INVALID_PARAMS', 'Invalid Pi install target');
      }
      // Only a refusal this guard actually threw keeps its own code; any other error, typed or
      // not, leaves as the fixed failure below so manager detail never reaches the window.
      const refusals = new Set<unknown>();
      const guard = writeGuard && (() => {
        try { writeGuard(); } catch (error) { refusals.add(error); throw error; }
      });
      guard?.();
      try {
        try {
          const request = { source: body.source, version: body.version } as const;
          // Keep the Desktop call shape unchanged when no guard is supplied.
          await (guard
            ? deps.manager().install(request, guard, signal ? { signal } : undefined)
            : deps.manager().install(request));
        } catch (error) {
          if (!(error instanceof PiKernelError) && !refusals.has(error)) {
            // The renderer only sees a generic failure; keep the stage and errno here
            // (never the message, which may carry local paths).
            log.error('Pi kernel installation failed', {
              source: body.source,
              stage: deps.failureStage?.(error) ?? 'unknown',
              code: (error as NodeJS.ErrnoException)?.code ?? 'none',
            });
          }
          throw error;
        }
        return await deps.manager().state();
      } catch (error) {
        // A typed refusal from the write guard keeps its own code: remapping it to INTERNAL
        // would hide the hold and hand the window a failure it cannot act on.
        if (refusals.has(error)) throw error;
        const code = error instanceof PiKernelError
          && (error.reason === 'version-changed' || error.reason === 'not-newer' || error.reason === 'version-unknown')
          ? 'PRECONDITION_FAILED' : 'INTERNAL';
        throwIpcError(code, error instanceof PiKernelError ? error.reason : 'Pi kernel installation failed');
      }
    },
  };
}

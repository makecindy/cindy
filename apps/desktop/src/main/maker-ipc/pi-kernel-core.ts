import type { PiKernelManager } from '../agent-binaries/pi-kernel-manager.js';
import { PiKernelError } from '../agent-binaries/pi-kernel-selection.js';
import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('pi-kernel');

export function createPiKernelIpc<Event>(deps: {
  assertSender: (event: Event) => void;
  manager: () => Pick<PiKernelManager, 'state' | 'check' | 'install'>;
  failureStage?: (error: unknown) => string | null | undefined;
}) {
  return {
    async state(event: Event, check: unknown = false) {
      deps.assertSender(event);
      if (typeof check !== 'boolean') throwIpcError('INVALID_PARAMS', 'check must be boolean');
      try { return await (check ? deps.manager().check() : deps.manager().state()); }
      catch { throwIpcError('INTERNAL', 'Pi kernel state unavailable'); }
    },
    async install(event: Event, input: unknown, writeGuard?: () => void, signal?: AbortSignal) {
      deps.assertSender(event);
      if (!input || typeof input !== 'object' || Array.isArray(input)) throwIpcError('INVALID_PARAMS', 'Invalid Pi install request');
      const body = input as Record<string, unknown>;
      if ((body.source !== 'official' && body.source !== 'upstream') || typeof body.version !== 'string'
        || !/^\d+\.\d+\.\d+$/.test(body.version) || Object.keys(body).some(key => !['source', 'version'].includes(key))) {
        throwIpcError('INVALID_PARAMS', 'Invalid Pi install target');
      }
      const refusals = new Set<unknown>();
      const guard = writeGuard && (() => {
        try { writeGuard(); } catch (error) { refusals.add(error); throw error; }
      });
      guard?.();
      try {
        try {
          const request = { source: body.source, version: body.version } as const;
          await (guard
            ? deps.manager().install(request, guard, signal ? { signal } : undefined)
            : deps.manager().install(request));
        } catch (error) {
          if (!(error instanceof PiKernelError) && !refusals.has(error)) {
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
        if (refusals.has(error)) throw error;
        const code = error instanceof PiKernelError
          && (error.reason === 'version-changed' || error.reason === 'not-newer' || error.reason === 'version-unknown')
          ? 'PRECONDITION_FAILED' : 'INTERNAL';
        throwIpcError(code, error instanceof PiKernelError ? error.reason : 'Pi kernel installation failed');
      }
    },
  };
}

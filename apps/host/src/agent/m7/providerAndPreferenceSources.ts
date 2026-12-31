import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import { createDownloader } from '../../../../desktop/src/main/downloader/service.js';
import { resolveHfRepository } from '../../../../desktop/src/main/local-model-runtime/llamaCppDownloads.js';
import { listLlamaRepositoryFiles } from '../../../../desktop/src/main/stage5LocalPreferencesCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureM7Read, type M7ReadCaller, type M7ReadSources } from './marketReadSources.js';

export interface ProviderAndPreferenceSources extends M7ReadSources {
  readonly outbound: (input: Parameters<typeof fetch>[0], init: RequestInit | undefined, beforeDispatch: () => void) => Promise<Response>;
}

const KNOWN_LLAMACPP_FAILURES = new Set([
  'DOWNLOAD_NETWORK', 'DOWNLOAD_TIMEOUT', 'DOWNLOAD_BLOCKED',
  'BUSY', 'RUNTIME_OWNED_ELSEWHERE', 'DISK_SPACE', 'UNSUPPORTED', 'INVALID_MODEL', 'MODEL_NOT_FOUND', 'MODEL_INCOMPLETE',
  'DOWNLOAD_CHECKSUM', 'DOWNLOAD_FORBIDDEN', 'RELEASE_UNAVAILABLE', 'PORT_CONFLICT', 'NOT_INSTALLED', 'START_FAILED', 'START_TIMEOUT',
  'STOP_TIMEOUT', 'PROVIDER_CONFLICT', 'OWNER_CHANGED',
]);

function llamaCppFailure(error: unknown): never {
  if (isIpcError(error)) throw error;
  if (error instanceof Error && error.name === 'AbortError') throwIpcError('PRECONDITION_FAILED', 'OPERATION_CANCELLED');
  const message = error instanceof Error ? error.message : '';
  return throwIpcError(message === 'INVALID_MODEL' ? 'INVALID_PARAMS' : 'PRECONDITION_FAILED',
    KNOWN_LLAMACPP_FAILURES.has(message) ? message : 'LLAMACPP_OPERATION_FAILED');
}

export function bindProviderAndPreferenceSources(sources: () => ProviderAndPreferenceSources) {
  const transfer = createDownloader();
  return {
    'maker:llamacpp:files': async ([repo]: readonly unknown[], ctx: M7ReadCaller) => {
      try {
        const current = sources();
        const { sessionControl } = current;
        const owner = { ...ctx.owner };
        const lease = sessionControl?.current();
        const scope = captureM7Read(current, { owner, signal: ctx.signal, assertCallerAuthorized: ctx.assertCallerAuthorized });
        const deliver = () => {
          if (!lease || !sessionControl || lease !== sessionControl.current() || lease.profile !== sessionControl.profile)
            throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
          if (!('assertDeliveryCurrent' in lease) || typeof lease.assertDeliveryCurrent !== 'function') return scope.deliverable();
          ctx.signal.throwIfAborted();
          ctx.assertCallerAuthorized?.();
          if (!matchesHostIpcOwnerStamp(current.readOwner(), owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
          try { lease.assertDeliveryCurrent(); }
          catch { throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed'); }
        };
        ctx.registerReplyCheck?.(() => {
          try { deliver(); return true; } catch { return false; }
        });
        scope.check();
        const fetch: typeof globalThis.fetch = (url, init) => {
          scope.check();
          return current.outbound(url, init, scope.check);
        };
        const files = await listLlamaRepositoryFiles(repo, (name, signal) => resolveHfRepository(name, signal, { fetch, transfer }),
          deliver, ctx.signal);
        deliver();
        return files;
      } catch (error) {
        return llamaCppFailure(error);
      }
    },
  };
}

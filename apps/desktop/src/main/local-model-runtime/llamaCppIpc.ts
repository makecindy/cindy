import { listLlamaRepositoryFiles } from '../stage5LocalPreferencesCore.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { createDownloader } from '../downloader/service.js';
import { createLlamaCppActions } from './llamaCppIpcCore.js';
import {
  validLlamaCppFile,
  validLlamaCppRepo,
} from '../../shared/llamaCpp.js';
import type { IpcHandlerRegistry } from '../maker-ipc/ipcHandlerRegistry.js';
import { MAKER_INVOKE } from '../maker-ipc/channels.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { onQuit } from '../lifecycle.js';
import type { LocalModelHandlerDeps } from './ipc.js';
import { getManagedLlamaCppService, type LlamaCppService } from './llamaCppService.js';
import { resolveHfRepository } from './llamaCppDownloads.js';

export function registerLlamaCppHandlers(
  registry: IpcHandlerRegistry,
  deps: Pick<
    LocalModelHandlerDeps,
    'assertTrustedSender' | 'refreshCatalog' | 'broadcastChanged' | 'currentOwnerSession'
  > & { userDataDir: string; service?: LlamaCppService; getLocalCatalog?: () => unknown },
) {
  const downloads = { fetch: outboundFetch, transfer: createDownloader() };
  const service = deps.service ?? getManagedLlamaCppService(deps.userDataDir);
  onQuit('llamacpp-sidecar', () => service.dispose(), 'async');
  const handle = (channel: string, fn: (...args: unknown[]) => unknown | Promise<unknown>) =>
    registry.handle(channel, async (event, ...args) => {
      deps.assertTrustedSender(event);
      try {
        return await fn(...args);
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError')
          throwIpcError('PRECONDITION_FAILED', 'OPERATION_CANCELLED');
        const message = error instanceof Error ? error.message : '';
        const known = [
          'BUSY',
          'RUNTIME_OWNED_ELSEWHERE',
          'DISK_SPACE',
          'UNSUPPORTED',
          'INVALID_MODEL',
          'MODEL_NOT_FOUND',
          'MODEL_INCOMPLETE',
          'DOWNLOAD_CHECKSUM',
          'DOWNLOAD_BLOCKED',
          'DOWNLOAD_TIMEOUT',
          'DOWNLOAD_SIZE',
          'DOWNLOAD_FAILED',
          'DOWNLOAD_NETWORK',
          'DOWNLOAD_FORBIDDEN',
          'DOWNLOAD_NOT_FOUND',
          'RELEASE_UNAVAILABLE',
          'PORT_CONFLICT',
          'NOT_INSTALLED',
          'START_FAILED',
          'START_TIMEOUT',
          'STOP_TIMEOUT',
          'PROVIDER_CONFLICT',
          'OWNER_CHANGED',
        ];
        throwIpcError(
          message === 'INVALID_MODEL' ? 'INVALID_PARAMS' : 'PRECONDITION_FAILED',
          known.includes(message) ? message : 'LLAMACPP_OPERATION_FAILED',
        );
      }
    });
  const captureOwner = () => {
    const owner = deps.currentOwnerSession?.();
    return () => {
      const now = deps.currentOwnerSession?.();
      return now?.dataOwnerId === owner?.dataOwnerId && now?.generation === owner?.generation;
    };
  };
  const actions = () => createLlamaCppActions({ ...deps, service, active: captureOwner() });
  handle(MAKER_INVOKE.LLAMACPP_ENSURE, () => actions().ensure());
  handle(MAKER_INVOKE.LLAMACPP_STATUS, () => actions().status());
  handle(MAKER_INVOKE.LLAMACPP_INSTALL, () => service.install(downloads));
  handle(MAKER_INVOKE.LLAMACPP_FILES, repo => {
    const current = captureOwner();
    return listLlamaRepositoryFiles(repo, (name, signal) => resolveHfRepository(name, signal, downloads), () => {
      if (!current()) throw new Error('OWNER_CHANGED');
    });
  });
  handle(MAKER_INVOKE.LLAMACPP_DOWNLOAD, async (input) => {
    const value = input as { repo?: unknown; file?: unknown } | null;
    if (!value || !validLlamaCppRepo(value.repo) || !validLlamaCppFile(value.file))
      throw new Error('INVALID_MODEL');
    const captured = actions();
    await service.download({ repo: value.repo, file: value.file }, downloads);
    await captured.publishModels();
  });
  handle(MAKER_INVOKE.LLAMACPP_START, () => actions().start());
  handle(MAKER_INVOKE.LLAMACPP_STOP, () => actions().stop());
  handle(MAKER_INVOKE.LLAMACPP_CANCEL, (action) => actions().cancel(action));
}

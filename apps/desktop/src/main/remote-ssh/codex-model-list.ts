import type { ProviderView } from '@cindy/model-providers';
import { isIpcError } from '../../shared/ipc-errors.js';
import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode, type SafeTransportErrorCode } from '../utils/errorChain.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('remote-ssh:codex-model-list');

export function isVerifiedSshCodexResume(
  request: { model?: string; providerId?: string | null; remoteHostId?: string | null; resumeSessionId?: string },
  stored: { model: string; providerId: string | null; remoteHostId: string | null; sdkSessionId: string | null; agentKind: string } | undefined,
): boolean {
  return !!stored && stored.agentKind === 'codex' && !!request.remoteHostId &&
    stored.remoteHostId === request.remoteHostId && !!request.resumeSessionId &&
    stored.sdkSessionId === request.resumeSessionId && stored.model === request.model &&
    (stored.providerId ?? null) === (request.providerId ?? null) &&
    (!request.providerId || request.providerId === 'openai');
}

export async function readSshCodexModelList(
  input: unknown,
  read: (hostId: string) => Promise<ProviderView[]>,
): Promise<ProviderView[]> {
  const id = requireString(requireObject(input).id, 'id');
  if (id.length > 256) throwIpcError('INVALID_PARAMS', 'SSH host id is too long');
  let stage: 'read' | 'catalog' = 'read';
  let code: SafeTransportErrorCode | 'NO_SELECTABLE_MODELS' | undefined = 'NO_SELECTABLE_MODELS';
  try {
    const providers = await read(id);
    stage = 'catalog';
    if (providers.some((provider) => provider.models.codex?.length)) return providers;
  } catch (error) {
    const errorName = error instanceof Error ? error.name : undefined;
    code = errorName === 'AbortError' || isIpcError(error) ? undefined
      : extractSafeTransportErrorCode(error, { timedOut: errorName === 'AppServerRequestTimeoutError' });
  }
  if (code) log.warn(`Codex model list failed stage=${stage} code=${code}`);
  throwIpcError('SSH_EXEC_FAILED', 'Unable to read remote Codex models; reconnect and retry');
}

export function assertSshCodexModel(providers: ProviderView[], model: string, providerId?: string | null) {
  if (providerId && providerId !== 'openai') {
    throwIpcError('REMOTE_CODEX_SOURCE_UNSUPPORTED', 'SSH Codex uses the remote native connection');
  }
  const descriptor = providers[0]?.models.codex?.find((item) => item.id === model);
  if (!descriptor) throwIpcError('INVALID_PARAMS', 'Model is unavailable on this SSH host; choose a remote Codex model');
  return descriptor;
}

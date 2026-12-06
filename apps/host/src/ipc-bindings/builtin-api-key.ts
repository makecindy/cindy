import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isBuiltinApiKeyProviderId, type ProviderSecretId } from '../../../desktop/src/shared/providerSecrets.js';
import { BUILTIN_API_KEY_MAX_LENGTH, builtinApiKeyPresentationId } from '../../../desktop/src/main/secrets/builtinApiKeyBridge.js';
import { setProviderPresentation } from '../../../desktop/src/main/maker-host/provider-presentation-store.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { BuiltinApiKeyWriter } from '../agent/provider-config.js';
import type { HostIpcBinding, HostIpcHandlerContext } from './index.js';

export const BUILTIN_API_KEY_SILENT_CHANNELS = ['builtin-api-key-has', 'builtin-api-key-remove', 'builtin-api-key-store'] as const;

export function captureBuiltinApiKeyReplyScope(
  channel: string, profileHoldGeneration: HostTaskWriteAdmissionDeps['profileHoldGeneration'],
): (() => boolean) | undefined {
  if (channel !== 'builtin-api-key-has') return undefined;
  const database = getCurrentDbClientSnapshot();
  const holdGeneration = profileHoldGeneration();
  return () => database === getCurrentDbClientSnapshot() && holdGeneration === profileHoldGeneration();
}

export interface BuiltinApiKeyDeps {
  readonly getBuiltinApiKeyPresence: () => ((id: ProviderSecretId) => boolean) | undefined;
}

export function builtinApiKeyIpcBindings(deps: BuiltinApiKeyDeps): Record<string, HostIpcBinding> {
  return {
    'builtin-api-key-has': ([id]) => {
      if (!isBuiltinApiKeyProviderId(id)) return false;
      const hasKey = deps.getBuiltinApiKeyPresence();
      if (!hasKey) throwIpcError('PRECONDITION_FAILED', 'Provider settings are not ready');
      return hasKey(id);
    },
  };
}

export interface BuiltinApiKeyWriteDeps extends HostTaskWriteAdmissionDeps {
  getBuiltinApiKeyWriter(ownerId: string): BuiltinApiKeyWriter | undefined;
  onBuiltinApiKeyChanged(owner: HostIpcOwnerStamp): void;
}

function requireBuiltinSlot(id: unknown): ProviderSecretId {
  if (!isBuiltinApiKeyProviderId(id)) throwIpcError('INVALID_PARAMS', 'Unsupported builtin provider');
  return id;
}

export function builtinApiKeyWriteBindings(deps: BuiltinApiKeyWriteDeps): Record<string, HostIpcBinding> {
  async function mutate(
    ctx: HostIpcHandlerContext,
    id: ProviderSecretId,
    action: (writer: BuiltinApiKeyWriter, assertCommit: () => void) => void,
  ): Promise<void> {
    const assertAdmission = captureHostTaskWriteAdmission(deps, ctx);
    const ownerId = ctx.owner.dataOwnerId;
    if (!ownerId) throwIpcError('OWNER_CHANGED', 'Active account changed');
    const writer = deps.getBuiltinApiKeyWriter(ownerId);
    if (!writer) throwIpcError('PRECONDITION_FAILED', 'Provider settings are not ready');

    const assertOwner = () => {
      if (deps.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(ctx.owner, deps.readOwnerStamp())) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      writer.assertCurrent();
    };
    const assertCommit = () => { assertAdmission(); writer.assertCurrent(); };
    assertCommit();
    try {
      action(writer, assertCommit);
    } catch {
      assertCommit();
      throwIpcError('INTERNAL', 'Failed to update builtin provider credential');
    }
    assertOwner();
    // The credential is already committed. Display preferences are best-effort
    // and use the same admission at their separate lock and commit boundary.
    try {
      await setProviderPresentation(builtinApiKeyPresentationId(id), { removed: false }, { assertWritable: assertCommit });
    } catch { /* A presentation failure cannot undo the credential mutation. */ }
    assertOwner();
    deps.onBuiltinApiKeyChanged(ctx.owner);
  }

  return {
    'builtin-api-key-remove': ([rawId, expected], ctx) => {
      const id = requireBuiltinSlot(rawId);
      if (expected !== undefined && !matchesHostIpcOwnerStamp(expected, ctx.owner)) {
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      }
      return mutate(ctx, id, (writer, assertCommit) => writer.remove(id, assertCommit));
    },
    'builtin-api-key-store': ([rawId, rawValue], ctx) => {
      const id = requireBuiltinSlot(rawId);
      const value = typeof rawValue === 'string' && rawValue.length <= BUILTIN_API_KEY_MAX_LENGTH ? rawValue.trim() : '';
      if (!value) throwIpcError('INVALID_PARAMS', 'Invalid builtin provider credential');
      return mutate(ctx, id, (writer, assertCommit) => writer.store(id, value, assertCommit));
    },
  };
}

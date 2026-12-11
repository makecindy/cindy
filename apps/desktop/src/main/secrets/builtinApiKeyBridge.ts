import { isBuiltinApiKeyProviderId, type ProviderSecretId } from '../../shared/providerSecrets.js';
export { isBuiltinApiKeyProviderId } from '../../shared/providerSecrets.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const BUILTIN_API_KEY_MAX_LENGTH = 1024;

export function builtinApiKeyPresentationId(providerId: string): string {
  return providerId === 'openai-images' ? 'openai' : providerId;
}

export interface BuiltinApiKeyBridgeDeps {
  store: {
    set(id: ProviderSecretId, value: string): boolean;
    remove(id: ProviderSecretId): { success: boolean; error?: string };
    has(id: ProviderSecretId): boolean;
  };
  onKeyChanged: (providerId: ProviderSecretId) => void;
  logError: (message: string, err: unknown) => void;
}

function requireBuiltinApiKeyProviderId(providerId: unknown): ProviderSecretId {
  if (!isBuiltinApiKeyProviderId(providerId)) {
    throwIpcError('INVALID_PARAMS', `unsupported builtin api-key provider: ${String(providerId)}`);
  }
  return providerId;
}

export function builtinApiKeyStore(
  deps: BuiltinApiKeyBridgeDeps,
  providerId: unknown,
  value: unknown,
): void {
  const id = requireBuiltinApiKeyProviderId(providerId);
  if (typeof value !== 'string' || value.length > BUILTIN_API_KEY_MAX_LENGTH) {
    throwIpcError('INVALID_PARAMS', 'api key must be a string within the length limit');
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throwIpcError('INVALID_PARAMS', 'api key must not be empty');
  }
  if (!deps.store.set(id, trimmed)) {
    throwIpcError('INTERNAL', 'failed to store the api key');
  }
  deps.onKeyChanged(id);
}

export function builtinApiKeyRemove(deps: BuiltinApiKeyBridgeDeps, providerId: unknown): void {
  const id = requireBuiltinApiKeyProviderId(providerId);
  const result = deps.store.remove(id);
  if (!result.success) {
    throwIpcError('INTERNAL', 'failed to remove the api key');
  }
  deps.onKeyChanged(id);
}

export function builtinApiKeyHas(deps: BuiltinApiKeyBridgeDeps, providerId: unknown): boolean {
  if (!isBuiltinApiKeyProviderId(providerId)) return false;
  try {
    return deps.store.has(providerId);
  } catch (err) {
    deps.logError('[builtin-api-key-has] secret store query failed', err);
    return false;
  }
}

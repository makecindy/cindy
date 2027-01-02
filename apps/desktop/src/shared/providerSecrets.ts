export type ProviderSecretId =
  | 'xd'
  | 'mivo'
  | 'brave'
  | 'tavily'
  | 'xai'
  | 'voice-asr'
  | 'gemini'
  | 'openai-images';

export function isBuiltinApiKeyProviderId(providerId: unknown): providerId is ProviderSecretId {
  return providerId === 'gemini' || providerId === 'openai-images';
}

const STORAGE_KEYS: Record<ProviderSecretId, string> = {
  xd: 'api_key',
  mivo: 'mivo_api_key',
  brave: 'brave_search_api_key',
  tavily: 'tavily_api_key',
  xai: 'provider_key_xai',
  'voice-asr': 'voice_input_asr_api_key',
  gemini: 'provider_key_gemini',
  'openai-images': 'provider_key_openai_images',
};

export const PROVIDER_SECRET_IDS = Object.keys(STORAGE_KEYS) as ProviderSecretId[];

export function providerSecretStorageKey(id: ProviderSecretId): string {
  return STORAGE_KEYS[id];
}

export const REMOTE_MCP_BRIDGE_TOKEN_STORAGE_KEY = 'remote_mcp_bridge_token';

export const PI_PROXY_DERIVATION_KEY_STORAGE_KEY = 'pi_proxy_derivation_key';

export const MCP_APP_REVISION_KEY_STORAGE_KEY = 'mcp_app_revision_key';

export const PROVIDER_SECRET_OWNER_STORAGE_KEY = 'provider_secret_owner';

export const CUSTOM_PROVIDER_HEADER_SECRET_PREFIX = 'provider_headers_';

export const GHOST_QUARANTINED_OAUTH_PREFIX = 'ghost_quarantined_oauth_';

const SAFE_KEY_PART_RE = /^[a-zA-Z0-9_-]+$/;
function assertSafeKeyPart(part: string, label: string): void {
  if (!SAFE_KEY_PART_RE.test(part)) {
    throw new Error(`${label} has illegal characters for a storage key: ${JSON.stringify(part)}`);
  }
}

export function customProviderSecretStorageKey(providerId: string, agent: string): string {
  assertSafeKeyPart(providerId, 'providerId');
  assertSafeKeyPart(agent, 'agent');
  return `provider_key_${providerId}_${agent}`;
}

const CUSTOM_PROVIDER_RUNTIME_KEY_RE = /^provider_key_[a-zA-Z0-9_-]+_(?:claude-code|codex|pi)$/;

export function isCustomProviderRuntimeKeyStorageKey(storageKey: unknown): boolean {
  return typeof storageKey === 'string' && CUSTOM_PROVIDER_RUNTIME_KEY_RE.test(storageKey);
}

export function customProviderHeaderStorageKey(providerId: string, agent: string): string {
  assertSafeKeyPart(providerId, 'providerId');
  assertSafeKeyPart(agent, 'agent');
  return `${CUSTOM_PROVIDER_HEADER_SECRET_PREFIX}${providerId}_${agent}`;
}

export const CUSTOM_MCP_SECRET_PREFIX = 'mcp_token_';
export const CUSTOM_MCP_PENDING_PREFIX = 'mcp_pending_';
export const CUSTOM_MCP_BACKUP_PREFIX = 'mcp_txbackup_';

export function customMcpSecretStorageKey(mcpId: string): string {
  return `${CUSTOM_MCP_SECRET_PREFIX}${mcpId}`;
}

export function customMcpPendingStorageKey(mcpId: string): string {
  return `${CUSTOM_MCP_PENDING_PREFIX}${mcpId}`;
}

export function customMcpPendingBackupStorageKey(mcpId: string): string {
  return `${CUSTOM_MCP_BACKUP_PREFIX}${mcpId}`;
}

export function providerOAuthStorageKey(providerId: string): string {
  assertSafeKeyPart(providerId, 'providerId');
  return `provider_oauth_${providerId}`;
}

export const GHOST_SECRET_PREFIX = 'ghost_secret_';

export function ghostSecretStorageKey(instanceKey: string, secretKey: string): string {
  assertSafeKeyPart(instanceKey, 'instanceKey');
  assertSafeKeyPart(secretKey, 'secretKey');
  return `${GHOST_SECRET_PREFIX}${instanceKey}_${secretKey}`;
}

export const GHOST_SECRET_HINT_PREFIX = 'ghost_hint_';

export function ghostSecretHintStorageKey(ghostId: string, secretKey: string): string {
  assertSafeKeyPart(ghostId, 'ghostId');
  assertSafeKeyPart(secretKey, 'secretKey');
  return `${GHOST_SECRET_HINT_PREFIX}${ghostId}_${secretKey}`;
}

export const GHOST_SECRET_TAIL_MIN_VALUE_CHARS = 12;
export const GHOST_SECRET_TAIL_CHARS = 4;

export function deriveGhostSecretTail(value: string): string | null {
  if (value.length < GHOST_SECRET_TAIL_MIN_VALUE_CHARS) return null;
  return value.slice(-GHOST_SECRET_TAIL_CHARS);
}

export const DYNAMIC_SECRET_PREFIXES = [
  'ghost_alias_migration_',
  'bot_environment_',
  'byok_cache_',
  CUSTOM_MCP_SECRET_PREFIX,
  CUSTOM_MCP_PENDING_PREFIX,
  CUSTOM_MCP_BACKUP_PREFIX,
  CUSTOM_PROVIDER_HEADER_SECRET_PREFIX,
  'provider_key_',
  'provider_oauth_',
  GHOST_SECRET_PREFIX,
  GHOST_SECRET_HINT_PREFIX,
  GHOST_QUARANTINED_OAUTH_PREFIX,
] as const;

export type RendererSafeStorageOperation = 'read' | 'store' | 'remove';

interface RendererSafeStorageGrant {
  readonly id: string;
  readonly matches: (storageKey: string) => boolean;
  readonly operations: readonly RendererSafeStorageOperation[];
}

export const RENDERER_SAFE_STORAGE_GRANTS: readonly RendererSafeStorageGrant[] = [
  {
    id: 'gateway-api-key',
    matches: (storageKey) => storageKey === STORAGE_KEYS.xd,
    operations: ['read', 'remove'],
  },
  {
    id: 'custom-mcp-token',
    matches: (storageKey) =>
      storageKey.length > CUSTOM_MCP_SECRET_PREFIX.length && storageKey.startsWith(CUSTOM_MCP_SECRET_PREFIX),
    operations: ['read', 'store', 'remove'],
  },
  {
    id: 'custom-provider-runtime-key',
    matches: (storageKey) => isCustomProviderRuntimeKeyStorageKey(storageKey),
    operations: ['read'],
  },
];

export function isRendererSafeStorageOperationAllowed(
  storageKey: unknown,
  operation: RendererSafeStorageOperation,
): boolean {
  if (typeof storageKey !== 'string') return false;
  return RENDERER_SAFE_STORAGE_GRANTS.some(
    (grant) => grant.operations.includes(operation) && grant.matches(storageKey),
  );
}

export function isRendererAccessibleSafeStorageKey(storageKey: string): boolean {
  return (['read', 'store', 'remove'] as const).some((operation) =>
    isRendererSafeStorageOperationAllowed(storageKey, operation),
  );
}

import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { readAccountBinding } from './store.js';
import { accountProviderId, pinnedOwnAccount, resolveSubscriptionPoolProvider } from './placement.js';
import { legacyApiKeyPoolBinding } from './apiKeyMembers.js';

export function readSessionBoundSubscriptionAccount(
  sessionId: string,
  providerId: string,
  nativeSessionId?: string | null,
): string | undefined {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return undefined;
  if (nativeSessionId) {
    const nativeBound = readAccountBinding(`native:${nativeSessionId}`, ref.kind)?.accountId;
    if (nativeBound) return nativeBound;
  }
  return readAccountBinding(`task:${sessionId}`, ref.kind)?.accountId;
}

export interface TaskAccountSession {
  status: string;
  providerId: string | null;
  agentKind?: string | null;
  sdkSessionId?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
}

export interface TaskPoolAccount {
  provider: SubscriptionProvider;
  providerId: string;
  accountId: string;
  previousProviderId?: string;
}

const OPENAI_KINDS = ['codex', 'cc', 'claude-code', 'pi'];
const CLAUDE_KINDS = ['cc', 'claude-code'];

export function readTaskPoolAccount(sessionId: string, row: TaskAccountSession, codexHistoryAccountId?: string): TaskPoolAccount | null {
  if (row.status === 'deleted' || row.remoteHostId || row.agentDeviceId) return null;
  const ref = resolveSubscriptionPoolProvider(row.providerId);
  if (!ref || !(ref.kind === 'openai' ? OPENAI_KINDS : CLAUDE_KINDS).includes(row.agentKind ?? '')) return null;
  const provider = ref.kind;
  const binding = readAccountBinding(`task:${sessionId}`, provider)
    ?? (row.sdkSessionId ? readAccountBinding(`native:${row.sdkSessionId}`, provider) : undefined);
  if (binding && ref.providerId !== (binding.via ?? provider)
    && accountProviderId(provider, binding.accountId) !== ref.providerId) return null;
  const accountId = binding?.accountId
    ?? (provider === 'openai' ? legacyApiKeyPoolBinding(sessionId, ref.providerId) : undefined)
    ?? (ref.providerId === 'openai' && row.agentKind === 'codex' && row.sdkSessionId ? codexHistoryAccountId : undefined)
    ?? pinnedOwnAccount(ref)
    ?? (ref.providerId === 'anthropic' && row.sdkSessionId ? 'default' : undefined);
  if (!accountId) return null;
  const providerId = accountProviderId(provider, accountId);
  return { provider, providerId, accountId,
    ...(ref.providerId !== providerId ? { previousProviderId: ref.providerId } : {}) };
}

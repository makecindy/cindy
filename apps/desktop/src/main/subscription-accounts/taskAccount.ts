import { needsAccountRecovery, type TaskAccountBindingOptions } from '../model-groups/taskAccountRestore.js';
import type { SubscriptionProvider } from '../../shared/subscriptionAccounts.js';
import { deleteAccountBindings, readAccountBinding, readPool, writeAccountBindings } from './store.js';
import { accountProviderId, pinnedOwnAccount, providerAccounts, resolveSubscriptionPoolProvider, type SubscriptionPoolProviderRef } from './placement.js';
import { apiKeyPoolMembers, legacyApiKeyPoolBinding } from './apiKeyMembers.js';

export function conflictsWithBoundCodexSubscription(sessionId: string, threadId: string, providerId: string): boolean {
  const target = resolveSubscriptionPoolProvider(providerId);
  if (!target || target.kind !== 'openai' || target.apiKey || !target.ownAccount) return false;
  const native = readAccountBinding(`native:${threadId}`, 'openai');
  if (!native || native.accountId === target.ownAccount || native.via === target.providerId) return false;
  const task = readAccountBinding(`task:${sessionId}`, 'openai');
  return task?.accountId === native.accountId && task.via !== target.providerId
    && accountProviderId('openai', native.accountId) !== target.providerId;
}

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

function offersAccount(ref: SubscriptionPoolProviderRef, accountId: string): boolean {
  return providerAccounts(ref.kind, readPool(ref.kind)?.accounts ?? [], ref.providerId).some(account => account.id === accountId)
    || (ref.kind === 'openai' && apiKeyPoolMembers(ref.providerId).some(member => member.id === accountId));
}

export function subscriptionAccountOffered(providerId: string, accountId: string): boolean {
  const ref = resolveSubscriptionPoolProvider(providerId);
  return !!ref && (offersAccount(ref, accountId)
    || accountId === (readPool(ref.kind) ? pinnedOwnAccount(ref) : ref.ownAccount));
}

export async function bindSessionSubscriptionAccount(
  sessionId: string,
  providerId: string,
  accountId: string,
  options: TaskAccountBindingOptions = {},
): Promise<boolean> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return false;
  const bound = readAccountBinding(`task:${sessionId}`, ref.kind);
  if (bound && bound.accountId !== accountId && !options.replace) return false;
  const native = options.sdkSessionId ? readAccountBinding(`native:${options.sdkSessionId}`, ref.kind) : undefined;
  const prepare = needsAccountRecovery(accountId, bound?.accountId, native?.accountId) && options.prepareChange;
  if (!prepare && bound?.accountId === accountId && (bound.via ?? ref.kind) === ref.providerId) return true;
  if (!offersAccount(ref, accountId)) return false;
  if (prepare && (!await prepare() || !offersAccount(ref, accountId))) return false;
  await writeAccountBindings([`task:${sessionId}`], ref.kind, accountId, ref.providerId, options.assertCurrent, options.onReplaced);
  return true;
}

export async function clearSessionSubscriptionAccount(
  sessionId: string,
  providerId: string,
): Promise<boolean> {
  const ref = resolveSubscriptionPoolProvider(providerId);
  if (!ref) return false;
  if (!readAccountBinding(`task:${sessionId}`, ref.kind)) return false;
  await deleteAccountBindings([`task:${sessionId}`], ref.kind);
  return true;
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

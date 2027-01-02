import { clearLegacyApiKeyPoolBinding, isRemovedApiKeyAccount, legacyApiKeyPoolBindingRemoved } from '../../../desktop/src/main/subscription-accounts/apiKeyMembers.js';
import { accountProviderId, resolveSubscriptionPoolProvider } from '../../../desktop/src/main/subscription-accounts/placement.js';
import { deleteAccountBindings, readAccountBinding, writeAccountBindings } from '../../../desktop/src/main/subscription-accounts/store.js';

export const UNAVAILABLE = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable';
const UNREADABLE = '[MODEL_CATALOG_UNCONFIRMED] The API keys of this task could not be read. The saved model selection has been kept. Try again.';

function refuseIf(removed: () => boolean): void {
  let lost: boolean;
  try { lost = removed(); } catch { throw new Error(UNREADABLE); }
  if (lost) throw new Error(UNAVAILABLE);
}

function removedApiKey(keys: readonly string[], source?: string): boolean {
  const bindings = keys.map(key => readAccountBinding(key, 'openai')).filter(binding => binding !== undefined);
  if (bindings.length) return bindings.some(({ accountId, via = 'openai' }) => isRemovedApiKeyAccount(accountId)
    && (source === undefined || via === source || accountProviderId('openai', accountId) === source));
  return keys.some(key => key.startsWith('task:') && legacyApiKeyPoolBindingRemoved(key.slice('task:'.length), source));
}

export const assertAccountKept = (accountId: string): void => refuseIf(() => isRemovedApiKeyAccount(accountId));
export const assertTaskApiKeyKept = (keys: readonly string[], source: string): void => refuseIf(() => removedApiKey(keys, source));

export async function forgetRemovedApiKey(sessionId: string, task: { providerId?: string | null; sdkSessionId?: string | null },
  assertCurrent: () => void): Promise<void> {
  const keys = [`task:${sessionId}`, ...(task.sdkSessionId ? [`native:${task.sdkSessionId}`] : [])];
  try { if (!removedApiKey(keys)) return; } catch { return; }
  const chosen = resolveSubscriptionPoolProvider(task.providerId);
  const mainAccountHome = accountProviderId('openai', 'default');
  if (chosen?.kind === 'openai' && !chosen.apiKey) await writeAccountBindings(keys, 'openai', 'default', mainAccountHome, assertCurrent);
  else await deleteAccountBindings(keys, 'openai', assertCurrent);
  await clearLegacyApiKeyPoolBinding(sessionId, assertCurrent);
}

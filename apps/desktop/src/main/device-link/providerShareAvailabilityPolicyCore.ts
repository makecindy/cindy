import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { withCrossProcessLock } from './crossProcessLock.js';
import { captureProviderManagementScope } from '../provider-group/managementScope.js';
import { ownerScopedUserDataPath, activeOwnerScopeKey } from '../appSessionState.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { createLogger } from '../logger.js';
import { isShareAvailabilityNotFoundError } from './providerShareAvailabilityErrorsCore.js';

export { isShareAvailabilityNotFoundError };

const POOL_PREFIX = '!agent-net:';

export function createAvailabilityPolicy(
  disableShareAvailability: (shareId: string) => Promise<void>,
  options?: { assertWritable?: () => void; disableAgentNetPool?: (shareId: string) => Promise<void | 'retained'> },
) {

const log = createLogger('provider-share-availability');
const registry = createOverrideSettingsFile<{ shares: Record<string, string> | null }>({
  filePath: () => ownerScopedUserDataPath('provider-share-availability.json'), scopeKey: activeOwnerScopeKey,
  defaults: () => {
    try { fs.statSync(ownerScopedUserDataPath('provider-share-availability.json')); return { shares: null }; }
    catch (error) { return { shares: (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null }; }
  }, normalize: value => {
    const shares = (value as { shares?: unknown } | null)?.shares;
    if (!shares || typeof shares !== 'object' || Array.isArray(shares)) return { shares: null };
    if (Object.entries(shares).some(([id, provider]) => !id || id.length > 512 || typeof provider !== 'string' || !provider)) return { shares: null };
    return { shares: { ...shares } as Record<string, string> };
  }, log, label: 'provider-share-availability',
  maxBytes: 1024 * 1024, preserveUnreadableFile: true, logLoadedValue: false,
  ...(options?.assertWritable ? { assertWritable: options.assertWritable } : {}),
});
const mutation = new AsyncLocalStorage<{ active: boolean }>();
let tail: Promise<unknown> = Promise.resolve();
function withAvailabilityPolicyLock<T>(work: () => Promise<T>, assertActive?: () => void): Promise<T> {
  const assertCurrent = captureProviderManagementScope();
  const check = () => {
    assertCurrent();
    assertActive?.();
    options?.assertWritable?.();
  };
  const result = tail.then(async () => {
    check();
    const file = ownerScopedUserDataPath('provider-share-availability.lock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return withCrossProcessLock(file, { label: 'provider-share-availability', waitMs: 12_000, beforeAttempt: check }, async status => {
      if (!status.held) throw new Error('Shared standby permissions are busy');
      check();
      return work();
    });
  });
  tail = result.catch(() => undefined);
  return result;
}
function hasAvailabilityRegistrations(): boolean {
  registry.invalidateIfChanged();
  const shares = registry.read().shares;
  return shares !== null && Object.keys(shares).length > 0;
}
function hasAgentNetPoolRegistration(shareId: string): boolean {
  registry.invalidateIfChanged();
  const shares = registry.read().shares;
  if (!shares) throw new Error('Shared standby registrations could not be read');
  return Object.hasOwn(shares, POOL_PREFIX + shareId);
}
async function rememberAvailabilityShare(shareId: string, providerId: string, transport?: 'agent-net', assertActive?: () => void): Promise<void> {
  const key = transport === 'agent-net' ? POOL_PREFIX + shareId : shareId;
  await registry.updateAtomic(({ value }) => {
    if (value.shares === null) throw new Error('Shared standby registrations could not be read');
    return { shares: { ...value.shares, [key]: providerId } };
  }, { assertWritable: () => { assertActive?.(); options?.assertWritable?.(); } });
}
function withAvailabilityPolicyMutation<T>(providerId: string | undefined, work: () => Promise<T>): Promise<T> {
  const owner = activeOwnerScopeKey();
  const run = async () => {
    if (activeOwnerScopeKey() !== owner) throw new Error('Provider share account changed');
    options?.assertWritable?.();
    registry.invalidateIfChanged();
    const registered = registry.read().shares;
    if (registered === null) throw new Error('Shared standby registrations could not be read');
    const shares = Object.entries(registered).filter(([, provider]) => !providerId || provider === providerId);
    if (shares.length) {
      const pruned: string[] = [];
      for (const [id] of shares) {
        if (activeOwnerScopeKey() !== owner) throw new Error('Provider share account changed');
        options?.assertWritable?.();
        try {
          if (id.startsWith(POOL_PREFIX)) {
            if (!options?.disableAgentNetPool) throw new Error('Native pool revocation is unavailable');
            const outcome = await options.disableAgentNetPool(id.slice(POOL_PREFIX.length));
            if (outcome === 'retained') continue;
          } else await disableShareAvailability(id);
          pruned.push(id);
        } catch (error) {
          if (!isShareAvailabilityNotFoundError(error)) throw error;
          log.debug('shared standby registration already absent on server; pruning stale entry');
          pruned.push(id);
        }
      }
      if (pruned.length) {
        const assertStillWritable = () => {
          if (activeOwnerScopeKey() !== owner) throw new Error('Provider share account changed');
          options?.assertWritable?.();
        };
        assertStillWritable();
        await registry.updateAtomic(({ value }) => {
          assertStillWritable();
          if (value.shares === null) throw new Error('Shared standby registrations could not be read');
          const retained = { ...value.shares };
          for (const id of pruned) delete retained[id];
          return { shares: retained };
        }, { assertWritable: assertStillWritable });
      }
    }
    if (activeOwnerScopeKey() !== owner) throw new Error('Provider share account changed');
    options?.assertWritable?.();
    return work();
  };
  if (mutation.getStore()?.active) return run();
  return withAvailabilityPolicyLock(async () => {
    const token = { active: true };
    try { return await mutation.run(token, run); }
    finally { token.active = false; }
  });
}

return { withAvailabilityPolicyLock, rememberAvailabilityShare, withAvailabilityPolicyMutation, hasAgentNetPoolRegistration, hasAvailabilityRegistrations };
}

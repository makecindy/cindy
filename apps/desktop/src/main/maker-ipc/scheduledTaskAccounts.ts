import { eq } from 'drizzle-orm';
import { parsePluginEngineProviderId, pluginEngineProviderId } from '../../shared/pluginEngineProviderId.js';
import { pluginEngineHostProviderIdFromProviderId, pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import type { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { isModelGroupSessionBound } from '../model-groups/sessionBindings.js';
import type { OnTaskAccountReplaced } from '../model-groups/taskAccountRestore.js';
import { bindSessionPluginEngineAccount, clearSessionPluginEngineAccount, pluginEngineAccountOffered } from '../plugin-engine-accounts/runtime.js';
import { readPluginEngineBinding } from '../plugin-engine-accounts/store.js';
import { missingSubscriptionProviderKind, resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { readAccountBinding } from '../subscription-accounts/store.js';
import { bindSessionSubscriptionAccount, clearSessionSubscriptionAccount, subscriptionAccountOffered } from '../subscription-accounts/taskAccount.js';
import {
  ScheduledModelSelectionBusyError, ScheduledTaskAccountRemovedError, updateScheduledModelBaselineIfUnchanged, type ScheduledModelSelection,
} from './scheduledModelSelection.js';

export async function pinRoutedLocalAccount(sessionId: string, providerId: string, accountId: string | undefined, replace = false): Promise<void> {
  if (accountId) {
    if (pluginEngineKeyFromProviderId(providerId)) {
      await bindSessionPluginEngineAccount(sessionId, providerId, accountId, { replace }).catch(() => false);
    } else {
      await bindSessionSubscriptionAccount(sessionId, providerId, accountId, { replace }).catch(() => false);
    }
  }
}

const accountProvider = (providerId: string) => pluginEngineHostProviderIdFromProviderId(providerId) ?? providerId;

function localAccountBindingSlot(providerId: string | null | undefined): string | null {
  if (!providerId) return null;
  const source = accountProvider(providerId);
  const plugin = parsePluginEngineProviderId(source);
  if (plugin) return `acp:${plugin.engineKey}`;
  const kind = resolveSubscriptionPoolProvider(source)?.kind ?? missingSubscriptionProviderKind(source);
  return kind ? `sub:${kind}` : null;
}

function readBoundThrough(sessionId: string, providerId: string): string | undefined {
  const source = accountProvider(providerId);
  const key = `task:${sessionId}`;
  const plugin = parsePluginEngineProviderId(source);
  if (plugin) return readPluginEngineBinding(plugin.engineKey, key)?.via ?? pluginEngineProviderId(plugin.engineKey);
  const kind = resolveSubscriptionPoolProvider(source)?.kind;
  return kind && (readAccountBinding(key, kind)?.via ?? kind);
}

async function unpinTaskAccount(sessionId: string, providerId: string): Promise<void> {
  const source = accountProvider(providerId);
  await (pluginEngineKeyFromProviderId(source) ? clearSessionPluginEngineAccount : clearSessionSubscriptionAccount)(sessionId, source);
}

async function pinTaskAccount(
  sessionId: string, providerId: string, accountId: string, onReplaced?: OnTaskAccountReplaced,
): Promise<boolean> {
  const source = accountProvider(providerId);
  return (pluginEngineKeyFromProviderId(source) ? bindSessionPluginEngineAccount : bindSessionSubscriptionAccount)(
    sessionId, source, accountId, { replace: true, onReplaced });
}

function taskAccountOffered(providerId: string, accountId: string): boolean {
  const source = accountProvider(providerId);
  return (pluginEngineKeyFromProviderId(source) ? pluginEngineAccountOffered : subscriptionAccountOffered)(source, accountId);
}

export function createScheduledTaskAccounts(deps: {
  getDb: typeof getDbClient;
  readTaskAccount(sessionId: string, providerId: string): string | undefined;
  slotOf?: typeof localAccountBindingSlot;
  offers?: typeof taskAccountOffered;
  boundThrough?: typeof readBoundThrough;
  isGrouped?(sessionId: string, baseline: ScheduledModelBaseline): boolean;
  pin?: typeof pinTaskAccount;
  unpin?: typeof unpinTaskAccount;
}) {
  const { slotOf = localAccountBindingSlot, offers = taskAccountOffered, boundThrough = readBoundThrough,
    pin = pinTaskAccount, unpin = unpinTaskAccount,
    isGrouped = (sessionId, baseline) => isModelGroupSessionBound(sessionId, undefined, baseline) } = deps;
  const readAccount = (sessionId: string, providerId: string) => deps.readTaskAccount(sessionId, accountProvider(providerId));
  async function record(sessionId: string, providerId: string | null, replacesAccount = true): Promise<void> {
    const slot = slotOf(providerId);
    if (replacesAccount && !slot) return;
    const client = deps.getDb();
    const [row] = await client.drizzle.select({ baseline: sessions.scheduledModelBaseline })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    const baseline = parseScheduledModelBaseline(row?.baseline);
    if (!baseline || baseline.pendingBotProfileVersion) return;
    const own = baseline.agentDeviceId ? null : baseline.providerId;
    const ownSlot = slotOf(own);
    const recorded = new Set(Object.keys(baseline.priorTaskAccounts ?? {}).map(slotOf));
    const added: Record<string, string | null> = {};
    if (own && ownSlot && !recorded.has(ownSlot) && (own !== providerId || replacesAccount)) {
      const bound = readAccount(sessionId, own);
      const account = bound && (boundThrough(sessionId, own) === accountProvider(own) || offers(own, bound)) ? bound : null;
      if (account || (replacesAccount && slot === ownSlot)) added[own] = account;
    }
    if (replacesAccount && providerId && slot !== ownSlot && !recorded.has(slot)) {
      const bound = readAccount(sessionId, providerId);
      added[(bound && boundThrough(sessionId, providerId)) || providerId] = bound ?? null;
    }
    if (!Object.keys(added).length) return;
    const updated = await updateScheduledModelBaselineIfUnchanged(client, sessionId, {
      ...baseline, priorTaskAccounts: { ...baseline.priorTaskAccounts, ...added },
    }, row!.baseline!);
    if (!updated) throw new ScheduledModelSelectionBusyError('Scheduled model baseline changed before recording prior task account');
  }
  function ownAccount({ agentDeviceId, providerId, priorTaskAccounts = {} }: ScheduledModelBaseline): [string, string | null] | undefined {
    if (agentDeviceId || !providerId) return undefined;
    if (Object.hasOwn(priorTaskAccounts, providerId)) return [providerId, priorTaskAccounts[providerId]!];
    const slot = slotOf(providerId);
    return slot ? Object.entries(priorTaskAccounts).find(([key]) => slotOf(key) === slot) : undefined;
  }
  function removedAccount(sessionId: string, baseline: ScheduledModelBaseline): 'account' | 'provider' | 'grouped' | undefined {
    const { agentDeviceId, providerId } = baseline;
    if (agentDeviceId || !providerId) return undefined;
    const own = ownAccount(baseline);
    const missing = !!missingSubscriptionProviderKind(accountProvider(providerId)) || (!!own && !slotOf(providerId));
    if (!missing && (!own?.[1] || offers(providerId, own[1]))) return undefined;
    if (isGrouped(sessionId, baseline)) return missing ? undefined : 'grouped';
    return missing ? 'provider' : 'account';
  }
  function assertAvailable({ agentDeviceId, providerId, accountId }: ScheduledModelSelection): void {
    if (!agentDeviceId && providerId && accountId && !offers(providerId, accountId)) throw new ScheduledTaskAccountRemovedError();
  }
  return {
    record,
    removedAccount,
    assertAvailable,
    async recordBeforeMove(sessionId: string, { agentDeviceId, providerId, accountId }: ScheduledModelSelection): Promise<void> {
      if (agentDeviceId || accountId === undefined) await record(sessionId, agentDeviceId ? null : providerId, false);
    },
    releaseRemoved(previous: ScheduledModelBaseline, next: ScheduledModelBaseline): ScheduledModelBaseline {
      const { agentDeviceId, providerId } = next;
      const own = ownAccount(next) ?? (slotOf(previous.providerId) ? undefined : ownAccount(previous));
      if (agentDeviceId || !providerId || !slotOf(providerId) || !own) return next;
      const [key, account] = own;
      const { [key]: _replaced, ...others } = next.priorTaskAccounts ?? {};
      return { ...next, priorTaskAccounts: { ...others, [providerId]: account && offers(providerId, account) ? account : null } };
    },
    resolveRestoreProfile(baseline: ScheduledModelBaseline, sessionId: string): ScheduledModelSelection {
      const own = slotOf(baseline.providerId) ? ownAccount(baseline) : undefined;
      return own && (readAccount(sessionId, baseline.providerId!) ?? null) !== own[1] ? { ...baseline, accountId: own[1] } : baseline;
    },
    async restore(
      sessionId: string,
      baseline: ScheduledModelBaseline,
      restoreOptions?: { skipCurrentRowProvider?: boolean; restoredProfile?: ScheduledModelSelection },
    ): Promise<void> {
      const entries = baseline.priorTaskAccounts ? Object.entries(baseline.priorTaskAccounts) : [];
      if (!entries.length) return;
      let skipSlot: string | null = restoreOptions?.restoredProfile
        && !restoreOptions.restoredProfile.agentDeviceId
        && restoreOptions.restoredProfile.accountId !== undefined
        ? slotOf(restoreOptions.restoredProfile.providerId)
        : null;
      if (restoreOptions?.skipCurrentRowProvider) {
        const [row] = await deps.getDb().drizzle.select({
          providerId: sessions.providerId,
          agentDeviceId: sessions.agentDeviceId,
        }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
        skipSlot = row && !row.agentDeviceId ? slotOf(row.providerId) : null;
      }
      for (const [providerId, priorAccountId] of entries) {
        const slot = slotOf(providerId);
        if (slot && slot === skipSlot) continue;
        const pinned = priorAccountId !== null && await pin(sessionId, providerId, priorAccountId).catch(() => false);
        if (!pinned) await unpin(sessionId, providerId).catch(() => {});
      }
    },
    switchTo(sessionId: string, selection: ScheduledModelSelection, restoring?: boolean) {
      const { agentDeviceId, providerId, accountId } = selection;
      if (agentDeviceId || !providerId || accountId === undefined) return undefined;
      return {
        changes: (readAccount(sessionId, providerId) ?? null) !== accountId,
        validate: () => assertAvailable(selection),
        async prepare(): Promise<() => Promise<void>> {
          assertAvailable(selection);
          if (!restoring) await record(sessionId, providerId);
          const previous = readAccount(sessionId, providerId);
          let rollback = async () => { if (previous) await pin(sessionId, providerId, previous); };
          const pinned = accountId !== null && await pin(sessionId, providerId, accountId, restore => { rollback = restore; });
          try {
            if (!pinned) await unpin(sessionId, providerId);
            assertAvailable(selection);
          } catch (error) {
            await rollback();
            throw error;
          }
          return rollback;
        },
        async commit() {},
      };
    },
  };
}

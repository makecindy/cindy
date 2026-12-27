import { eq } from 'drizzle-orm';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import type { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { isModelGroupSessionBound } from '../model-groups/sessionBindings.js';
import type { OnTaskAccountReplaced } from '../model-groups/taskAccountRestore.js';
import { bindSessionPluginEngineAccount, clearSessionPluginEngineAccount, findPluginEngineAccount } from '../plugin-engine-accounts/runtime.js';
import { isMissingSubscriptionProvider, resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { bindSessionSubscriptionAccount, clearSessionSubscriptionAccount, findSubscriptionAccount } from '../subscription-accounts/taskAccount.js';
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

function localAccountBindingSlot(providerId: string | null | undefined): string | null {
  if (!providerId) return null;
  const pluginKey = pluginEngineKeyFromProviderId(providerId);
  if (pluginKey) return `acp:${pluginKey}`;
  const subRef = resolveSubscriptionPoolProvider(providerId);
  return subRef ? `sub:${subRef.kind}` : null;
}

async function unpinTaskAccount(sessionId: string, providerId: string): Promise<void> {
  await (pluginEngineKeyFromProviderId(providerId) ? clearSessionPluginEngineAccount : clearSessionSubscriptionAccount)(sessionId, providerId);
}

async function pinTaskAccount(
  sessionId: string, providerId: string, accountId: string, onReplaced?: OnTaskAccountReplaced,
): Promise<boolean> {
  return (pluginEngineKeyFromProviderId(providerId) ? bindSessionPluginEngineAccount : bindSessionSubscriptionAccount)(
    sessionId, providerId, accountId, { replace: true, onReplaced });
}

const findTaskAccount = (providerId: string, accountId: string) =>
  (pluginEngineKeyFromProviderId(providerId) ? findPluginEngineAccount : findSubscriptionAccount)(providerId, accountId);

export function createScheduledTaskAccounts(deps: {
  getDb: typeof getDbClient;
  readTaskAccount(sessionId: string, providerId: string): string | undefined;
  slotOf?: typeof localAccountBindingSlot;
  find?: typeof findTaskAccount;
  isGrouped?(sessionId: string, baseline: ScheduledModelBaseline): boolean;
  pin?: typeof pinTaskAccount;
  unpin?: typeof unpinTaskAccount;
}) {
  const { slotOf = localAccountBindingSlot, find = findTaskAccount, pin = pinTaskAccount, unpin = unpinTaskAccount,
    isGrouped = (sessionId, baseline) => isModelGroupSessionBound(sessionId, undefined, baseline) } = deps;
  async function record(sessionId: string, providerId: string): Promise<void> {
    const slot = slotOf(providerId);
    if (!slot) return;
    const client = deps.getDb();
    const [row] = await client.drizzle.select({ baseline: sessions.scheduledModelBaseline })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    const baseline = parseScheduledModelBaseline(row?.baseline);
    if (!baseline || baseline.pendingBotProfileVersion) return;
    const existing = baseline.priorTaskAccounts ?? {};
    if (Object.keys(existing).some((key) => slotOf(key) === slot)) return;
    const updated = await updateScheduledModelBaselineIfUnchanged(client, sessionId, {
      ...baseline,
      priorTaskAccounts: { ...existing, [providerId]: deps.readTaskAccount(sessionId, providerId) ?? null },
    }, row!.baseline!);
    if (!updated) throw new ScheduledModelSelectionBusyError('Scheduled model baseline changed before recording prior task account');
  }
  function ownAccount(baseline: ScheduledModelBaseline): [string, string | null] | undefined {
    const slot = baseline.agentDeviceId ? null : slotOf(baseline.providerId);
    return slot ? Object.entries(baseline.priorTaskAccounts ?? {}).find(([providerId]) => slotOf(providerId) === slot) : undefined;
  }
  function losesAccount(sessionId: string, baseline: ScheduledModelBaseline): boolean {
    const { agentDeviceId, providerId } = baseline;
    if (agentDeviceId || !providerId) return false;
    const own = ownAccount(baseline);
    if (own) return own[1] !== null && find(providerId, own[1]) !== 'here';
    const bound = slotOf(providerId) ? deps.readTaskAccount(sessionId, providerId) : undefined;
    return !!bound && find(providerId, bound) === 'removed';
  }
  function removedAccount(sessionId: string, baseline: ScheduledModelBaseline): 'account' | 'provider' | 'grouped' | undefined {
    const missing = !baseline.agentDeviceId && !!baseline.providerId && isMissingSubscriptionProvider(baseline.providerId);
    if (!missing && !losesAccount(sessionId, baseline)) return undefined;
    if (isGrouped(sessionId, baseline)) return missing ? undefined : 'grouped';
    return missing ? 'provider' : 'account';
  }
  function assertAvailable({ agentDeviceId, providerId, accountId }: ScheduledModelSelection): void {
    if (!agentDeviceId && providerId && accountId && find(providerId, accountId) !== 'here') throw new ScheduledTaskAccountRemovedError();
  }
  return {
    record,
    removedAccount,
    assertAvailable,
    releaseRemoved(sessionId: string, baseline: ScheduledModelBaseline): ScheduledModelBaseline {
      if (!losesAccount(sessionId, baseline)) return baseline;
      const key = ownAccount(baseline)?.[0] ?? baseline.providerId!;
      return { ...baseline, priorTaskAccounts: { ...baseline.priorTaskAccounts, [key]: null } };
    },
    resolveRestoreProfile(baseline: ScheduledModelBaseline): ScheduledModelSelection {
      const own = ownAccount(baseline);
      return own ? { ...baseline, accountId: own[1] } : baseline;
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
        changes: (deps.readTaskAccount(sessionId, providerId) ?? null) !== accountId,
        validate: () => assertAvailable(selection),
        async prepare(): Promise<() => Promise<void>> {
          assertAvailable(selection);
          if (accountId !== null && !restoring) await record(sessionId, providerId);
          const previous = deps.readTaskAccount(sessionId, providerId);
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

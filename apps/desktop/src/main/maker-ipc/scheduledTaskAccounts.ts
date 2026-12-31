import { eq } from 'drizzle-orm';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import type { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { bindSessionPluginEngineAccount, clearSessionPluginEngineAccount } from '../plugin-engine-accounts/runtime.js';
import { resolveSubscriptionPoolProvider } from '../subscription-accounts/placement.js';
import { bindSessionSubscriptionAccount, clearSessionSubscriptionAccount } from '../subscription-accounts/taskAccount.js';
import { updateScheduledModelBaselineIfUnchanged, type ScheduledModelSelection } from './scheduledModelSelection.js';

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

export async function unpinRoutedLocalAccount(sessionId: string, providerId: string): Promise<void> {
  if (pluginEngineKeyFromProviderId(providerId)) {
    await clearSessionPluginEngineAccount(sessionId, providerId).catch(() => false);
  } else {
    await clearSessionSubscriptionAccount(sessionId, providerId).catch(() => false);
  }
}

export function createScheduledTaskAccounts(deps: {
  getDb: typeof getDbClient;
  readTaskAccount(sessionId: string, providerId: string): string | undefined;
  slotOf?: typeof localAccountBindingSlot;
  pin?: typeof pinRoutedLocalAccount;
  unpin?: typeof unpinRoutedLocalAccount;
}) {
  const { slotOf = localAccountBindingSlot, pin = pinRoutedLocalAccount, unpin = unpinRoutedLocalAccount } = deps;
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
    if (!updated) throw new Error('Scheduled model baseline changed before recording prior task account');
  }
  return {
    record,
    resolveRestoreProfile(baseline: ScheduledModelBaseline): ScheduledModelSelection {
      if (baseline.agentDeviceId || !baseline.providerId || !baseline.priorTaskAccounts) return baseline;
      const baselineSlot = slotOf(baseline.providerId);
      const match = baselineSlot && Object.entries(baseline.priorTaskAccounts)
        .find(([providerId]) => slotOf(providerId) === baselineSlot);
      return match ? { ...baseline, accountId: match[1] } : baseline;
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
        if (priorAccountId === null) await unpin(sessionId, providerId);
        else await pin(sessionId, providerId, priorAccountId, true);
      }
    },
    switchTo(sessionId: string, { agentDeviceId, providerId, accountId }: ScheduledModelSelection, restoring?: boolean) {
      if (agentDeviceId || !providerId || accountId === undefined) return undefined;
      return {
        changes: (deps.readTaskAccount(sessionId, providerId) ?? null) !== accountId,
        async commit() {
          if (accountId === null) return unpin(sessionId, providerId);
          if (!restoring) await record(sessionId, providerId);
          await pin(sessionId, providerId, accountId, true);
        },
      };
    },
  };
}

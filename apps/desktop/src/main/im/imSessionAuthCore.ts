import type { EngineKind } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';

import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState';
import { getCurrentDbClientSnapshot } from '../localDb/client/current';
import { throwIpcError } from '../utils/ipcValidate';
import type { ResolvedImSessionDefaults, resolveImSessionDefaults } from './defaultSessionSettings';
import type { ImAuthCheckDeps, ImAuthMissing } from './shared/authCheck';
import type { ImOrchestratorConfig } from './shared/types';

export type ImSessionAuthChannel = 'telegram' | 'discord';

type AuthRow = Pick<ResolvedImSessionDefaults, 'agentKind' | 'model' | 'providerId'>;

export interface ImSessionAuthCheckResult {
  ok: boolean;
  missing: ImAuthMissing | null;
  agentKind: EngineKind;
  model: string;
  providerId: string | null;
  providerLabel: string | null;
}

export interface ImSessionAuthPorts {
  resolveDefaults: typeof resolveImSessionDefaults;
  checkAuth(row: AuthRow, providerSnapshot: ProviderView[] | null | undefined, deps: ImAuthCheckDeps): Promise<{ ok: boolean; missing: ImAuthMissing | null }>;
  authDeps: ImAuthCheckDeps;
  pluginEngineName(providerId: string): string | null;
  assertCurrent?(): void;
}

export function captureLocalAccount(): () => void {
  const account = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  const { mode, dataOwnerId } = getActiveAppSession();
  return () => {
    if (!account || mode === 'signed-out' || !dataOwnerId || isAppSessionBoundaryPending()
      || activeOwnerScopeKey() !== owner || getCurrentDbClientSnapshot() !== account)
      throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
  };
}

export async function checkImSessionAuth(
  channel: ImSessionAuthChannel,
  config: ImOrchestratorConfig,
  ports: ImSessionAuthPorts,
): Promise<ImSessionAuthCheckResult> {
  const assertCurrent = ports.assertCurrent ?? (() => {});
  assertCurrent();
  let refresh: Promise<ProviderView[]> | null = null;
  const listProviders = (): Promise<ProviderView[]> => {
    if (!refresh) {
      assertCurrent();
      refresh = ports.authDeps.listProviders();
    }
    return refresh;
  };
  const defaults = await ports.resolveDefaults(config, undefined, channel);
  assertCurrent();
  const row: AuthRow = { agentKind: defaults.agentKind, model: defaults.model, providerId: defaults.providerId };
  const auth = await ports.checkAuth(row, undefined, { ...ports.authDeps, listProviders });
  assertCurrent();
  let providers: ProviderView[] | null;
  try { providers = await listProviders(); } catch { providers = null; }
  assertCurrent();
  const providerLabel = !row.providerId
    ? null
    : row.agentKind === 'acp'
      ? ports.pluginEngineName(row.providerId)
      : (providers?.find(provider => provider.id === row.providerId)?.name ?? null);
  return { ok: auth.ok, missing: auth.missing, agentKind: row.agentKind, model: row.model, providerId: row.providerId, providerLabel };
}

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getProviderShareHostCompleteSnapshot, onProviderShareHostChanged } from '../device-link/providerShareHost.js';
import { createLogger } from '../logger.js';
import { setUpgradeSplitRepair } from '../maker-host/createDesktopProviderService.js';
import { readModelDisableOverrides } from '../maker-host/model-disable-store.js';
import { readProviderPresentation } from '../maker-host/provider-presentation-store.js';
import { isRemoteProviderInvocationAllowed } from '../maker-host/remote-provider-access-store.js';
import { readProviderGroup } from '../provider-group/store.js';
import {
  onSubscriptionAccountSignInEvidenceChanged,
  onSubscriptionAccountsChanged,
  subscriptionAccountSignInEvidence,
} from './runtime.js';
import { executeSubscriptionAccountCommand } from './service.js';
import {
  findUpgradeSplitRepair,
  recordUpgradeSplitRepairStarted,
  settleUpgradeSplitRepairs,
  type UpgradeSplitRepairDeps,
} from './upgradeSplitRepair.js';

const log = createLogger('subscription-upgrade-repair');
const MAX_MERGES_PER_RUN = 16;

export const upgradeSplitRepairDeps: UpgradeSplitRepairDeps = {
  signInEvidence: subscriptionAccountSignInEvidence,
  remoteInvocationAllowed: isRemoteProviderInvocationAllowed,
  sharedProviderIds: () => {
    const shares = getProviderShareHostCompleteSnapshot();
    return shares ? new Set(shares.map((share) => share.providerId)) : null;
  },
  hasProviderGroup: (providerId) => !!readProviderGroup(providerId),
  renamed: (providerId) => !!readProviderPresentation(providerId).name,
  disabled: (providerId) => readModelDisableOverrides().disabledProviders?.[providerId] === true,
};

async function repairOnce(): Promise<void> {
  const owner = activeOwnerScopeKey();
  const isCurrent = () => owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  for (let merges = 0; merges < MAX_MERGES_PER_RUN && isCurrent(); merges++) {
    await settleUpgradeSplitRepairs(owner);
    if (!isCurrent()) return;
    const repair = findUpgradeSplitRepair(upgradeSplitRepairDeps);
    if (!repair) return;
    await recordUpgradeSplitRepairStarted(repair.providerId, owner);
    if (!isCurrent()) return;
    try {
      await executeSubscriptionAccountCommand(
        { action: 'merge', providerId: repair.providerId, target: repair.kind },
        () => {
          if (!isCurrent() || !findUpgradeSplitRepair(upgradeSplitRepairDeps, repair.providerId))
            throw new Error('Subscription upgrade repair no longer applies');
        },
      );
    } finally {
      if (isCurrent()) await settleUpgradeSplitRepairs(owner);
    }
    log.info('merged an upgrade-split subscription provider back into its built-in provider', repair);
  }
}

let flight: Promise<void> | null = null;
let again = false;

function scheduleRepair(): Promise<void> {
  again = true;
  if (flight) return flight;
  flight = (async () => {
    while (again) {
      again = false;
      try {
        await repairOnce();
      } catch (error) {
        log.warn('upgrade-split repair did not complete', { error: error instanceof Error ? error.name : typeof error });
      }
    }
    flight = null;
  })();
  return flight;
}

let started = false;
export function startUpgradeSplitRepair(): void {
  if (started) return;
  started = true;
  setUpgradeSplitRepair(scheduleRepair);
  onSubscriptionAccountsChanged((_provider, resetAccountId, change) => {
    if (!resetAccountId && !change) void scheduleRepair();
  });
  onSubscriptionAccountSignInEvidenceChanged(() => void scheduleRepair());
  onProviderShareHostChanged(() => void scheduleRepair());
}

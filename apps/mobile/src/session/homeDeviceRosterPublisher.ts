export type HomeDeviceRosterState = 'none' | 'partial' | 'complete' | 'cleared';
type DeviceIdentity = { deviceId: string; name: string };

export interface HomeDeviceRosterPublishPolicy {
  publishIdentity: boolean;
  publishDirectory: boolean;
  publishSearchModels: boolean;
}

const NO_PUBLISH: HomeDeviceRosterPublishPolicy = {
  publishIdentity: false,
  publishDirectory: false,
  publishSearchModels: false,
};

/**
 * Coordinates which mounted MobileHome instance (root Home vs. task-drawer Home)
 * may publish global device roster projections into remoteSessionStore.
 *
 * A secondary/pre-warmed Home mounts with `devices = []` and may receive a single
 * `lastPresenceSnapshot` before `readDeviceList()` ever runs. Pushing an empty or
 * presence-only subset into `setDeviceIdentity` makes `buildDeviceIdentity` treat
 * other bound devices with the same display name as stale and hijack their
 * `canonicalDeviceId` mid-session.
 */
export class HomeDeviceRosterPublisher {
  private owner: { accountGeneration: number; ownerId: string } | null = null;

  claim(accountGeneration: number, ownerId: string): void {
    this.owner = { accountGeneration, ownerId };
  }

  reclaimOnFocus(
    accountGeneration: number,
    ownerId: string,
    state: HomeDeviceRosterState,
    local: readonly DeviceIdentity[],
    published: readonly DeviceIdentity[],
  ): boolean {
    if (state !== 'complete') return false;
    if (this.owner?.accountGeneration === accountGeneration && this.owner.ownerId === ownerId) return true;
    if (local.length !== published.length) return false;
    const names = new Map(published.map(device => [device.deviceId, device.name]));
    if (!local.every(device => names.get(device.deviceId) === device.name)) return false;
    this.claim(accountGeneration, ownerId);
    return true;
  }

  resetForAccount(accountGeneration: number): void {
    if (this.owner && this.owner.accountGeneration !== accountGeneration) {
      this.owner = null;
    }
  }

  reset(): void {
    this.owner = null;
  }

  shouldClearRoster(
    accountGeneration: number,
    ownerId: string,
    state: HomeDeviceRosterState,
    screenFocused: boolean,
  ): boolean {
    if (screenFocused) return true;
    if (state === 'none') return false;
    return this.owner === null
      || (this.owner.accountGeneration === accountGeneration && this.owner.ownerId === ownerId);
  }

  canPublish(
    accountGeneration: number,
    ownerId: string,
    state: HomeDeviceRosterState,
    deviceCount: number,
  ): HomeDeviceRosterPublishPolicy {
    if (state === 'none') return NO_PUBLISH;
    if (
      this.owner !== null
      && (this.owner.accountGeneration !== accountGeneration || this.owner.ownerId !== ownerId)
    ) {
      return NO_PUBLISH;
    }
    if (state === 'partial') {
      return {
        publishIdentity: false,
        publishDirectory: true,
        publishSearchModels: true,
      };
    }
    if (state === 'cleared') {
      // A presence patch arriving on top of a cleared empty list is still an incomplete
      // subset until the next complete `readDeviceList()` settles.
      const authoritativeEmpty = deviceCount === 0;
      return {
        publishIdentity: authoritativeEmpty,
        publishDirectory: authoritativeEmpty,
        publishSearchModels: authoritativeEmpty,
      };
    }
    return {
      publishIdentity: true,
      publishDirectory: true,
      publishSearchModels: true,
    };
  }
}

export const homeDeviceRosterPublisher = new HomeDeviceRosterPublisher();

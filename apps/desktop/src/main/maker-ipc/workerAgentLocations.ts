import { getAppCapabilities } from '../appCapabilities.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { handleListDevices, defaultDeps as deviceDirectoryDeps } from '../device-link/ipc.js';
import { isAccessRevokedByPeer } from '../device-link/index.js';
import { providerDirectoryGeneration } from '../device-link/providerMetadataContinuity.js';
import { getReceivedShares, providerShareAgentDeviceId } from '../device-link/providerShareGuest.js';
import { isExecutionDeviceCandidate } from './orcaRemoteWorkers.js';
import type { ControlledModelLocation } from '../../shared/controlledModelCatalog.js';

export type WorkerAgentLocation = ControlledModelLocation;
export type WorkerAgentLocationsReadResult =
  | { status: 'complete'; locations: WorkerAgentLocation[] }
  | { status: 'degraded'; locations: WorkerAgentLocation[] };

type AccountDeviceDirectory = Awaited<ReturnType<typeof handleListDevices>>;
type AccountDeviceList = AccountDeviceDirectory['devices'];

function projectWorkerAgentLocations(
  devices: AccountDeviceList,
  options?: { favoriteSources?: boolean },
): WorkerAgentLocation[] {
  const shares = getReceivedShares().filter((share) => share.status === 'active');
  return [
    ...devices
      .filter(device => isExecutionDeviceCandidate(device) && !isAccessRevokedByPeer(device.deviceId))
      .map((device) => ({ agentDeviceId: device.deviceId, name: device.name || device.deviceId })),
    ...shares.flatMap((share) => {
      try {
        return [{
          agentDeviceId: providerShareAgentDeviceId(share.shareId),
          name: `${share.providerLabel} · ${share.owner.displayName}`,
          ...(options?.favoriteSources ? { favoriteSource: {
            shareId: share.shareId, memberId: share.memberId, providerId: share.providerId,
            owner: { region: share.owner.region },
          } } : {}),
        }];
      } catch {
        return [];
      }
    }),
  ];
}

export async function readWorkerAgentLocations(options?: { favoriteSources?: boolean }): Promise<WorkerAgentLocationsReadResult> {
  if (!getAppCapabilities().canUseDeviceLink) {
    return { status: isAppSessionBoundaryPending() ? 'degraded' : 'complete', locations: [] };
  }
  let devices: AccountDeviceList = [];
  let complete = true;
  try {
    const result = await handleListDevices(deviceDirectoryDeps());
    devices = result.devices;
    complete = result.stale !== true && result.partial !== true;
  } catch {
    complete = false;
  }
  const locations = projectWorkerAgentLocations(devices, options);
  return complete ? { status: 'complete', locations } : { status: 'degraded', locations };
}

export const WORKER_AGENT_LOCATIONS_FRESH_MS = 30_000;
export const WORKER_AGENT_LOCATIONS_SWR_MS = 120_000;

export interface CachedWorkerAgentLocationsDeps<TOwner = unknown> {
  captureOwner(): TOwner;
  directoryGeneration?(): number;
  now?(): number;
  freshMs?: number;
  swrMs?: number;
  canUseDeviceLink?(): boolean;
  isBoundaryPending?(): boolean;
  listDevices?(): Promise<AccountDeviceDirectory>;
  projectLocations?(devices: AccountDeviceList, options?: { favoriteSources?: boolean }): WorkerAgentLocation[];
}

export function createCachedWorkerAgentLocationsReader<TOwner = unknown>(
  deps: CachedWorkerAgentLocationsDeps<TOwner>,
) {
  const nowFn = deps.now ?? Date.now;
  const freshMs = deps.freshMs ?? WORKER_AGENT_LOCATIONS_FRESH_MS;
  const swrMs = Math.max(freshMs, deps.swrMs ?? WORKER_AGENT_LOCATIONS_SWR_MS);
  const directoryGen = deps.directoryGeneration ?? providerDirectoryGeneration;
  const canUseLink = deps.canUseDeviceLink ?? (() => getAppCapabilities().canUseDeviceLink);
  const boundaryPending = deps.isBoundaryPending ?? isAppSessionBoundaryPending;
  const listDevices = deps.listDevices ?? (() => handleListDevices(deviceDirectoryDeps()));
  const project = deps.projectLocations ?? projectWorkerAgentLocations;

  let invalidationVersion = 0;
  let cached: {
    owner: TOwner;
    dirGen: number;
    version: number;
    devices: AccountDeviceList;
    at: number;
  } | undefined;
  let inFlight: {
    owner: TOwner;
    dirGen: number;
    version: number;
    promise: Promise<{ complete: boolean; devices: AccountDeviceList }>;
  } | undefined;

  const isCachedValid = (owner: TOwner, dirGen: number) =>
    !!cached && cached.owner === owner && cached.dirGen === dirGen && cached.version === invalidationVersion;

  const fetchDevices = (
    owner: TOwner,
    dirGen: number,
    version: number,
  ): Promise<{ complete: boolean; devices: AccountDeviceList }> => {
    if (inFlight && inFlight.owner === owner && inFlight.dirGen === dirGen && inFlight.version === version) {
      return inFlight.promise;
    }
    const flightPromise = (async () => {
      try {
        const result = await listDevices();
        const devices = result.devices;
        const complete = result.stale !== true && result.partial !== true;
        if (deps.captureOwner() === owner && directoryGen() === dirGen && invalidationVersion === version) {
          if (complete) cached = { owner, dirGen, version, devices, at: nowFn() };
          else cached = undefined;
        }
        return { complete, devices };
      } catch {
        try {
          if (deps.captureOwner() === owner && directoryGen() === dirGen && invalidationVersion === version) {
            cached = undefined;
          }
        } catch {}
        return { complete: false, devices: [] as AccountDeviceList };
      }
    })();
    const flight = { owner, dirGen, version, promise: flightPromise };
    inFlight = flight;
    void flightPromise.finally(() => {
      if (inFlight === flight) inFlight = undefined;
    });
    return flightPromise;
  };

  return {
    async read(options?: { favoriteSources?: boolean; forceRefresh?: boolean }): Promise<WorkerAgentLocationsReadResult> {
      if (!canUseLink()) {
        cached = undefined;
        return { status: boundaryPending() ? 'degraded' : 'complete', locations: [] };
      }
      const owner = deps.captureOwner();
      const dirGen = directoryGen();
      const version = invalidationVersion;
      if (!options?.forceRefresh && isCachedValid(owner, dirGen)) {
        const age = nowFn() - cached!.at;
        if (age <= freshMs) {
          return { status: 'complete', locations: project(cached!.devices, options) };
        }
        if (age <= swrMs) {
          void fetchDevices(owner, dirGen, version);
          return { status: 'complete', locations: project(cached!.devices, options) };
        }
      }
      const fetched = await fetchDevices(owner, dirGen, version);
      return {
        status: fetched.complete ? 'complete' : 'degraded',
        locations: project(fetched.devices, options),
      };
    },
    invalidate(): void {
      invalidationVersion += 1;
      cached = undefined;
      inFlight = undefined;
    },
  };
}

export async function listWorkerAgentLocations(): Promise<WorkerAgentLocation[]> {
  return (await readWorkerAgentLocations()).locations;
}

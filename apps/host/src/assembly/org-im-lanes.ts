import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { setOrgImLaneSource } from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import { GHOST_ORG_IM_PROVIDERS } from '../../../desktop/src/shared/ghost.js';
import { readHostOrgImLane, type HostOrgImLanePorts } from '../plugins/orgImLaneCore.js';
import type { SharedWiringServices } from './wiring/services.js';

export function bindHostOrgImLanes(services: Pick<SharedWiringServices, 'captureOfficialIm' | 'hostWriteRefusal'>): void {
  const ports: HostOrgImLanePorts = {
    isAvailable: () => getAppCapabilities().canUseCindyAccountServices && !services.hostWriteRefusal(),
    captureOfficial: () => services.captureOfficialIm(),
  };
  for (const provider of GHOST_ORG_IM_PROVIDERS) setOrgImLaneSource(provider, () => readHostOrgImLane(provider, ports));
}

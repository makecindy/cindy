import type { OrgImLaneSnapshot } from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import type { GhostOrgImProvider } from '../../../desktop/src/shared/ghost.js';

export interface HostOrgImLanePorts {
  isAvailable(): boolean;
  captureOfficial(): {
    officialSettings(): { manager: { snapshot(): Readonly<Record<GhostOrgImProvider, OrgImLaneSnapshot>> } };
  } | null;
}

export function readHostOrgImLane(provider: GhostOrgImProvider, ports: HostOrgImLanePorts): OrgImLaneSnapshot | null {
  try {
    if (!ports.isAvailable()) return null;
    const official = ports.captureOfficial();
    if (!official) return null;
    const { url, enabled, binding } = official.officialSettings().manager.snapshot()[provider];
    return { url, enabled, binding: binding && { state: binding.state, scopeName: binding.scopeName } };
  } catch {
    return null;
  }
}

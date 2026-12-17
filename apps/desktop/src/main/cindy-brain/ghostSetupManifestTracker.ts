import type { InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart, installedGhostMutationTargetToken } from '../../shared/pluginIdentity.js';
import type { GhostSetupChangeBus } from './ghostSetupChangeBus.js';

export class GhostSetupManifestTracker {
  private fingerprints = new Map<string, string>();

  constructor(
    private readonly changeBus: GhostSetupChangeBus,
    private readonly isAvailable: (ghostId: string) => boolean,
  ) {}

  seed(ghosts: InstalledGhost[]): void {
    this.fingerprints = this.snapshot(ghosts);
  }

  note(ghosts: InstalledGhost[]): string[] {
    const next = this.snapshot(ghosts);
    const changed = new Set([...this.fingerprints.keys(), ...next.keys()]);
    const changedIds = [...changed]
      .filter((ghostId) => this.fingerprints.get(ghostId) !== next.get(ghostId))
      .sort();

    this.fingerprints = next;
    for (const ghostId of changedIds) {
      this.changeBus.emit(ghostId, { source: 'manifest' });
    }
    return changedIds;
  }

  private snapshot(ghosts: InstalledGhost[]): Map<string, string> {
    return new Map(
      ghosts.map((ghost) => [
        installedGhostStoragePart(ghost),
        JSON.stringify({
          enabled: ghost.enabled,
          available: this.isAvailable(installedGhostStoragePart(ghost)),
          manifest: ghost.manifest,
          target: installedGhostMutationTargetToken(ghost, ''),
        }),
      ]),
    );
  }
}

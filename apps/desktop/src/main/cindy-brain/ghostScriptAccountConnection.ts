import type { GhostSecretOauthDecl, InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';

export interface GhostOauthAccountConnectionView {
  isDefault: boolean;
  status: 'connected' | 'expired';
}

export type GhostOauthAccountLister = (
  instanceKey: string,
  secretKey: string,
  decl: GhostSecretOauthDecl,
) => readonly GhostOauthAccountConnectionView[];

export function hasConnectedDefaultOauthAccounts(
  ghost: InstalledGhost,
  listAccounts: GhostOauthAccountLister,
): boolean {
  const instanceKey = installedGhostStoragePart(ghost);
  try {
    return (ghost.manifest.network?.secrets ?? []).every(
      (secret) =>
        secret.source !== 'oauth' ||
        !secret.oauth ||
        listAccounts(instanceKey, secret.key, secret.oauth).some(
          (account) => account.isDefault && account.status === 'connected',
        ),
    );
  } catch {
    return true;
  }
}

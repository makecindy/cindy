import type { InstalledGhost } from '../../shared/ghost.js';
import { isReusableSavedSecret, type GhostAccountReuseGroup } from '../../shared/pluginAccountReuse.js';
import type { GhostOauthAccountManager } from './ghostOauthAccounts.js';
import type { GhostSavedCredentialManager } from './ghostSavedCredentials.js';

export function listReusableAccounts(id: string, ghost: InstalledGhost,
  saved: () => Pick<GhostSavedCredentialManager, 'list'>,
  oauth: () => Pick<GhostOauthAccountManager, 'listAccounts' | 'listReusableAccounts'>,
): GhostAccountReuseGroup[] {
  return (ghost.manifest.network?.secrets ?? []).flatMap<GhostAccountReuseGroup>(secret => {
    if (isReusableSavedSecret(secret)) return [{ ...saved().list(id, secret.key), label: secret.label }];
    if (secret.source !== 'oauth' || !secret.oauth) return [];
    const manager = oauth();
    return [{ key: secret.key, label: secret.label,
      options: ghost.enabled && ghost.approval?.state === 'approved' ? manager.listReusableAccounts(id, secret.key, secret.oauth) : [],
      accounts: manager.listAccounts(id, secret.key, secret.oauth).filter(account => account.reused)
        .map(({ id, label, status }) => ({ id, label, status })),
    }];
  });
}

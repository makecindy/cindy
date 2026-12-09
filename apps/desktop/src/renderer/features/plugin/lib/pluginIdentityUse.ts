import { normalizedOidcTokenHosts, type GhostManifest } from '../../../../shared/ghost';
import type { PluginPresentationOrigin } from './pluginMarketPresentation';

export type PluginIdentityAuthorization = 'personal' | 'organization-adopted' | 'organization-not-adopted';

export interface PluginIdentityUse {
  hosts: string[];
  authorization: PluginIdentityAuthorization | null;
}

export function pluginIdentityUse(
  manifest: Pick<GhostManifest, 'network'> | undefined,
  origin: PluginPresentationOrigin | undefined,
  organizationAdopted: boolean,
  membershipKind: 'personal' | 'org' | null | undefined,
): PluginIdentityUse | null {
  const secrets = manifest?.network?.secrets?.filter((secret) => secret.source === 'oidc-token') ?? [];
  if (secrets.length === 0) return null;
  const hosts = normalizedOidcTokenHosts(secrets.flatMap((secret) => secret.inject?.hosts ?? []));
  if (membershipKind === 'org') {
    if (origin === 'organization') return { hosts, authorization: 'organization-adopted' };
    if (origin !== 'public') return { hosts, authorization: null };
    return { hosts, authorization: organizationAdopted ? 'organization-adopted' : 'organization-not-adopted' };
  }
  return { hosts, authorization: origin === 'public' && membershipKind === 'personal' ? 'personal' : null };
}

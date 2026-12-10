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
  if (secrets.length === 0 || origin === 'organization') return null;
  if (membershipKind === 'org' && origin !== 'public') return null;
  const hosts = normalizedOidcTokenHosts(secrets.flatMap((secret) => secret.inject?.hosts ?? []));
  if (membershipKind === 'org') {
    return { hosts, authorization: organizationAdopted ? 'organization-adopted' : 'organization-not-adopted' };
  }
  return { hosts, authorization: origin === 'public' && membershipKind === 'personal' ? 'personal' : null };
}

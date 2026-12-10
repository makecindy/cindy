import { normalizedOidcTokenHosts, type GhostManifest } from '../../../../shared/ghost';
import type { PluginPresentationOrigin } from './pluginMarketPresentation';

export type PluginIdentityAuthorization = 'personal';

export interface PluginIdentityUse {
  hosts: string[];
  authorization: PluginIdentityAuthorization | null;
}

export function pluginIdentityUse(
  manifest: Pick<GhostManifest, 'network'> | undefined,
  origin: PluginPresentationOrigin | undefined,
  membershipKind: 'personal' | 'org' | null | undefined,
): PluginIdentityUse | null {
  const secrets = manifest?.network?.secrets?.filter((secret) => secret.source === 'oidc-token') ?? [];
  if (secrets.length === 0 || origin !== 'public' || membershipKind === 'org') return null;
  const hosts = normalizedOidcTokenHosts(secrets.flatMap((secret) => secret.inject?.hosts ?? []));
  return { hosts, authorization: membershipKind === 'personal' ? 'personal' : null };
}

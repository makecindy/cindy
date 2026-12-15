import type { GhostManifest } from '../../../../shared/ghost';
import type { PluginPresentationOrigin } from './pluginMarketPresentation';

export function showsPluginIdentityUse(
  manifest: Pick<GhostManifest, 'network'> | undefined,
  origin: PluginPresentationOrigin | undefined,
  membershipKind: 'personal' | 'org' | null | undefined,
): boolean {
  const declares = manifest?.network?.secrets?.some((secret) => secret.source === 'oidc-token') === true;
  return declares && origin === 'public' && membershipKind === 'personal';
}

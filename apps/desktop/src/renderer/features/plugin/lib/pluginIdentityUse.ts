import { normalizedOidcTokenHosts, type GhostManifest } from '../../../../shared/ghost';
import type { PluginPresentationOrigin } from './pluginMarketPresentation';

export type PluginIdentityAuthorization = 'personal';

export interface PluginIdentityUse {
  hosts: string[];
  authorization: PluginIdentityAuthorization | null;
}

/**
 * 插件详情里“使用 Cindy 身份”一块的内容。只在个人身份下显示：
 * 企业插件、以及企业身份下的任何插件都不显示，与 main 一致（企业添加沿用现有的发布者标识）。
 */
export function pluginIdentityUse(
  manifest: Pick<GhostManifest, 'network'> | undefined,
  origin: PluginPresentationOrigin | undefined,
  membershipKind: 'personal' | 'org' | null | undefined,
): PluginIdentityUse | null {
  const secrets = manifest?.network?.secrets?.filter((secret) => secret.source === 'oidc-token') ?? [];
  if (secrets.length === 0 || origin === 'organization' || membershipKind === 'org') return null;
  const hosts = normalizedOidcTokenHosts(secrets.flatMap((secret) => secret.inject?.hosts ?? []));
  return { hosts, authorization: origin === 'public' && membershipKind === 'personal' ? 'personal' : null };
}

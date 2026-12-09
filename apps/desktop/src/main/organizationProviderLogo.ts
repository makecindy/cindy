import type { ProviderView } from '@cindy/model-providers';
import { isXdOrgUser, type XdOrgIdentity } from '../shared/xdOrg.js';

const XD_CODEX_MODEL_PREFIX = 'byok-openai-codex/';

export function organizationProviderLogoKind(
  provider: ProviderView,
  user: XdOrgIdentity | null | undefined,
): ProviderView['logoKind'] {
  if (provider.source !== 'organization' || !isXdOrgUser(user)) return undefined;
  return Object.values(provider.models).some(models =>
    models?.some(model => model.id.startsWith(XD_CODEX_MODEL_PREFIX)))
    ? 'openai-spectrum' : undefined;
}

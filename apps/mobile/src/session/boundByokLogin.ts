import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON, isAcpSignInRequiredStartupError } from '@cindy/maker-shared/error-redaction';
import { useTranslation } from 'react-i18next';

import type { MobilePluginEngine } from './pluginEngines';

export function useBoundByokLoginMessage(
  engine: MobilePluginEngine | null | undefined,
  reason: string | null | undefined,
  message: string | null | undefined,
  providerId?: string | null,
): string | null {
  const { t } = useTranslation();
  if (reason === ACP_ACTION_REQUIRED_REASON || reason === ACP_POLICY_REFUSAL_REASON) return null;
  if (!engine?.boundByok?.pluginOwnLogin || (providerId && providerId !== engine.providerId)) return null;
  if (reason !== 'acp-auth-required' && !isAcpSignInRequiredStartupError(message ?? '')) return null;
  return t('session.common.boundByokPluginSignIn', { plugin: engine.name });
}

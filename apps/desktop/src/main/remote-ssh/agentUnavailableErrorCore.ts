import type { AgentUnavailableReason } from '@cindy/maker-remote-ssh';
import type { SupportedLocale } from '../../shared/locale.js';

const AGENT_AUTH_MARKER = '# xdt-maker:auth=agent';
const DIRECT_KEY_AUTH_MARKER = '# xdt-maker:auth=key';

export type AgentUnavailableTranslate = (key: string, locale?: SupportedLocale) => string;

export function formatAgentUnavailableErrorWith(
  translate: AgentUnavailableTranslate,
  reason?: AgentUnavailableReason,
  locale?: SupportedLocale,
): string {
  switch (reason) {
    case 'environment-unset':
      return translate('settings.remote.agentError.environmentUnset', locale);
    case 'endpoint-empty':
      return translate('settings.remote.agentError.endpointEmpty', locale);
    case 'endpoint-unavailable':
      return translate('settings.remote.agentError.endpointUnavailable', locale);
    default:
      return translate('settings.remote.agentError.defaultUnavailable', locale)
        .replaceAll('{{agentMarker}}', AGENT_AUTH_MARKER)
        .replaceAll('{{marker}}', DIRECT_KEY_AUTH_MARKER);
  }
}

import type { AgentUnavailableReason } from '@cindy/maker-remote-ssh';

type Translate = (key: string) => string;

const AGENT_AUTH_MARKER = '# xdt-maker:auth=agent';
const DIRECT_KEY_AUTH_MARKER = '# xdt-maker:auth=key';

export function formatSshAgentUnavailableMessage(
  translate: Translate,
  reason?: AgentUnavailableReason,
): string {
  switch (reason) {
    case 'environment-unset': return translate('settings.remote.agentError.environmentUnset');
    case 'endpoint-empty': return translate('settings.remote.agentError.endpointEmpty');
    case 'endpoint-unavailable': return translate('settings.remote.agentError.endpointUnavailable');
    default: return translate('settings.remote.agentError.defaultUnavailable')
      .replaceAll('{{agentMarker}}', AGENT_AUTH_MARKER)
      .replaceAll('{{marker}}', DIRECT_KEY_AUTH_MARKER);
  }
}

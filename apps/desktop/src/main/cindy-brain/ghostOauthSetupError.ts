import type { GhostSetupErrorCode } from '../../shared/ghost.js';
import type { GhostOauthConnectResult } from './ghostOauthAccounts.js';

type GhostOauthConnectError = Exclude<GhostOauthConnectResult, { ok: true }>['error'];

export function mapGhostOauthConnectError(error: GhostOauthConnectError): GhostSetupErrorCode {
  switch (error) {
    case 'CANCELLED':
      return 'AUTH_CANCELLED';
    case 'NETWORK':
      return 'AUTH_NETWORK';
    case 'SERVICE_UNAVAILABLE':
      return 'AUTH_SERVICE_UNAVAILABLE';
    default:
      return 'AUTH_FAILED';
  }
}

import { heldCredentialError } from './held-credentials.js';
import type { createGrokOAuthService } from '../../../desktop/src/main/maker-host/grok-oauth-login.js';

type GrokService = ReturnType<typeof createGrokOAuthService>;

export const GROK_REFRESH_MARGIN_SEC = 120;

export function holdGrokLoginWrites(service: GrokService, ports: {
  isProfileHeld(): boolean;
  readStoredLogin(providerId: string): string | null;
}): GrokService {
  const rejected = new Map<string, string>();
  const held = () => ports.isProfileHeld();
  const expiresAt = (providerId: string): number | null => {
    try {
      const value = JSON.parse(ports.readStoredLogin(providerId) ?? 'null')?.expires_at;
      return typeof value === 'number' ? value : null;
    } catch { return null; }
  };
  const refusal = heldCredentialError;
  return {
    ...service,
    async getGrokAccessToken(providerId = 'xai') {
      if (!held()) { rejected.clear(); return service.getGrokAccessToken(providerId); }
      const token = service.peekGrokAccessToken(providerId);
      if (token && rejected.get(providerId) === token) throw refusal('xAI rejected this SuperGrok sign-in, and it is not renewed or signed out');
      if (token) rejected.delete(providerId);
      const exp = expiresAt(providerId);
      if (token && exp !== null && Date.now() >= exp - GROK_REFRESH_MARGIN_SEC * 1000)
        throw refusal('the SuperGrok sign-in has expired, and it is not renewed');
      return service.getGrokAccessToken(providerId);
    },
    async recoverGrokAuthAfterRejection(rejectedAccessToken: string, providerId = 'xai') {
      if (!held()) { rejected.clear(); return service.recoverGrokAuthAfterRejection(rejectedAccessToken, providerId); }
      if (service.peekGrokAccessToken(providerId) !== rejectedAccessToken) return 'superseded';
      rejected.set(providerId, rejectedAccessToken);
      return 'unchanged';
    },
  };
}

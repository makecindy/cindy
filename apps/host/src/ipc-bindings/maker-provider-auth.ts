import { peekClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface MakerProviderAuthDeps {
  claudeOAuth: {
    isProfileHeld(): boolean;
    isBound(options: { repair: boolean }): boolean;
    cachedLoggedIn(): boolean;
    refresh(maxAgeMs: number): Promise<unknown>;
  };
}

export const MAKER_PROVIDER_AUTH_RESULT_FIELDS: HostIpcResultFields = {
  'maker:claude-oauth:status': { result: { authorized: 'required' } },
};

export function hostClaudeOAuthPorts(options: {
  isProfileHeld(): boolean;
  refresh(maxAgeMs: number): Promise<unknown>;
}): MakerProviderAuthDeps['claudeOAuth'] {
  return {
    isProfileHeld: () => options.isProfileHeld(),
    isBound: ({ repair }) => isNativeProviderAuthBound('anthropic', { repair }),
    cachedLoggedIn: () => peekClaudeCliLoginStatus()?.loggedIn === true,
    refresh: maxAgeMs => options.refresh(maxAgeMs),
  };
}

export async function readHostClaudeOAuthStatus(ports: MakerProviderAuthDeps['claudeOAuth']): Promise<{ authorized: boolean }> {
  const heldAnswer = () => ({ authorized: ports.cachedLoggedIn() && ports.isBound({ repair: false }) });
  if (ports.isProfileHeld()) return heldAnswer();
  if (ports.isBound({ repair: true })) await ports.refresh(30_000);
  if (ports.isProfileHeld()) return heldAnswer();
  return { authorized: ports.cachedLoggedIn() && ports.isBound({ repair: true }) };
}

export function makerProviderAuthIpcBindings(deps: MakerProviderAuthDeps): Record<string, HostIpcBinding> {
  return {
    'maker:claude-oauth:status': () => readHostClaudeOAuthStatus(deps.claudeOAuth),
  };
}

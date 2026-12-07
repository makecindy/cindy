/**
 * Host IPC bindings for the `maker-provider-auth` registry family:
 * - `maker:claude-oauth:status`
 *
 * The desktop's answer (bootstrap-electron.ts): with the Claude subscription bound to this profile,
 * refresh the CLI login status when it is older than 30 s, then report the bound login. While a
 * Cindy desktop app running on its own uses this profile (coexistence plan A) the Host neither runs
 * the CLI, which may renew and rewrite the shared sign-in, nor repairs the binding; it answers from
 * the cached status and the binding as it is on disk. A hold that begins once this read is under way
 * is caught where the CLI launches: provider-config.ts refuses each launch while held
 * (held-credentials.ts holdClaudeStatusProbe).
 */

import { peekClaudeCliLoginStatus } from '../../../desktop/src/main/maker-host/claude-native-cli-status.js';
import { isNativeProviderAuthBound } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import type { HostIpcBinding, HostIpcResultFields } from './index.js';

export interface MakerProviderAuthDeps {
  claudeOAuth: {
    isProfileHeld(): boolean;
    /** nativeProviderAuthBinding.ts isNativeProviderAuthBound('anthropic', { repair }). */
    isBound(options: { repair: boolean }): boolean;
    /** The cached CLI login status (claude-native-cli-status.ts peek). */
    cachedLoggedIn(): boolean;
    /** The CLI login status, refreshed when older than `maxAgeMs`. */
    refresh(maxAgeMs: number): Promise<unknown>;
  };
}

export const MAKER_PROVIDER_AUTH_RESULT_FIELDS: HostIpcResultFields = {
  'maker:claude-oauth:status': { result: { authorized: 'required' } },
};

/** The production ports: this profile's Anthropic binding and the cached CLI login status. */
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

/** The answer of `maker:claude-oauth:status`. */
export async function readHostClaudeOAuthStatus(ports: MakerProviderAuthDeps['claudeOAuth']): Promise<{ authorized: boolean }> {
  const heldAnswer = () => ({ authorized: ports.cachedLoggedIn() && ports.isBound({ repair: false }) });
  if (ports.isProfileHeld()) return heldAnswer();
  if (ports.isBound({ repair: true })) await ports.refresh(30_000);
  // A hold that began while the CLI ran: answer without repairing.
  if (ports.isProfileHeld()) return heldAnswer();
  return { authorized: ports.cachedLoggedIn() && ports.isBound({ repair: true }) };
}

export function makerProviderAuthIpcBindings(deps: MakerProviderAuthDeps): Record<string, HostIpcBinding> {
  return {
    'maker:claude-oauth:status': () => readHostClaudeOAuthStatus(deps.claudeOAuth),
  };
}

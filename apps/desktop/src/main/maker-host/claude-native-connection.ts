import {
  bindNativeProviderAuth,
  isNativeProviderAuthBound,
  unbindNativeProviderAuth,
} from './nativeProviderAuthBinding.js';
import { retainProviderPresentationAfterAuthChange } from './provider-presentation-store.js';
import { readClaudeCliLoginStatus, type ClaudeCliLoginStatus } from './claude-native-cli.desktop.js';

export async function readClaudeNativeLogin(options?: {
  maxAgeMs?: number;
  staleWhileRevalidate?: boolean;
  force?: boolean;
}): Promise<ClaudeCliLoginStatus | null> {
  if (!isNativeProviderAuthBound('anthropic')) return null;
  const status = await readClaudeCliLoginStatus(options);
  return status.loggedIn ? status : null;
}

export function connectClaudeNativeLogin(): void {
  bindNativeProviderAuth('anthropic', { sharedSystem: true });
  void retainProviderPresentationAfterAuthChange('anthropic');
}

export async function disconnectClaudeNativeLogin(): Promise<void> {
  unbindNativeProviderAuth('anthropic', { revoked: true });
  await retainProviderPresentationAfterAuthChange('anthropic');
}

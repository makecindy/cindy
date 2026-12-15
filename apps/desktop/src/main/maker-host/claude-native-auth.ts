import { isNativeProviderAuthBound } from './nativeProviderAuthBinding.js';
import { peekClaudeCliLoginStatus } from './claude-native-cli-status.js';

export function hasClaudeNativeLogin(): boolean {
  return peekClaudeCliLoginStatus()?.loggedIn === true && isNativeProviderAuthBound('anthropic');
}

export function hasClaudeNativeLoginReadOnly(): boolean {
  return peekClaudeCliLoginStatus()?.loggedIn === true && isNativeProviderAuthBound('anthropic', { repair: false });
}

export function hasClaudeNativeLoginUnbound(): boolean {
  return peekClaudeCliLoginStatus()?.loggedIn === true;
}

import fs from 'node:fs';
import path from 'node:path';

import type { LocalCliId } from '../../shared/localCliDetect.js';
import { inspectCodexAuthInvalidationMarkerPresence } from './codex-auth-invalidation.js';
import { isNativeProviderAuthBound, isNativeProviderAuthSelfAuthorized } from './nativeProviderAuthBinding.js';

export function haveSameStableFileIdentity(
  left: { dev: bigint; ino: bigint },
  right: { dev: bigint; ino: bigint },
): boolean {
  return left.ino !== 0n && right.ino !== 0n && left.dev === right.dev && left.ino === right.ino;
}

export function isCodexLoginInheritedFromCli(cindyCodexHome: string, cliCodexHome: string): boolean {
  try {
    if (!isNativeProviderAuthBound('openai', { repair: false })) return false;
    if (inspectCodexAuthInvalidationMarkerPresence(cindyCodexHome) !== 'absent') return false;
    const localAuth = path.join(cindyCodexHome, 'auth.json');
    const cliAuth = path.join(cliCodexHome, 'auth.json');
    if (!fs.existsSync(localAuth) || !fs.existsSync(cliAuth)) return false;
    return haveSameStableFileIdentity(
      fs.statSync(localAuth, { bigint: true }),
      fs.statSync(cliAuth, { bigint: true }),
    );
  } catch {
    return false;
  }
}

export function isLocalCliCredentialSharedWithCindy(
  cli: Exclude<LocalCliId, 'pi-cli'>,
  homes: { cindyCodexHome: string; cliCodexHome: string },
): boolean {
  try {
    const providerId = cli === 'claude-cli' ? 'anthropic' : 'openai';
    if (isNativeProviderAuthSelfAuthorized(providerId, { repair: false })) return false;
    if (cli === 'claude-cli') return true;
    return isCodexLoginInheritedFromCli(homes.cindyCodexHome, homes.cliCodexHome);
  } catch {
    return false;
  }
}

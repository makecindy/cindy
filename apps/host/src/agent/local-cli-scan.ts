/**
 * The local CLI scan for the Host runtime (`maker:provider:local-cli-scan`).
 *
 * The scan body lives in the Desktop's zero-Electron core (`localCliDetectCore.ts`) and the
 * "Cindy already uses this login" judgment in `localCliCredentialShare.ts`; both ends call the
 * same two. This module only answers where the homes are and whether Claude Code has a login.
 * The scan is a pure read, so it stays allowed while a desktop holds the profile: it never
 * repairs the binding file, takes its lock or reads a credential's contents.
 */
import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { codexHomeDir } from '../../../desktop/src/shared/codexHome.js';
import { hasClaudeNativeLoginReadOnly } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { isLocalCliCredentialSharedWithCindy } from '../../../desktop/src/main/maker-host/localCliCredentialShare.js';
import type { LocalCliScanDeps } from '../../../desktop/src/main/maker-ipc/localCliDetectCore.js';
import { scanLocalCliAuth } from '../../../desktop/src/main/maker-ipc/localCliDetectCore.js';
import type { LocalCliDetection } from '../../../desktop/src/shared/localCliDetect.js';

/**
 * @param cindyCodexHome The Host profile's `codex-home` (not the CLI's home): its `auth.json` is
 *   hard-linked to the scanned CLI's login when Cindy shares it.
 */
export function createHostLocalCliScanDeps(cindyCodexHome: string): LocalCliScanDeps {
  const home = homedir();
  const cliCodexHome = codexHomeDir(process.env, home);
  return {
    homeDir: home,
    codexHomeDir: cliCodexHome,
    isDirectory: async target => {
      try { return (await stat(target)).isDirectory(); } catch { return false; }
    },
    isFile: async target => {
      try { return (await stat(target)).isFile(); } catch { return false; }
    },
    hasClaudeLogin: () => {
      try { return hasClaudeNativeLoginReadOnly(); } catch { return false; }
    },
    isCredentialSharedWithCindy: cli => isLocalCliCredentialSharedWithCindy(cli, { cindyCodexHome, cliCodexHome }),
  };
}

export async function scanHostLocalCli(cindyCodexHome: string): Promise<LocalCliDetection[]> {
  return scanLocalCliAuth(createHostLocalCliScanDeps(cindyCodexHome));
}

export function hostCindyCodexHome(profileDir: string): string {
  return path.join(profileDir, 'codex-home');
}

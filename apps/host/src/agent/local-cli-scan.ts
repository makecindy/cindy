import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';
import path from 'node:path';

import { codexHomeDir } from '../../../desktop/src/shared/codexHome.js';
import { hasClaudeNativeLoginReadOnly } from '../../../desktop/src/main/maker-host/claude-native-auth.js';
import { isLocalCliCredentialSharedWithCindy } from '../../../desktop/src/main/maker-host/localCliCredentialShare.js';
import type { LocalCliScanDeps } from '../../../desktop/src/main/maker-ipc/localCliDetectCore.js';
import { scanLocalCliAuth } from '../../../desktop/src/main/maker-ipc/localCliDetectCore.js';
import type { LocalCliDetection } from '../../../desktop/src/shared/localCliDetect.js';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../desktop/src/shared/piGoogleAiUltra.js';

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

export async function scanHostLocalCli(cindyCodexHome: string, hasLocalPiLogin = false): Promise<LocalCliDetection[]> {
  const detections = await scanLocalCliAuth(createHostLocalCliScanDeps(cindyCodexHome));
  if (hasLocalPiLogin) {
    detections.push({ cli: 'pi-cli', providerId: PI_GOOGLE_AI_ULTRA_PROVIDER, installed: true, loggedIn: true, sharedWithCindy: false });
  }
  return detections;
}

export function hostCindyCodexHome(profileDir: string): string {
  return path.join(profileDir, 'codex-home');
}

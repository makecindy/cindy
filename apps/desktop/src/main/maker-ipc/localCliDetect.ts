import { homedir } from 'node:os';
import { stat } from 'node:fs/promises';

import { codexHomeDir } from '../../shared/codexHome.js';
import { hasClaudeNativeLoginReadOnly } from '../maker-host/claude-native-auth.js';
import { getCodexHome } from '../maker-host/codex-home-path.js';
import { isLocalCliCredentialSharedWithCindy } from '../maker-host/localCliCredentialShare.js';
import type { LocalCliScanDeps } from './localCliDetectCore.js';

export { scanLocalCliAuth } from './localCliDetectCore.js';
export type { LocalCliScanDeps } from './localCliDetectCore.js';

export function createLocalCliScanDeps(): LocalCliScanDeps {
  const home = homedir();
  const cliCodexHome = codexHomeDir(process.env, home);
  return {
    homeDir: home,
    codexHomeDir: cliCodexHome,
    isDirectory: async (path) => {
      try {
        return (await stat(path)).isDirectory();
      } catch {
        return false;
      }
    },
    isFile: async (path) => {
      try {
        return (await stat(path)).isFile();
      } catch {
        return false;
      }
    },
    hasClaudeLogin: () => {
      try {
        return hasClaudeNativeLoginReadOnly();
      } catch {
        return false;
      }
    },
    isCredentialSharedWithCindy: (cli) => {
      try {
        return isLocalCliCredentialSharedWithCindy(cli, { cindyCodexHome: getCodexHome(), cliCodexHome });
      } catch {
        return false;
      }
    },
  };
}

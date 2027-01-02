import { join } from 'node:path';

import {
  LOCAL_CLI_DETECT_MAP,
  type LocalCliDetection,
  type LocalCliId,
} from '../../shared/localCliDetect.js';

export interface LocalCliScanDeps {
  homeDir: string;
  codexHomeDir: string;
  isDirectory(path: string): Promise<boolean>;
  isFile(path: string): Promise<boolean>;
  hasClaudeLogin(): boolean;
  isCredentialSharedWithCindy(cli: Exclude<LocalCliId, 'pi-cli'>): boolean;
}

export async function scanLocalCliAuth(deps: LocalCliScanDeps): Promise<LocalCliDetection[]> {
  const results: LocalCliDetection[] = [];
  for (const entry of LOCAL_CLI_DETECT_MAP) {
    const base = entry.homeBase === 'codex-home' ? deps.codexHomeDir : deps.homeDir;
    const configDir = join(base, ...entry.configDirSegments);
    const dirExists = await deps.isDirectory(configDir);
    let installed = dirExists;
    let loggedIn = false;
    if (entry.credentialProbe === 'claude-oauth') {
      loggedIn = deps.hasClaudeLogin();
      installed = dirExists || loggedIn;
    } else if (dirExists && entry.credentialFileSegments) {
      loggedIn = await deps.isFile(join(base, ...entry.credentialFileSegments));
    }
    const sharedWithCindy = loggedIn ? deps.isCredentialSharedWithCindy(entry.cli) : false;
    results.push({
      cli: entry.cli,
      providerId: entry.providerId,
      installed,
      loggedIn,
      sharedWithCindy,
    });
  }
  return results;
}

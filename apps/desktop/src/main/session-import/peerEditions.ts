import path from 'node:path';

import { BRAND_IDENTITY, type CindyRegion } from '@cindy/maker-shared/brand-identity';

const RELEASE_EDITIONS: readonly CindyRegion[] = ['global', 'cn'];
const HOST_PROFILE_NAMES: readonly string[] = ['global', 'cn', 'dev'];

export function peerEditionUserDataDirs(userDataDir: string | null | undefined): string[] {
  if (!userDataDir) return [];
  const own = path.resolve(userDataDir);
  const parent = path.dirname(own);
  const siblingNames = HOST_PROFILE_NAMES.includes(path.basename(own))
    ? RELEASE_EDITIONS
    : RELEASE_EDITIONS.map((edition) => BRAND_IDENTITY.userDataDirNameByRegion[edition]);
  return siblingNames.map((name) => path.join(parent, name)).filter((dir) => dir !== own);
}

export function peerEditionPiSessionRoots(peerUserDataDirs: readonly string[]): string[] {
  return peerUserDataDirs.map((dir) => path.join(dir, 'pi-agent-home', 'sessions'));
}

export function peerEditionCodexHomes(peerUserDataDirs: readonly string[]): string[] {
  return peerUserDataDirs.map((dir) => path.join(dir, 'codex-home'));
}

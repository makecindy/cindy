import fs from 'node:fs/promises';
import path from 'node:path';
import { brandAppId, type CindyRegion } from '@cindy/maker-shared/brand-identity';
import { isSafeVersionString } from '../../../../remote-daemon/src/paths.js';
import { compareSemver } from '../../../../remote-daemon/src/upgrade/versionedStore.js';

export async function developmentReleaseCandidates(
  base: string,
  target: { platform: string; arch: string },
  region: CindyRegion,
): Promise<string[]> {
  const roots = [base];
  if (target.platform === 'darwin') {
    const appId = brandAppId(region === 'cn' ? 'cn' : 'global');
    roots.unshift(path.join(base, `darwin-${target.arch}`, `${appId}.remote-daemon`));
  }

  const candidates: string[] = [];
  for (const root of roots) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || !isSafeVersionString(entry.name)) continue;
      if (root === base && /^darwin-(arm64|x64)$/.test(entry.name)) continue;
      candidates.push(path.join(root, entry.name));
    }
  }
  return candidates.sort((a, b) => compareSemver(path.basename(b), path.basename(a)));
}

import path from 'node:path';
import fs from 'node:fs';
import { app } from 'electron';
import { getPlatformKey } from '../manifestService.js';

export interface DevBinaryConfig {
  vendorBinDir: string;
  binaryName: string;
}

export function findDevBinary(config: DevBinaryConfig): string | null {
  const platformKey = getPlatformKey();
  const candidates = [
    path.join(app.getAppPath(), '..', '..', 'apps', config.vendorBinDir, platformKey, config.binaryName),
    path.join(process.cwd(), 'apps', config.vendorBinDir, platformKey, config.binaryName),
  ];
  for (const p of candidates) {
    try {
      fs.accessSync(p);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(p, 0o755); } catch { }
      }
      return p;
    } catch {
    }
  }
  return null;
}

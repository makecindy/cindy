import { engineRoot } from './managed-root.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app } from 'electron';

import launcher from '../../../../../tools/codex-package/codex-path-launcher.sh?raw';
import { createLogger } from '../logger.js';

const log = createLogger('agent-binaries/codex-cli-launcher');
const managedMarker = launcher.split('\n')[1];

export { codexPackagePathPrepends } from './codexPackagePathPrepends.js';

export function ensureCodexCliLauncher(
  binaryPath: string,
  { isPackaged = app.isPackaged, platform = process.platform, userDataPath = '' } = {},
): 'skipped' | 'ready' | 'failed' {
  if (!isPackaged || platform === 'win32') return 'skipped';
  let tempPath: string | undefined;
  try {
    const packageRoot = path.dirname(path.dirname(binaryPath));
    if (path.basename(binaryPath) !== 'codex'
      || path.basename(path.dirname(binaryPath)) !== 'bin'
      || path.dirname(packageRoot) !== path.resolve(userDataPath || engineRoot(), 'codex-package')) return 'skipped';
    const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, 'codex-package.json'), 'utf8'));
    if (manifest.pathDir !== 'codex-path') return 'skipped';
    const pathDir = path.join(packageRoot, 'codex-path');
    if (!fs.lstatSync(pathDir).isDirectory()) return 'failed';
    const destination = path.join(pathDir, 'codex');
    const entry = fs.lstatSync(destination, { throwIfNoEntry: false });
    if (entry) {
      if (!entry.isFile()) return 'failed';
      const existing = fs.readFileSync(destination, 'utf8');
      if (existing === launcher) {
        fs.accessSync(destination, fs.constants.X_OK);
        return 'ready';
      }
      if (existing.split(/\r?\n/)[1] !== managedMarker) return 'failed';
    }
    tempPath = `${destination}.launcher-${randomUUID()}`;
    fs.writeFileSync(tempPath, launcher, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(tempPath, 0o755);
    fs.renameSync(tempPath, destination);
    return 'ready';
  } catch {
    log.warn('Could not prepare bundled Codex shell launcher');
    return 'failed';
  } finally {
    if (tempPath) {
      try { fs.rmSync(tempPath, { force: true }); } catch { }
    }
  }
}

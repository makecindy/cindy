import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { snapshotInstalledGhostPackage } from '../../cindy-brain/exportGhostPackage.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

it.each([true, false])('never opens a substituted installation or child (signed=%s)', async signed => {
  for (const when of ['root', 'child', 'beforeChildPin']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-package-'));
    const root = path.join(dir, 'hello'), sub = path.join(root, 'sub');
    const target = when === 'root' ? root : sub;
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'main.js'), 'original');
    if (signed) fs.writeFileSync(path.join(root, 'cindy-signatures.json'), JSON.stringify({ statement: {
      files: [{ path: 'sub/main.js', bytes: 8, sha256: crypto.createHash('sha256').update('original').digest('hex') }],
    } }));
    const ghost: InstalledGhost = {
      dir: root, enabled: true, approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
      manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: 'sub/main.js' },
    };
    let switched = false, blocked = false, foreignReads = 0;
    const identity = fs.statSync(when === 'beforeChildPin' ? root : target, { bigint: true });
    const openDir = fs.promises.opendir;
    const scan = vi.spyOn(fs.promises, 'opendir').mockImplementation(async name => {
      const stat = fs.statSync(name, { bigint: true });
      if (!switched && !blocked && stat.dev === identity.dev && stat.ino === identity.ino) {
        try { fs.renameSync(target, path.join(dir, 'old')); }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
          blocked = true;
        }
        if (!blocked) {
          switched = true;
          fs.mkdirSync(sub, { recursive: true });
          fs.writeFileSync(path.join(sub, 'main.js'), 'replaced');
        }
      }
      return openDir(name);
    });
    const open = fs.promises.open;
    const file = vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
      if (switched && String(name).endsWith('main.js') && fs.statSync(name, { bigint: true }).ino ===
          fs.statSync(path.join(sub, 'main.js'), { bigint: true }).ino) foreignReads++;
      return open(name, flags, mode);
    });
    try {
      const result = await snapshotInstalledGhostPackage('hello', { listInstalled: () => [ghost] });
      expect(switched || blocked).toBe(true);
      expect(foreignReads).toBe(0);
      expect(result.status).toBe(blocked ? 'prepared' : 'error');
    } finally {
      scan.mockRestore();
      file.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

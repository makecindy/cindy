import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
const h = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xdt-auth-import-purity-'));
  const cwdCodexHome = path.join(process.cwd(), 'codex-home');
  const preexistingEntries = fs.existsSync(cwdCodexHome)
    ? new Set(fs.readdirSync(cwdCodexHome))
    : null;
  return { userDataDir, cwdCodexHome, preexistingEntries };
});

vi.mock('electron', () => ({
  app: {
    getPath: () => h.userDataDir,
    getAppPath: () => h.userDataDir,
    isPackaged: false,
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));

vi.mock('@cindy/maker-core', () => ({}));

import '../auth-adapters.js';

describe('auth-adapters import purity', () => {
  it('importing the module (and its singletons) must not write to the filesystem', async () => {
    const { cwdCodexHome, preexistingEntries } = h;
    try {
      await new Promise((resolve) => setTimeout(resolve, 100));

      expect(fs.readdirSync(h.userDataDir)).toEqual([]);
      if (preexistingEntries === null) {
        expect(fs.existsSync(cwdCodexHome)).toBe(false);
      } else {
        const added = fs.readdirSync(cwdCodexHome).filter((e) => !preexistingEntries.has(e));
        expect(added).toEqual([]);
      }
    } finally {
      fs.rmSync(h.userDataDir, { recursive: true, force: true });
    }
  }, 20_000);
});

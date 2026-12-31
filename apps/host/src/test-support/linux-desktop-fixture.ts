import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSync } from 'esbuild';
import type { FakeWallet } from './linux-desktop-entry.js';

interface Launch { readonly args: string[]; readonly env: NodeJS.ProcessEnv; readonly profile: string; readonly pid: number }

export function createFakeLinuxDesktop(t: TestContext, wallet: Partial<FakeWallet> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-linux-desktop-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const entry = path.join(root, 'entry.cjs');
  const walletFile = path.join(root, 'wallet.json');
  const launches = path.join(root, 'launches');
  const binary = path.join(root, 'Cindy');
  buildSync({ entryPoints: [fileURLToPath(new URL('./linux-desktop-entry.ts', import.meta.url))],
    bundle: true, platform: 'node', format: 'cjs', outfile: entry });
  fs.writeFileSync(launches, '');
  fs.writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${entry}" "${walletFile}" "${launches}" "$@"\n`, { mode: 0o700 });
  let current: FakeWallet = { backend: 'kwallet6', state: 'open', secret: 'test-only-wallet-secret', ...wallet };
  const change = (next: Partial<FakeWallet>) => {
    current = { ...current, ...next };
    fs.writeFileSync(walletFile, JSON.stringify(current));
  };
  change({});
  return {
    binary, change,
    launches: () => fs.readFileSync(launches, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Launch),
  };
}

import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const require = createRequire(import.meta.url);
const cwd = path.dirname(fileURLToPath(import.meta.url));
if (!process.env.CINDY_TEST_RELAY_URL) throw new Error('Run from device-link-relay interop with --remote-view-package');
const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-remote-view-package-'));
try {
  const main = path.join(dir, 'verify.cjs');
  await writeFile(path.join(dir, 'host.html'), '<!doctype html><html><body></body></html>');
  await build({
    bundle: true, platform: 'node', format: 'cjs', external: ['electron'],
    absWorkingDir: cwd, entryPoints: ['mcp-apps-remote-package.fixture.ts'], outfile: main,
  });
  const status = await new Promise((resolve, reject) => {
    const child = spawn(require('electron'), [main], {
      stdio: 'inherit', env: { ...process.env, CINDY_TEST_PACKAGE_DIR: dir },
    });
    child.once('exit', code => resolve(code ?? 1));
    child.once('error', reject);
  });
  process.exitCode = status;
} finally {
  await rm(dir, { recursive: true, force: true });
}

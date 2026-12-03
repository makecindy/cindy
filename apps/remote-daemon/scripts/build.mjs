import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distDir = path.join(root, 'dist');
fs.mkdirSync(distDir, { recursive: true });

await esbuild.build({
  entryPoints: [path.join(root, 'src', 'cli.ts')],
  outfile: path.join(distDir, 'daemon.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  banner: {
    js: `#!/usr/bin/env node\nimport { createRequire as __cindyCreateRequire } from 'node:module'; const require = __cindyCreateRequire(import.meta.url);`,
  },
  external: ['electron'],
  sourcemap: false,
});

// Structural guard: ensure zero Electron references entered the standalone bundle.
const bundleText = fs.readFileSync(path.join(distDir, 'daemon.mjs'), 'utf8');
if (/from\s+["']electron["']|require\(["']electron["']\)/.test(bundleText)) {
  throw new Error('ELECTRON_IMPORT_LEAKED_INTO_REMOTE_DAEMON_BUNDLE');
}

if (process.platform !== 'win32') {
  fs.chmodSync(path.join(distDir, 'daemon.mjs'), 0o755);
}
console.log(`[remote-daemon] bundled ${path.join(distDir, 'daemon.mjs')}`);

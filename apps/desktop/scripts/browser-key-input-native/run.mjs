import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../../..');
const require = createRequire(path.join(repo, 'package.json'));
const parent = path.resolve(repo, '../browser-key-input-20261209');
fs.mkdirSync(parent, { recursive: true });
const root = fs.mkdtempSync(path.join(parent, 'native-'));
const bundle = path.join(root, 'bundle');
fs.mkdirSync(bundle);
const hash = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const result = await require('esbuild').build({ entryPoints: [path.join(here, 'main.ts')],
  bundle: true, metafile: true, external: ['electron'], outfile: path.join(bundle, 'main.cjs'),
  platform: 'node', format: 'cjs', logLevel: 'warning',
  alias: { '@cindy/browser-control-runtime': path.join(here, 'runtime-exports.ts') },
  define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(bundle, 'main.cjs')).href) },
});
const inputs = Object.keys(result.metafile.inputs);
const forbidden = inputs.filter(p => /bootstrap-electron|maker-host\/bootstrap|auth-store|accountCredentials|main\/localDb\//.test(p));
assert.deepEqual(forbidden, [], 'production account/bootstrap/database import');
for (const file of ['launch.cjs', 'editor.html']) fs.copyFileSync(path.join(here, file), path.join(bundle, file));
const electron = require('electron');
fs.writeFileSync(path.join(root, 'isolation.json'), JSON.stringify({
  root, profile: path.join(root, 'profile'), sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
  diffSha256: createHash('sha256').update(execFileSync('git', ['diff', 'HEAD'], { cwd: repo })).digest('hex'),
  sourceHashes: Object.fromEntries(inputs.map(p => [p, hash(path.resolve(repo, p))])),
  harnessHashes: Object.fromEntries(['main.ts', 'run.mjs', 'launch.cjs', 'editor.html'].map(p => [p, hash(path.join(here, p))])),
  bundleSha256: hash(path.join(bundle, 'main.cjs')), electron, electronSha256: hash(electron),
  singleInstanceLockRequested: false, productionBootstrap: false, productionMcp: false, accountProfile: false,
  windows: 'hidden', network: 'blocked except anonymous local file', ports: [], forbidden,
}, null, 2));
console.log(root);
const env = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY']
  .filter(k => process.env[k]).map(k => [k, process.env[k]]));
const log = fs.openSync(path.join(root, 'electron.log'), 'w');
const proc = spawn(electron, [path.join(bundle, 'launch.cjs'), root], { env, stdio: ['ignore', log, log] });
const timer = setTimeout(() => proc.kill('SIGTERM'), 45000);
const code = await new Promise(resolve => proc.once('exit', resolve));
clearTimeout(timer); fs.closeSync(log);
console.log(fs.readFileSync(path.join(root, fs.existsSync(path.join(root, 'results.json')) ? 'results.json' : 'electron.log'), 'utf8'));
assert.equal(code, 0, 'isolated native process failed');

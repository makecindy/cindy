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
const { build } = require('esbuild');
const parent = path.resolve(repo, '../plugin-retirement-native-20261209');
fs.mkdirSync(parent, { recursive: true });
const root = fs.mkdtempSync(path.join(parent, 'run-'));
const bundle = path.join(root, 'bundle'); fs.mkdirSync(bundle); fs.symlinkSync(path.join(repo, 'node_modules'), path.join(bundle, 'node_modules'), 'dir');
const hash = p => createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const raw = { name: 'raw', setup(b) {
  b.onResolve({ filter: /\?raw$/ }, args => ({ path: path.resolve(args.resolveDir, args.path.slice(0, -4)), namespace: 'raw' }));
  b.onLoad({ filter: /.*/, namespace: 'raw' }, args => ({ contents: fs.readFileSync(args.path, 'utf8'), loader: 'text' }));
} };
const legacyAssembly = process.argv.includes('--legacy-assembly');
const ownerAssembly = legacyAssembly || process.argv.includes('--owner-assembly');
const mainSource = legacyAssembly ? 'legacyAssembly.ts' : ownerAssembly ? 'ownerAssembly.ts' : 'main.ts';
const outputs = [];
for (const [source, output, platform] of [[mainSource, 'main.cjs', 'node'], ['preload.ts', 'preload.cjs', 'node'], ['renderer.tsx', 'renderer.js', 'browser'], ...(ownerAssembly ? [['../../src/preload/ghostPreload.ts', 'ghostPreload.js', 'node']] : [])]) {
  const result = await build({ entryPoints: [path.join(here, source)], bundle: true, metafile: true, plugins: [raw],
    external: ['electron'], outfile: path.join(bundle, output), platform, format: platform === 'node' ? 'cjs' : 'iife',
    alias: { '@': path.join(repo, 'apps/desktop/src/renderer') }, jsx: 'automatic',
    define: { 'import.meta.url': JSON.stringify(pathToFileURL(path.join(bundle, output)).href), 'process.env.NODE_ENV': '"test"', 'import.meta.env.DEV': 'false', 'import.meta.env.PROD': 'true', 'import.meta.env': '{}' }, logLevel: 'warning',
  });
  const inputs = Object.entries(result.metafile.outputs).flatMap(([, out]) => Object.entries(out.inputs).filter(([, v]) => v.bytesInOutput > 0).map(([file]) => file));
  outputs.push({ source, output, sha256: hash(path.join(bundle, output)), inputs,
    sourceHashes: Object.fromEntries(inputs.filter(f => fs.existsSync(path.resolve(repo, f))).map(f => [f, hash(path.resolve(repo, f))])) });
}
const unexpectedDatabaseInputs = outputs.flatMap(o => o.inputs).filter(p => /main\/localDb\//.test(p) && !/main\/localDb\/(?:schema|schemaMigrationBootIdentity|client\/current)\.ts$/.test(p));
assert.deepEqual(unexpectedDatabaseInputs, [], 'database initialization input included; refusing launch');
const forbidden = outputs.flatMap(o => o.inputs).filter(p => /bootstrap-electron|maker-host\/bootstrap|auth-store|accountCredentials/.test(p) || (!ownerAssembly && /main\/localDb\//.test(p)));
fs.writeFileSync(path.join(root, 'build-audit.json'), JSON.stringify({ outputs, forbidden }, null, 2));
assert.deepEqual(forbidden, [], 'production startup/account/database module included; refusing launch');
fs.copyFileSync(path.join(here, 'launch.cjs'), path.join(bundle, 'launch.cjs'));
fs.writeFileSync(path.join(bundle, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\'; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'"><style>body{font:18px system-ui;color:#222;background:#fafafa;padding:25px}[role=alertdialog]{position:fixed;inset:100px 80px auto;padding:24px;background:white;border:2px solid #555;border-radius:12px}button{padding:10px;margin:10px}input{width:350px}</style></head><body><div id="root"></div><script src="renderer.js"></script></body></html>');
const electron = require('electron');
const isolation = { sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim(),
  diffSha256: createHash('sha256').update(execFileSync('git', ['diff', 'HEAD'], { cwd: repo })).digest('hex'),
  ownerAssembly, legacyAssembly, sources: Object.fromEntries(['run.mjs', mainSource, 'preload.ts', 'renderer.tsx', 'launch.cjs'].map(f => [f, hash(path.join(here, f))])),
  electron, electronSha256: hash(electron), node: process.execPath, root, profile: path.join(root, 'profile'),
  singleInstanceLockRequested: false, productionBootstrap: false, productionMcp: false, accountProfile: false,
  network: ownerAssembly ? 'anonymous same-scheme resources only; production scheme policy unchanged' : 'blocked', ports: [], headlessWindows: true, outputs };
fs.writeFileSync(path.join(root, 'isolation.json'), JSON.stringify(isolation, null, 2));
console.log(root);
const env = Object.fromEntries(['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'XAUTHORITY']
  .filter(k => process.env[k]).map(k => [k, process.env[k]]));
async function launch(label) {
  const log = fs.openSync(path.join(root, label + '.log'), 'w');
  const proc = spawn(electron, [path.join(bundle, 'launch.cjs'), root], { env, stdio: ['ignore', log, log] });
  const timer = setTimeout(() => proc.kill('SIGTERM'), 30000);
  const code = await new Promise(resolve => proc.once('exit', resolve)); clearTimeout(timer); fs.closeSync(log);
  if (code !== 0) throw Error(fs.existsSync(path.join(root, 'failure.txt')) ? fs.readFileSync(path.join(root, 'failure.txt'), 'utf8') : fs.readFileSync(path.join(root, label + '.log'), 'utf8'));
}
await launch('electron');
await launch('restart');
console.log(fs.readFileSync(path.join(root, 'results.json'), 'utf8'));
console.log(fs.readFileSync(path.join(root, 'restart-results.json'), 'utf8'));

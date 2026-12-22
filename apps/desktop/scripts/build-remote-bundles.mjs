import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { bundleInputDigest, bundleInputsMatch, recordBundleInputs } from './remote-bundle-inputs.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(here, '..');
const MONOREPO_ROOT = resolve(DESKTOP_ROOT, '..', '..');

const TARGETS = [
  {
    pkgName: '@cindy/agent-net',
    dependencyDirs: ['agent-net-protocol', 'agent-net-relay', 'agent-net-core', 'device-link-protocol'].map((name) => resolve(MONOREPO_ROOT, 'packages', name)),
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'agent-net'),
    bundleFile: 'dist/node-worker.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'agent-net'),
    destFile: 'node-worker.mjs',
  },
  {
    pkgName: '@cindy/agent-net-relay',
    dependencyDirs: [resolve(MONOREPO_ROOT, 'packages', 'agent-net-protocol')],
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'agent-net-relay'),
    bundleFile: 'dist/relay.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'agent-net'),
    destFile: 'relay.mjs',
  },
  {
    pkgName: '@cindy/agent-net-core',
    dependencyDirs: [resolve(MONOREPO_ROOT, 'packages', 'agent-net-core', 'wasm')],
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'agent-net-core'),
    bundleFile: 'dist/core.wasm',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'agent-net'),
    destFile: 'core.wasm',
  },
  {
    pkgName: '@cindy/maker-cc-manager',
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'maker-cc-manager'),
    bundleFile: 'dist/cc-mgr.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'cc-manager'),
    destFile: 'cc-mgr.mjs',
  },
  {
    pkgName: '@cindy/anthropic-compat-proxy',
    dependencyDirs: [resolve(MONOREPO_ROOT, 'packages', 'model-compat')],
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'anthropic-compat-proxy'),
    bundleFile: 'dist/proxy.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'anthropic-compat-proxy'),
    destFile: 'proxy.mjs',
  },
  {
    pkgName: '@cindy/remote-file-service',
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'remote-file-service'),
    bundleFile: 'dist/file-service.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'remote-file-service'),
    destFile: 'file-service.mjs',
  },
  {
    pkgName: '@cindy/device-link-relay',
    dependencyDirs: [
      resolve(MONOREPO_ROOT, 'packages', 'device-link'),
      resolve(MONOREPO_ROOT, 'packages', 'device-link-protocol'),
    ],
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'device-link-relay'),
    bundleFile: 'dist/relay.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'device-link-relay'),
    destFile: 'relay.mjs',
  },
  {
    pkgName: '@cindy/maker-pi-manager',
    pkgDir: resolve(MONOREPO_ROOT, 'packages', 'maker-pi-manager'),
    bundleFile: 'dist/pi-manager.mjs',
    destDir: resolve(DESKTOP_ROOT, 'resources', 'pi-manager'),
    destFile: 'pi-manager.mjs',
  },
];

function bundleIfStale(target) {
  const bundleAbs = join(target.pkgDir, target.bundleFile);
  const inputDigest = bundleInputDigest(target.pkgDir, target.dependencyDirs);
  if (bundleInputsMatch(bundleAbs, inputDigest)) return false;
  console.log(`[remote-bundles] ${target.pkgName}: bundling (inputs or output changed)...`);
  const r = spawnSync(process.execPath, ['build.mjs'], {
    cwd: target.pkgDir,
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    console.error(
      `[remote-bundles] ${target.pkgName}: bundle failed (exit ${r.status}` +
        (r.error ? `, error: ${r.error.message}` : '') +
        `)`,
    );
    process.exit(r.status ?? 1);
  }
  recordBundleInputs(bundleAbs, inputDigest);
  return true;
}

function stageToResources(target) {
  const bundleAbs = join(target.pkgDir, target.bundleFile);
  if (!existsSync(bundleAbs)) {
    console.error(`[remote-bundles] ${target.pkgName}: bundle missing at ${bundleAbs}`);
    process.exit(1);
  }
  const destAbs = join(target.destDir, target.destFile);
  if (existsSync(destAbs) && readFileSync(destAbs).equals(readFileSync(bundleAbs))) return false;
  mkdirSync(target.destDir, { recursive: true });
  copyFileSync(bundleAbs, destAbs);
  console.log(`[remote-bundles] ${target.pkgName}: staged → ${destAbs}`);
  return true;
}

let anyChange = false;
for (const target of TARGETS) {
  const bundled = bundleIfStale(target);
  const staged = stageToResources(target);
  if (bundled || staged) anyChange = true;
}
if (!anyChange) {
  console.log('[remote-bundles] all bundles up-to-date');
}

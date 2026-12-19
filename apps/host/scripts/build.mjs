import { acquireLocalWorkBudget, isWorkBudgetCI } from '../../../scripts/shared/local-work-budget.mjs';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire, isBuiltin } from 'node:module';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { build } from 'esbuild';
import { WEB_SHIM_DEFINE } from '../src/web-client-build.mjs';
import { chromium } from 'playwright-core';
import { require as tsxRequire } from 'tsx/cjs/api';
import { tsImport } from 'tsx/esm/api';
import { clientMigrationContract } from '../src/client-migration-contract.mjs';
import { selectReleaseHarnesses } from '../src/release-harnesses.mjs';
import { assertWebRegion, selectReleaseRegion, validateDevelopmentEndpoints } from '../src/release-region.mjs';
import { redundantCopies } from '../src/release-dependency-copies.mjs';
import { stageHostBuiltinGhostSeeds } from '../src/runtime-layout.mjs';
import { runtimeDependencyPlugin } from './runtime-dependency-plugin.mjs';

const { releaseIdentity, stageSqliteVec, writeChecksums } = await tsImport('./host-package-release.ts', import.meta.url);
const { HOST_PACKAGE_ENDPOINTS, HOST_PACKAGE_MAIN, HOST_PACKAGE_SHIM, isElectronPackage } = await tsImport('./host-package-inputs.ts', import.meta.url);

const { asciiHostEntry, hostAsciiOptions } = tsxRequire('./host-package-ascii.ts', import.meta.url);
const { buildReviewPdfEntries } = await tsImport('./host-package-pdf.ts', import.meta.url);
const { stageWindowsAtomicRenameHelper } = await tsImport('./host-package-ci.ts', import.meta.url);
const { stageHostTreeObserver } = await tsImport('./host-package-tree-observer.ts', import.meta.url);
const { pruneHostPackagedRuntime, shouldSkipHostRuntimeDependency } = await tsImport('./host-package-prune.ts', import.meta.url);

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const host = path.join(repo, 'apps/host');
const desktop = path.join(repo, 'apps/desktop');
const { values } = parseArgs({ options: {
  output: { type: 'string' }, region: { type: 'string' }, 'dev-endpoints': { type: 'boolean', default: false }, 'web-dir': { type: 'string' }, harnesses: { type: 'string' },
} });
if (!values.output) throw new Error('Usage: pnpm --filter @cindy/host build --output <new-directory> --region <cn|global> [--dev-endpoints] [--web-dir <renderer-build>] [--harnesses <name,...>]');
const region = selectReleaseRegion(values.region);
const devEndpoints = values['dev-endpoints'];
if (devEndpoints && region !== 'cn') throw new Error('Development services require the cn Host edition');
const harnessSelection = selectReleaseHarnesses({ option: values.harnesses });
for (const warning of harnessSelection.warnings) console.warn(`Warning: ${warning}`);
const output = path.resolve(values.output);
if (syncFs.existsSync(output)) throw new Error(`Output already exists; choose a new directory: ${output}`);
await fs.mkdir(path.dirname(output), { recursive: true });
const staging = await fs.mkdtemp(path.join(path.dirname(output), '.cindy-host-build-'));
const hostRequire = createRequire(path.join(host, 'package.json'));
const desktopRequire = createRequire(path.join(desktop, 'package.json'));
const imRequire = createRequire(path.join(repo, 'packages/lizi-im/package.json'));
const platformKey = `${process.platform}-${process.arch}`;
const readJson = async file => JSON.parse(await fs.readFile(file, 'utf8'));
const packageName = specifier => specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
const packages = new Map();
const copying = new Map();
const dependencyRecords = new Map();
const separateWorkspaces = new Set(['@cindy/browser-control-runtime']);

function packageRoot(name, require, specifier = name) {
  for (const parent of require.resolve.paths(name) ?? []) {
    const candidate = path.join(parent, name, 'package.json');
    if (syncFs.existsSync(candidate)) return path.dirname(syncFs.realpathSync(candidate));
  }
  let resolved;
  try { resolved = require.resolve(`${name}/package.json`); }
  catch { resolved = require.resolve(specifier); }
  let dir = path.dirname(syncFs.realpathSync(resolved));
  for (;;) {
    const manifest = path.join(dir, 'package.json');
    if (syncFs.existsSync(manifest) && JSON.parse(syncFs.readFileSync(manifest, 'utf8')).name === name) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) throw new Error(`Cannot locate runtime package ${name}`);
    dir = parent;
  }
}

async function copyPackage(source, parent, ancestors = new Map()) {
  const manifest = await readJson(path.join(source, 'package.json'));
  if (ancestors.get(manifest.name) === source) return;
  const destination = path.join(parent, 'node_modules', manifest.name);
  if (copying.has(destination)) {
    if (copying.get(destination) !== source) throw new Error(`Conflicting runtime dependency at ${destination}`);
    return;
  }
  copying.set(destination, source);
  if (separateWorkspaces.has(manifest.name)) {
    const entries = {};
    const exports = {};
    for (const [key, value] of Object.entries(manifest.exports)) {
      if (typeof value !== 'string') throw new Error(`Unsupported Host workspace export: ${manifest.name} ${key}`);
      const entry = key === '.' ? 'index' : key.slice(2);
      entries[entry] = path.resolve(source, value);
      exports[key] = `./dist/${entry}.js`;
    }
    await fs.mkdir(destination, { recursive: true });
    await build({ entryPoints: entries, outdir: path.join(destination, 'dist'), bundle: true,
      splitting: true, format: 'esm', platform: 'node', target: 'node22',
      plugins: createNodePlugins(new Map()),
      banner: { js: 'import { createRequire as hostCreateRequire } from "node:module"; const require = hostCreateRequire(import.meta.url);' },
    });
    await fs.writeFile(path.join(destination, 'package.json'), JSON.stringify({ ...manifest,
      exports, main: './dist/index.js', scripts: undefined, devDependencies: undefined,
    }, null, 2) + '\n');
    for (const name of ['LICENSE', 'NOTICE']) {
      if (syncFs.existsSync(path.join(source, name))) await fs.copyFile(path.join(source, name), path.join(destination, name));
    }
  } else {
    await fs.cp(source, destination, { recursive: true, dereference: true,
      filter: file => file !== path.join(source, 'node_modules'),
    });
  }
  dependencyRecords.set(path.relative(staging, destination), { name: manifest.name, version: manifest.version });
  const nextAncestors = new Map(ancestors).set(manifest.name, source);
  const require = createRequire(path.join(source, 'package.json'));
  const required = new Set(Object.keys(manifest.dependencies ?? {}));
  const optional = new Set(Object.keys(manifest.optionalDependencies ?? {}));
  const peers = new Set(Object.keys(manifest.peerDependencies ?? {}));
  for (const name of new Set([...required, ...optional, ...peers])) {
    if (shouldSkipHostRuntimeDependency(name, { isOptional: optional.has(name) && !required.has(name) })) continue;
    let dependency;
    try { dependency = packageRoot(name, require); }
    catch (error) {
      if (optional.has(name) || (peers.has(name) && manifest.peerDependenciesMeta?.[name]?.optional)) continue;
      throw new Error(`Missing locked dependency ${manifest.name} -> ${name}`, { cause: error });
    }
    const target = await readJson(path.join(dependency, 'package.json'));
    const matches = (list, value) => !Array.isArray(list) || (
      !list.includes(`!${value}`) && (!list.some(item => !item.startsWith('!')) || list.includes(value))
    );
    if (!matches(target.os, process.platform) || !matches(target.cpu, process.arch)) {
      if (optional.has(name)) continue;
      throw new Error(`Required runtime dependency does not support ${platformKey}: ${name}`);
    }
    await copyPackage(dependency, destination, nextAncestors);
  }
}

function createNodePlugins(dependencies) { return [
  runtimeDependencyPlugin(args => {
    if (args.path.endsWith('?raw') || args.pluginData?.hostRawAsset) return;
    if (isBuiltin(args.path)) return { path: args.path, external: true };
    if (isElectronPackage(args.path)) {
      throw new Error(`Node runtime imports Electron: ${path.relative(repo, args.importer)}`);
    }
    const name = packageName(args.path);
    if ((args.path.startsWith('@cindy/') && !separateWorkspaces.has(name)) || args.path.startsWith('#')) return;
    if (name === 'esbuild') return { path: args.path, external: true };
    const source = packageRoot(name, createRequire(args.importer || path.join(host, 'package.json')), args.path);
    if (!separateWorkspaces.has(name) && source.startsWith(path.join(repo, 'packages') + path.sep)
        && !source.split(path.sep).includes('node_modules')) return;
    if (dependencies.has(name) && dependencies.get(name) !== source) throw new Error(`Multiple entry versions of ${name}`);
    dependencies.set(name, source);
    return { path: args.path, external: true };
  }),
  { name: 'raw-assets', setup(builder) {
    builder.onResolve({ filter: /\?raw$/ }, async args => {
      const bare = args.path.slice(0, -4);
      const resolved = bare.startsWith('.') || path.isAbsolute(bare)
        ? { path: path.resolve(args.resolveDir, bare) }
        : await builder.resolve(bare, { resolveDir: args.resolveDir, kind: args.kind,
          pluginData: { hostRawAsset: true } });
      return { ...resolved, namespace: 'raw' };
    });
    builder.onLoad({ filter: /.*/, namespace: 'raw' }, async args => ({ contents: await fs.readFile(args.path, 'utf8'), loader: 'text' }));
  } },
]; }
const nodePlugins = createNodePlugins(packages);

let budget;
try {
  budget = await acquireLocalWorkBudget({
    label: 'host-build', requested: 4,
    onWait: () => console.error('[host-build] 正在等待本机其他测试或编译释放并发额度…'),
  });
  if (!process.env.GOMAXPROCS && !isWorkBudgetCI()) {
    process.env.GOMAXPROCS = String(budget.workers);
  }
  const web = values['web-dir'] ? path.resolve(values['web-dir']) : path.join(desktop, '.vite/renderer/main_window');
  await fs.access(path.join(web, 'index.html'));
  assertWebRegion(web, devEndpoints ? 'dev' : region);
  const metadata = {
    ...releaseIdentity(process.env, (await readJson(path.join(desktop, 'package.json'))).version), region,
    ...(devEndpoints && { environment: 'dev' }),
    platform: process.platform, arch: process.arch, modules: process.versions.modules,
    nodeVersion: process.versions.node,
  };
  const resources = path.join(staging, 'resources');
  const bin = path.join(staging, 'bin');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(resources);
  await fs.mkdir(path.join(resources, 'ssh-managers'));
  for (const [name, file] of [['maker-cc-manager', 'cc-mgr.mjs'], ['maker-pi-manager', 'pi-manager.mjs']]) {
    const cwd = path.join(repo, 'packages', name);
    execFileSync(process.execPath, ['build.mjs'], { cwd, stdio: 'inherit' });
    await fs.copyFile(path.join(cwd, 'dist', file), path.join(resources, 'ssh-managers', file));
  }
  if (process.platform === 'darwin') await fs.copyFile(path.join(host, 'app.cindy.host.plist'), path.join(resources, 'app.cindy.host.plist'));
  const bootHelper = path.join(bin, 'cindy-boot');
  if (process.platform === 'darwin') {
    execFileSync('/usr/bin/xcrun', ['swiftc', '-O', ...(region === 'cn' ? ['-D', 'CINDY_CN'] : []),
      path.join(host, 'native/CindyBoot.swift'), '-o', bootHelper], { stdio: 'inherit' });
  } else if (process.platform === 'linux') {
    const script = await fs.readFile(path.join(host, 'native/cindy-boot.py'), 'utf8');
    await fs.writeFile(bootHelper, script.replace('@REGION@', region), { mode: 0o755 });
  }
  await fs.cp(web, path.join(resources, 'web'), { recursive: true, dereference: true });
  await fs.cp(path.join(desktop, 'drizzle'), path.join(resources, 'drizzle'), {
    recursive: true, filter: file => !/[/\\]meta[/\\]\d+_snapshot\.json$/.test(file),
  });
  await fs.cp(path.join(desktop, 'resources', 'system-skills'), path.join(resources, 'system-skills'), { recursive: true, dereference: true });
  await stageHostBuiltinGhostSeeds(desktop, resources);
  await fs.mkdir(path.join(resources, 'config'));
  for (const input of HOST_PACKAGE_ENDPOINTS) {
    const file = path.posix.basename(input);
    const useDevEndpoint = devEndpoints && file === 'endpoint.json';
    const manifest = path.join(repo, useDevEndpoint ? 'config/endpoint.dev.json' : input);
    if (useDevEndpoint) {
      const dev = await readJson(manifest);
      const production = await Promise.all(HOST_PACKAGE_ENDPOINTS.map(name => readJson(path.join(repo, name))));
      validateDevelopmentEndpoints(dev, production);
    }
    await fs.copyFile(manifest, path.join(resources, 'config', file));
  }
  const vec = process.platform === 'win32' ? 'vec0.dll' : process.platform === 'darwin' ? 'vec0.dylib' : 'vec0.so';
  await fs.mkdir(path.join(resources, 'native'));
  await stageSqliteVec(path.join(desktop, 'native', 'sqlite-vec', platformKey, vec),
    path.join(resources, 'native', vec), process.env.CINDY_HOST_SQLITE_VEC_PATH);
  await stageHostTreeObserver({ destination: path.join(resources, 'native', 'cindy-tree-observer'),
    platform: process.platform, arch: process.arch });

  metadata.harnesses = harnessSelection.harnesses;
  for (const name of harnessSelection.harnesses) {
    await fs.cp(path.join(repo, 'apps', name, platformKey), path.join(resources, 'harnesses', name, platformKey), {
      recursive: true, dereference: true,
    });
  }
  if (process.platform === 'win32') {
    execFileSync(process.execPath, [
      path.join(desktop, 'native/windows-process-job/build.mjs'), process.arch,
      path.join(resources, 'windows-process-job', 'cindy-windows-process-job.node'),
    ], { stdio: 'inherit', windowsHide: true });
    const { buildWindowsDirectoryPin } = createRequire(import.meta.url)(path.join(desktop, 'native/windows-directory-pin/build.cjs'));
    buildWindowsDirectoryPin(path.join(resources, 'tools/windows-directory-pin/directory_pin.node'));
    const helperRoot = path.join(resources, 'tools', 'windows-atomic-rename');
    const cacheDir = process.env.CINDY_HOST_ATOMIC_RENAME_CACHE_DIR
      ? path.resolve(process.env.CINDY_HOST_ATOMIC_RENAME_CACHE_DIR)
      : path.join(host, 'node_modules', '.cache', 'windows-atomic-rename');
    await stageWindowsAtomicRenameHelper({
      source: path.join(desktop, 'native', 'windows-atomic-rename', 'main.rs'),
      destination: path.join(helperRoot, 'cindy-windows-atomic-rename.exe'),
      cacheDir,
      arch: process.arch,
    });
  }
  if (process.platform === 'linux' || process.platform === 'darwin') {
    execFileSync(process.execPath, [
      path.join(desktop, 'native/posix-scope-launcher/build.mjs'), process.platform, process.arch,
      path.join(resources, 'posix-scope-launcher', platformKey, 'cindy-posix-scope-launcher'),
    ], { stdio: 'inherit' });
  }
  const preserveBundles = process.platform === 'darwin' && process.env.CINDY_HOST_MAC_BUNDLE_LINKS === '1';
  const runtimeCopy = { recursive: true, dereference: !preserveBundles, verbatimSymlinks: preserveBundles };
  const browserExecutable = chromium.executablePath();
  const browserRoot = process.platform === 'darwin'
    ? path.resolve(browserExecutable, '../../../..') : path.dirname(browserExecutable);
  await fs.access(browserExecutable, syncFs.constants.X_OK);
  await fs.cp(browserRoot, path.join(resources, 'chromium'), runtimeCopy);
  metadata.chromiumExecutable = path.join('resources', 'chromium', path.relative(browserRoot, browserExecutable));
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const executable = desktopRequire('electron');
    const electronRoot = process.platform === 'darwin' ? path.resolve(executable, '../../../..') : path.dirname(executable);
    await fs.cp(electronRoot, path.join(resources, 'credential-runtime'), runtimeCopy);
    metadata.electronBinary = path.join('resources', 'credential-runtime', path.relative(electronRoot, executable));
    await fs.copyFile(path.join(host, 'src/credentials/electron-codec.cjs'), path.join(bin, 'electron-codec.cjs'));
    await fs.copyFile(path.join(host, 'src/chromium-proxy-worker.cjs'), path.join(bin, 'chromium-proxy-worker.cjs'));
    await build({ absWorkingDir: repo, entryPoints: ['apps/host/scripts/profile-singleton.cts'],
      outfile: path.join(bin, 'profile-singleton.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] });
    await build({ absWorkingDir: repo, entryPoints: ['apps/desktop/src/main/host-platform/power-worker.desktop.ts'],
      outfile: path.join(bin, 'power-worker.cjs'), bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'] });
  }
  const common = { absWorkingDir: repo, bundle: true, platform: 'node', target: 'node22',
    plugins: nodePlugins, logLevel: 'warning', define: {
      __CINDY_HOST_RELEASE__: JSON.stringify(metadata),
      'import.meta.env.VITE_CINDY_AUTH_REGION': JSON.stringify(region),
    } };
  const entry = await build({ ...common, ...hostAsciiOptions, write: false, entryPoints: [HOST_PACKAGE_MAIN], outfile: path.join(bin, 'host.mjs'), format: 'esm',
    banner: { js: 'import { createRequire as hostCreateRequire } from "node:module"; const require = hostCreateRequire(import.meta.url);' },
  });
  const [bundle] = entry.outputFiles;
  const { code, notices } = asciiHostEntry(bundle.text);
  await fs.writeFile(bundle.path, code);
  if (notices) await fs.writeFile(bundle.path + '.licenses.txt', notices);
  const hostLocalesOut = path.join(bin, 'i18n-locales');
  await fs.mkdir(hostLocalesOut, { recursive: true });
  const desktopLocalesRoot = path.join(desktop, 'src', 'renderer', 'i18n', 'locales');
  for (const entry of await fs.readdir(desktopLocalesRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name === 'en') continue;
    const commonPath = path.join(desktopLocalesRoot, entry.name, 'common.json');
    if (syncFs.existsSync(commonPath)) {
      await fs.copyFile(commonPath, path.join(hostLocalesOut, `${entry.name}.json`));
    }
  }
  await buildReviewPdfEntries(bin, common);
  for (const [entry, name] of [
    ['apps/host/src/plugins/node-worker.ts', 'node-worker.cjs'],
    ['apps/desktop/src/main/session-import/importDirectoryProcess.ts', 'session-import-probe.cjs'],
    ['apps/desktop/src/main/cindy-brain/libraryDbWorker.ts', 'library-worker.mjs'],
    ['apps/desktop/src/main/cindy-brain/ghostSnapshotWorkerProcess.ts', 'snapshot-worker.cjs'],
    ['apps/desktop/src/main/im/wechat/silkWorker.ts', 'silk-worker.mjs'],
    ['apps/host/src/agent/pi-subagent-runner-process.cts', 'pi-subagent-runner.cjs'],
  ]) await build({ ...common, entryPoints: [entry], outfile: path.join(bin, name), format: name.endsWith('.mjs') ? 'esm' : 'cjs' });
  execFileSync(process.execPath, [path.join(repo, 'packages/agent-net-core/build.mjs')], { cwd: path.join(repo, 'packages/agent-net-core'), stdio: 'inherit' });
  await build({ absWorkingDir: path.join(repo, 'packages/agent-net'), entryPoints: ['src/worker.ts'], outfile: path.join(bin, 'agent-net-worker.mjs'),
    bundle: true, platform: 'node', target: 'node22', format: 'esm', external: ['bufferutil', 'utf-8-validate'], legalComments: 'none', logLevel: 'warning',
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
  await fs.mkdir(path.join(resources, 'agent-net'), { recursive: true });
  await fs.copyFile(path.join(repo, 'packages/agent-net-core/dist/core.wasm'), path.join(resources, 'agent-net', 'core.wasm'));
  await build({ absWorkingDir: repo, entryPoints: [HOST_PACKAGE_SHIM], outfile: path.join(resources, 'web/shim.js'),
    bundle: true, platform: 'browser', format: 'iife', target: 'es2022', nodePaths: [path.join(host, 'node_modules')], define: WEB_SHIM_DEFINE });
  await build({ absWorkingDir: repo, entryPoints: ['apps/desktop/src/shared/ghostPageBridge.ts'],
    outfile: path.join(resources, 'plugin-bridge.js'), bundle: true, platform: 'browser',
    format: 'iife', globalName: 'CindyPluginBridge', target: 'es2022' });
  packages.set('discord.js', packageRoot('discord.js', imRequire));
  packages.set('node-machine-id', packageRoot('node-machine-id', hostRequire));
  packages.set('node-pty', packageRoot('node-pty', desktopRequire));
  packages.set('sharp', packageRoot('sharp', desktopRequire));
  packages.set('playwright-core', packageRoot('playwright-core', hostRequire));
  packages.set('semver', packageRoot('semver', desktopRequire));
  packages.set('picomatch', packageRoot('picomatch', desktopRequire));
  if (process.platform === 'win32') {
    packages.set('koffi', packageRoot('koffi', desktopRequire));
  }
  for (const [name, source] of packages) {
    const ancestors = new Map(packages);
    ancestors.delete(name);
    await copyPackage(source, staging, ancestors);
  }
  for (const destination of redundantCopies(copying, staging)) await fs.rm(destination, { recursive: true, force: true });
  for (const relative of dependencyRecords.keys()) {
    if (!syncFs.existsSync(path.join(staging, relative))) dependencyRecords.delete(relative);
  }
  pruneHostPackagedRuntime(staging, { platform: process.platform, arch: process.arch });
  await fs.copyFile(process.execPath, path.join(bin, process.platform === 'win32' ? 'node.exe' : 'node'));
  await fs.copyFile(path.join(repo, 'LICENSE'), path.join(staging, 'LICENSE'));
  await fs.writeFile(path.join(staging, 'package.json'), JSON.stringify({ name: '@cindy/host-release', version: metadata.version, private: true, type: 'commonjs' }, null, 2) + '\n');
  const launcher = process.platform === 'win32'
    ? '@echo off\r\n"%~dp0bin\\node.exe" "%~dp0bin\\host.mjs" %*\r\n'
    : '#!/bin/sh\nset -eu\nHOST_ROOT=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$HOST_ROOT/bin/node" "$HOST_ROOT/bin/host.mjs" "$@"\n';
  await fs.writeFile(path.join(staging, process.platform === 'win32' ? 'cindy-host.cmd' : 'cindy-host'), launcher, { mode: 0o755 });
  if (process.platform === 'linux' || process.platform === 'darwin') {
    await fs.copyFile(path.join(host, 'native/unattended-assistant.mjs'), path.join(bin, 'unattended-assistant.mjs'));
    for (const action of ['enable', 'disable']) {
      const entry = `#!/bin/sh
set -eu
unset NODE_OPTIONS NODE_PATH CDPATH
cd -P "$(/usr/bin/dirname "$0")"
exec ./bin/node ./bin/unattended-assistant.mjs ${action}
`;
      await fs.writeFile(path.join(staging, action + '-unattended.command'), entry, { mode: 0o755 });
    }
  }
  await fs.writeFile(path.join(staging, 'runtime-dependencies.json'), JSON.stringify(Object.fromEntries(dependencyRecords), null, 2) + '\n');
  await fs.writeFile(path.join(staging, 'client-migration.json'), JSON.stringify(clientMigrationContract) + '\n');
  await fs.writeFile(path.join(staging, 'release.json'), JSON.stringify(metadata, null, 2) + '\n');
  await writeChecksums(staging, preserveBundles);
  await fs.rename(staging, output);
  console.log(`Built Cindy Host ${metadata.version} for ${platformKey}: ${output}`);
} catch (error) {
  await fs.rm(staging, { recursive: true, force: true });
  throw error;
} finally {
  await budget?.release();
}

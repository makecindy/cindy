import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopClientBuildEnv } from '../../../scripts/shared/client-endpoint-build-env.mjs';
import { tarExecutable } from '../../../scripts/shared/packaged-env.mts';
import { verifyPackagedReviewPdf } from './host-package-pdf.ts';
import { HOST_PACKAGE_RENDERER_CONFIG } from './host-package-inputs.ts';
import { assertOpenToOtherUsers } from './host-package-release.ts';
import { assertPackagedTreeObserver } from './host-package-tree-observer.ts';

const repo = fileURLToPath(new URL('../../..', import.meta.url));
const host = path.join(repo, 'apps/host');
const regions = ['cn', 'global'] as const;
const platform = process.platform;
const target = `${platform}-${process.arch}`;

type Region = typeof regions[number];
type Release = { region: Region; version: string; arch: string; platform: string; environment?: string };
export type Archive = { region: Region; version: string; file: string; sha256: string; inventorySha256: string };
type PackageIndex = { commit: string; target: string; label: string; archives: Archive[] };

export function resolvePnpmInvocation(
  pnpmExecPath: string,
  args: readonly string[],
  nodeExecPath = process.execPath,
): [string, string[]] {
  if (/\.(?:c|m)?js$/i.test(pnpmExecPath)) {
    return [nodeExecPath, [pnpmExecPath, ...args]];
  }
  return [pnpmExecPath, [...args]];
}

export async function writeHostPackageCiOutputs(options: {
  label: string;
  target: string;
  commit: string;
  archives: readonly Archive[];
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const env = options.env ?? process.env;
  if (env.GITHUB_OUTPUT) {
    await appendFile(env.GITHUB_OUTPUT, `artifact=cindy-host-${options.label}-${options.target}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    await appendFile(env.GITHUB_STEP_SUMMARY, [
      `### Cindy Host ${options.label} for ${options.target}`, '', `Commit \`${options.commit}\`.`, '',
      '| Package | Archive SHA-256 | Inventory SHA-256 |', '| --- | --- | --- |',
      ...options.archives.map(a => `| \`${a.file}\` | ${a.sha256} | ${a.inventorySha256} |`), '',
    ].join('\n'));
  }
}

const readJson = async <T>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8'));
const run = (cmd: string, args: string[], cwd: string, env = process.env) => {
  try {
    execFileSync(cmd, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  } catch (error) {
    const failed = error as { status?: number | null; signal?: string | null; code?: string };
    const detail = failed.code ?? (failed.signal ? `signal ${failed.signal}` : `exit ${failed.status ?? 'unknown'}`);
    throw new Error(`${path.basename(cmd)} failed (${detail})`);
  }
};

async function sha256(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function packageName(label: string, region: Region) {
  assert.match(label, /^(?:unversioned|\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/);
  return `cindy-host-${label}-${target}-${region}`;
}

function probeWindowsJobAddon(jobAddon: string, dir: string) {
  run(process.execPath, ['-e', 'require("node:assert/strict").equal(typeof require(process.argv[1]).ProcessJob, "function")', jobAddon], dir);
}

export const HOST_PACKAGE_TARGETS = ['linux-x64', 'darwin-arm64', 'win32-x64', 'win32-arm64'] as const;
export type HostPackageTarget = typeof HOST_PACKAGE_TARGETS[number];

export function isSupportedHostPackageTarget(value: string): value is HostPackageTarget {
  return (HOST_PACKAGE_TARGETS as readonly string[]).includes(value);
}

export function expectedWindowsPeMachine(arch: string): number {
  if (arch === 'x64') return 0x8664;
  if (arch === 'arm64') return 0xaa64;
  throw new Error(`Unsupported Windows PE architecture: ${arch}`);
}

export function assertWindowsPeBinary(binary: Buffer, arch: string, label: string): void {
  assert.ok(binary.length >= 0x40, `${label} must be a PE binary`);
  assert.equal(binary.subarray(0, 2).toString(), 'MZ', `${label} must be a PE binary`);
  const header = binary.readUInt32LE(0x3c);
  assert.ok(header + 6 <= binary.length, `${label} PE header out of bounds`);
  assert.equal(binary.readUInt32LE(header), 0x4550, `${label} PE signature`);
  assert.equal(binary.readUInt16LE(header + 4), expectedWindowsPeMachine(arch), `${label} must target ${arch}`);
}

export function windowsAtomicRenameTarget(arch: string): string {
  if (arch === 'arm64') return 'aarch64-pc-windows-msvc';
  if (arch === 'x64') return 'x86_64-pc-windows-msvc';
  throw new Error(`Unsupported Windows atomic rename architecture: ${arch}`);
}

function defaultWindowsRustc(): string {
  const candidates = [
    process.env.RUSTC,
    process.env.USERPROFILE ? path.join(process.env.USERPROFILE, '.cargo', 'bin', 'rustc.exe') : undefined,
    path.join(os.homedir(), '.cargo', 'bin', 'rustc.exe'),
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find(candidate => existsSync(candidate)) ?? 'rustc';
}

export type StageWindowsAtomicRenameOptions = {
  source: string;
  destination: string;
  cacheDir: string;
  arch: string;
  resolveRustc?: () => string;
  rustcVersion?: (rustc: string) => string;
  compile?: (rustc: string, args: string[]) => void;
};

export async function stageWindowsAtomicRenameHelper(
  options: StageWindowsAtomicRenameOptions,
): Promise<{ cached: boolean; binaryPath: string; cacheKey: string }> {
  const rustTarget = windowsAtomicRenameTarget(options.arch);
  const rustc = (options.resolveRustc ?? defaultWindowsRustc)();
  const version = (options.rustcVersion ?? ((cmd: string) =>
    execFileSync(cmd, ['-V'], { encoding: 'utf8', windowsHide: true }).trim()))(rustc);
  const sourceBytes = await readFile(options.source);
  const cacheKey = createHash('sha256')
    .update(rustTarget)
    .update('\0')
    .update(version)
    .update('\0')
    .update(sourceBytes)
    .digest('hex');
  const cacheEntryDir = path.join(options.cacheDir, cacheKey);
  const cachedBinary = path.join(cacheEntryDir, 'cindy-windows-atomic-rename.exe');
  await mkdir(path.dirname(options.destination), { recursive: true });
  try {
    assertWindowsPeBinary(await readFile(cachedBinary), options.arch, 'windows-atomic-rename');
    await copyFile(cachedBinary, options.destination);
    return { cached: true, binaryPath: options.destination, cacheKey };
  } catch {
  }
  const buildDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-host-atomic-rename-build-'));
  const built = path.join(buildDir, 'cindy-windows-atomic-rename.exe');
  try {
    const args = [
      options.source, '--edition=2021',
      '-C', 'opt-level=s', '-C', 'panic=abort', '--target', rustTarget,
      '-o', built,
    ];
    if (options.compile) {
      options.compile(rustc, args);
    } else {
      execFileSync(rustc, args, { timeout: 180_000, windowsHide: true, stdio: 'inherit' });
    }
    assertWindowsPeBinary(await readFile(built), options.arch, 'windows-atomic-rename');
    await mkdir(cacheEntryDir, { recursive: true });
    const staged = `${cachedBinary}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await copyFile(built, staged);
      await rename(staged, cachedBinary).catch(async (error: unknown) => {
        const existing = await readFile(cachedBinary).catch(() => null);
        if (!existing) throw error;
        assertWindowsPeBinary(existing, options.arch, 'windows-atomic-rename');
      });
    } finally {
      await rm(staged, { force: true });
    }
    await copyFile(built, options.destination);
    return { cached: false, binaryPath: options.destination, cacheKey };
  } finally {
    await rm(buildDir, { recursive: true, force: true });
  }
}

export function sqliteVecLipoArgs(file: string): string[] {
  return [file, '-verify_arch', 'arm64'];
}

async function checkRelease(dir: string, region: Region, probe = probeWindowsJobAddon) {
  const release = await readJson<Release>(path.join(dir, 'release.json'));
  assert.equal(release.region, region);
  assert.equal(release.platform, process.platform);
  assert.equal(release.arch, process.arch);
  assert.equal(release.environment, undefined);
  assert.ok(release.version);
  const jobAddon = path.join(dir, 'resources', 'windows-process-job', 'cindy-windows-process-job.node');
  if (platform === 'win32') {
    assert.ok((await lstat(jobAddon)).isFile(), 'Windows process job addon must be a regular file');
    probe(jobAddon, dir);
  } else {
    await assert.rejects(lstat(jobAddon), { code: 'ENOENT' });
  }
  assertOpenToOtherUsers(dir);
  await assertPackagedTreeObserver(dir, process.platform, process.arch);
  return release;
}

async function build(output: string, commit: string) {
  const manifestPath = path.join(repo, 'apps/desktop/package.json');
  const tag = process.env.GITHUB_EVENT_NAME === 'workflow_dispatch' && process.env.GITHUB_REF_TYPE === 'tag'
    ? process.env.GITHUB_REF_NAME : undefined;
  if (tag !== undefined) assert.match(tag, /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'Expected a release tag v<version>');
  const label = tag?.slice(1) ?? 'unversioned';
  const pnpm = process.env.npm_execpath;
  assert.ok(pnpm, 'Run package:ci via pnpm');
  if (tag) {
    const manifest = await readJson<{ version: string }>(manifestPath);
    manifest.version = label;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
  }

  const vecFile = platform === 'linux' ? 'vec0.so' : platform === 'darwin' ? 'vec0.dylib' : 'vec0.dll';
  const vec = path.join(repo, 'apps/desktop/native/sqlite-vec', target, vecFile);
  if (platform === 'linux') {
    assert.equal((await readFile(vec)).subarray(0, 4).toString('hex'), '7f454c46', 'sqlite-vec must be an ELF binary');
  } else if (platform === 'darwin') {
    run('lipo', sqliteVecLipoArgs(vec), repo);
  } else {
    assertWindowsPeBinary(await readFile(vec), process.arch, 'sqlite-vec');
  }

  const archives: Archive[] = [];
  await mkdir(output, { recursive: true });
  const ownedAtomicRenameCacheDir = process.env.CINDY_HOST_ATOMIC_RENAME_CACHE_DIR
    ? null
    : await mkdtemp(path.join(os.tmpdir(), 'cindy-host-atomic-rename-'));
  const atomicRenameCacheDir = ownedAtomicRenameCacheDir
    ?? path.resolve(process.env.CINDY_HOST_ATOMIC_RENAME_CACHE_DIR!);
  const buildEnv = {
    ...process.env,
    NODE_ENV: 'production',
    NODE_OPTIONS: '--max-old-space-size=8192',
    CINDY_HOST_ATOMIC_RENAME_CACHE_DIR: atomicRenameCacheDir,
  };
  try {
    for (const region of regions) {
      const name = packageName(label, region);
      const dir = path.join(output, name);
      const endpointOptions = { allowEnvOverride: false, authRegion: region };
      const [pnpmCmd, pnpmArgs] = resolvePnpmInvocation(pnpm, [
        '--filter', 'desktop', 'exec', 'vite', 'build', '--config', path.posix.basename(HOST_PACKAGE_RENDERER_CONFIG),
      ]);
      run(pnpmCmd, pnpmArgs, repo, {
        ...buildEnv, ...desktopClientBuildEnv(endpointOptions),
      });
      run(process.execPath, ['scripts/build.mjs', '--region', region, '--output', dir], host, buildEnv);
      const release = await checkRelease(dir, region);
      if (tag) assert.equal(release.version, label);
      const file = `${name}.tar.gz`;
      const archive = path.join(output, file);
      const flags = platform === 'linux' ? ['--sort=name', '--owner=0', '--group=0', '--numeric-owner'] : [];
      run(tarExecutable(), [...flags, '-czf', file, name], output);
      archives.push({ region, version: release.version, file, sha256: await sha256(archive),
        inventorySha256: await sha256(path.join(dir, 'SHA256SUMS.json')) });
      await rm(dir, { recursive: true });
    }
  } finally {
    if (ownedAtomicRenameCacheDir) await rm(ownedAtomicRenameCacheDir, { recursive: true, force: true });
  }
  const index: PackageIndex = { target, commit, label, archives };
  await writeFile(path.join(output, 'host-package-index.json'), JSON.stringify(index, null, 2) + '\n');
  await writeFile(path.join(output, 'SHA256SUMS'), formatArchiveChecksums(archives));
  await writeHostPackageCiOutputs({ label, target, commit, archives });
}

function formatArchiveChecksums(archives: Archive[]) {
  return archives.map(archive => `${archive.sha256}  ${archive.file}\n`).join('');
}

async function verifyInventory(dir: string, archive: Archive) {
  const inventory = path.join(dir, 'SHA256SUMS.json');
  assert.ok((await lstat(inventory)).isFile(), 'SHA256SUMS.json must be a regular file');
  assert.equal(await sha256(inventory), archive.inventorySha256, 'Inventory digest');
  const expected = new Map(Object.entries(await readJson<Record<string, string>>(inventory)));
  async function visit(folder: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (full !== inventory) {
        assert.ok(entry.isFile(), `Unexpected entry: ${full}`);
        const relative = path.relative(dir, full).split(path.sep).join('/');
        assert.equal(await sha256(full), expected.get(relative), `Inventory: ${relative}`);
        expected.delete(relative);
      }
    }
  }
  await visit(dir);
  assert.equal(expected.size, 0, 'Inventory contains missing files');
}

export async function unpackVerifiedHostPackages(output: string, temporary: string, commit: string, probe = probeWindowsJobAddon) {
  const index = await readJson<PackageIndex>(path.join(output, 'host-package-index.json'));
  assert.equal(index.target, target);
  assert.equal(index.commit, commit);
  assert.deepEqual(index.archives.map(a => a.region), regions);
  assert.ok((await readFile(path.join(output, 'SHA256SUMS'), 'utf8')) === formatArchiveChecksums(index.archives),
    'SHA256SUMS does not match the archive index');
  const releaseDirs = new Map<Region, string>();
  for (const archive of index.archives) {
    const name = packageName(index.label, archive.region);
    assert.equal(archive.file, `${name}.tar.gz`);
    const file = path.join(output, archive.file);
    assert.equal(await sha256(file), archive.sha256, 'Archive digest');
    const regionRoot = await mkdtemp(path.join(temporary, `${archive.region} release `));
    run(tarExecutable(), ['-xzf', file], regionRoot);
    const entries = await readdir(regionRoot, { withFileTypes: true });
    assert.ok(entries.length === 1 && entries[0].name === name && entries[0].isDirectory(),
      `Unexpected archive root for ${archive.region}: expected only ${name}`);
    const dir = path.join(regionRoot, name);
    await verifyInventory(dir, archive);
    const release = await checkRelease(dir, archive.region, probe);
    assert.equal(release.version, archive.version);
    releaseDirs.set(archive.region, dir);
  }
  return releaseDirs;
}

async function smoke(output: string, commit: string) {
  const temporary = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cindy host archive '));
  try {
    const home = path.join(temporary, 'home');
    await mkdir(home);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, TSX_DISABLE_CACHE: '1', LANG: 'zh_CN.UTF-8', XDT_DISABLE_MODELS_FETCH: '1',
      HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
      NO_PROXY: '127.0.0.1,localhost', NODE_USE_ENV_PROXY: '1' };
    for (const key of ['LC_ALL', 'LC_CTYPE', 'XDT_OFFICIAL_SHARED_PROFILE', 'SSH_AUTH_SOCK',
      'http_proxy', 'https_proxy', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NODE_OPTIONS', 'NODE_PATH',
      'CINDY_HOST_REGION', 'CINDY_HOST_ENDPOINT_DIR', 'VITE_CINDY_AUTH_REGION']) delete env[key];
    for (const [region, dir] of await unpackVerifiedHostPackages(output, temporary, commit)) {
      await verifyPackagedReviewPdf(dir, home, env);
      env[`CINDY_TEST_HOST_RELEASE_${region.toUpperCase()}`] = dir;
    }
    env.CINDY_TEST_HOST_RELEASE = env.CINDY_TEST_HOST_RELEASE_GLOBAL;
    run(process.execPath, ['scripts/release-region.e2e.mjs'], host, env);
    run(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', 'scripts/ipc-route.e2e.mjs'], host, env);
    run(process.execPath, ['--import', 'tsx', 'scripts/lifecycle.e2e.mjs'], host, env);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const output = process.env.HOST_OUT ?? (process.env.RUNNER_TEMP && path.join(process.env.RUNNER_TEMP, 'host-release'));
  const mode = process.argv[2];
  assert.ok(mode === 'build' || mode === 'smoke', 'Expected build or smoke');
  assert.ok(isSupportedHostPackageTarget(target), 'Unsupported package target');
  assert.equal(target, process.env.HOST_TARGET, 'Run on the native target');
  assert.ok(output && path.isAbsolute(output), 'HOST_OUT must be an absolute path');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  if (mode === 'build') await build(output, commit);
  else await smoke(output, commit);
}

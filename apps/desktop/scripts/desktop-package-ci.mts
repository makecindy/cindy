import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync } from 'node:fs';
import { appendFile, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  artifactBaseName, artifactRelDir, debianArch, isCiArtifactVersion, packagedDesktopLayout,
} from './ci/package-lib.mjs';
import { tarExecutable } from '../../../scripts/shared/packaged-env.mts';

export const DESKTOP_PACKAGE_TARGETS = ['linux-x64', 'darwin-arm64', 'win32-x64', 'win32-arm64'] as const;
export const DESKTOP_PACKAGE_INDEX = 'desktop-package-index.json';
const REGIONS = ['cn', 'global'];
const SIGNING: Record<string, Record<string, unknown>> = {
  darwin: { mode: 'adhoc' },
  linux: { mode: 'none' },
  win32: { installerSigned: false, internalExesSigned: false },
};

export type Payload = { role: string; name: string; sha256: string; size: number };
export type CiBuildInfo = { files?: Payload[] } & Partial<Record<
  'product' | 'purpose' | 'versionless' | 'version' | 'region' | 'platform' | 'arch' | 'platformKey' | 'commitSha' | 'signing', unknown>>;
export type DesktopPackageBuild = { commit: string; platform: string; arch: string; region: string; version: string };
export type DesktopPackageIndex = DesktopPackageBuild & {
  schemaVersion: 1;
  target: string;
  appName: string;
  entry: { root: string; app: string; executable: string; resources: string };
  archive: { file: string; sha256: string };
  buildInfo: { file: string; sha256: string };
  payloads: Payload[];
};

const desktopRoot = fileURLToPath(new URL('..', import.meta.url));
const readJson = async <T,>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8'));
const run = (cmd: string, args: string[], cwd: string, env = process.env) => {
  try {
    execFileSync(cmd, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  } catch (error) {
    const failed = error as { status?: number | null; signal?: string | null; code?: string };
    const detail = failed.code ?? (failed.signal ? `signal ${failed.signal}` : `exit ${failed.status ?? 'unknown'}`);
    throw new Error(`${path.basename(cmd)} failed (${detail})`);
  }
};

function diagnoseMacPackage(pid: number) {
  const diagnose = (command: string, args: string[]) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
    console.error(command, ...args, '\n', result.stdout, result.stderr, result.error?.message ?? '');
    return result.stdout ?? '';
  };
  const processes = diagnose('ps', ['-axo', 'pid,ppid,etime,stat,command']).split('\n').flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\S+)\s+\S+\s+(.*)$/);
    if (!match) return [];
    const elapsed = match[3].replace('-', ':').split(':').map(Number);
    const seconds = elapsed.reverse().reduce((sum, value, index) => sum + value * [1, 60, 3600, 86400][index], 0);
    return [{ pid: Number(match[1]), parent: Number(match[2]), seconds, command: match[4] }];
  });
  const descendants = new Set([pid]);
  for (let previous = 0; previous !== descendants.size;) {
    previous = descendants.size;
    for (const entry of processes) if (descendants.has(entry.parent)) descendants.add(entry.pid);
  }
  const candidates = processes.filter(entry => descendants.has(entry.pid) && /(?:^|\/)(?:node|electron)(?:\s|$)/i.test(entry.command))
    .sort((left, right) => right.seconds - left.seconds);
  const longest = candidates.find(entry => entry.pid !== pid && !entry.command.includes('forge-cli.mjs')) ?? candidates[0];
  if (longest) diagnose('sample', [String(longest.pid), '5', '-file', '/dev/stdout']);
  diagnose('vm_stat', []);
  diagnose('df', ['-h']);
}

export async function runWithPackageWatchdog(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  silenceMs = 15 * 60_000, diagnose = diagnoseMacPackage): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let timedOut = false;
    const timeout = () => {
      timedOut = true;
      console.error('Desktop packaging produced no output for', silenceMs / 60_000, 'minutes; collecting diagnostics');
      try {
        if (child.pid) diagnose(child.pid);
      } catch (error) {
        console.error(error);
      } finally {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error(error);
          }
        }
        reject(new Error('Desktop packaging stalled: no output for ' + silenceMs / 60_000 + ' minutes'));
      }
    };
    const timer = setTimeout(timeout, silenceMs);
    child.stdout.on('data', chunk => { if (!timedOut) timer.refresh(); process.stdout.write(chunk); });
    child.stderr.on('data', chunk => { if (!timedOut) timer.refresh(); process.stderr.write(chunk); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return;
      if (code === 0) resolve();
      else reject(new Error('Desktop packaging failed: ' + (signal ?? code)));
    });
  });
}
const byRole = (payloads: Payload[]) => [...payloads].sort((a, b) => a.role.localeCompare(b.role));
const within = (root: string, relative: string) => path.join(root, ...relative.split('/'));

export async function sha256(file: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export function desktopPackageName({ version, platform, arch, region }: Omit<DesktopPackageBuild, 'commit'>) {
  assert.ok(isCiArtifactVersion(version), `Desktop package needs an explicit nonzero version: ${version}`);
  assert.ok(REGIONS.includes(region), `Desktop package region must be cn or global: ${region}`);
  const target = `${platform}-${arch}`;
  assert.ok((DESKTOP_PACKAGE_TARGETS as readonly string[]).includes(target), `Unsupported Desktop package target: ${target}`);
  return `cindy-desktop-${version}-${target}-${region}`;
}

export function expectedPayloads({ platform, arch, version }: Pick<DesktopPackageBuild, 'platform' | 'arch' | 'version'>): Record<string, string> {
  const base = artifactBaseName({ version, versionless: false });
  if (platform === 'darwin') return { installer: `${base}-${arch}.zip` };
  if (platform === 'linux') return { installer: `${base}-${debianArch(arch)}.deb` };
  return { hotfix: `${base}-hotfix.zip`, installer: `${base}-Setup.exe` };
}

export function checkCiBuildInfo(info: CiBuildInfo, build: DesktopPackageBuild) {
  const { commit, platform, arch, region, version } = build;
  assert.equal(info.product, 'cindy-desktop', 'build-info product');
  assert.equal(info.purpose, 'ci-functional', 'build-info must come from a --ci-artifact build');
  assert.equal(info.versionless, false, 'build-info must be versioned');
  assert.equal(info.version, version, 'build-info version');
  assert.equal(info.region, region, 'build-info region');
  assert.equal(info.platform, platform, 'build-info platform');
  assert.equal(info.arch, arch, 'build-info arch');
  assert.equal(info.platformKey, `${platform}-${arch}`, 'build-info platformKey');
  assert.equal(info.commitSha, commit, 'build-info commit');
  assert.deepEqual(info.signing, SIGNING[platform], 'build-info signing must be the unsigned functional mode');
  return checkPayloads(info.files ?? [], build);
}

export function checkPayloads(payloads: Payload[], build: Pick<DesktopPackageBuild, 'platform' | 'arch' | 'version'>) {
  const expected = expectedPayloads(build);
  assert.equal(payloads.length, Object.keys(expected).length, 'Payload count');
  assert.equal(new Set(payloads.map(p => p.role)).size, payloads.length, 'Payload roles must be unique');
  for (const payload of payloads) {
    assert.equal(payload.name, expected[payload.role], `Payload ${payload.role}`);
    assert.match(payload.sha256, /^[0-9a-f]{64}$/, `Payload sha256 of ${payload.name}`);
    assert.ok(Number.isSafeInteger(payload.size) && payload.size > 0, `Payload size of ${payload.name}`);
  }
  return byRole(payloads);
}

function formatChecksums(index: DesktopPackageIndex) {
  return [index.archive, index.buildInfo, ...index.payloads].map(file => `${file.sha256}  ${'file' in file ? file.file : file.name}\n`).join('');
}

export async function archiveDesktopPackage(options: DesktopPackageBuild & {
  packagedDir: string; buildInfoPath: string; appName: string; output: string;
}): Promise<DesktopPackageIndex> {
  const { packagedDir, buildInfoPath, appName, output, ...build } = options;
  const name = desktopPackageName(build);
  const payloads = checkCiBuildInfo(await readJson<CiBuildInfo>(buildInfoPath), build);
  const layout = packagedDesktopLayout(build.platform, appName);
  const executable = within(packagedDir, layout.executable);
  assert.ok((await lstat(executable)).isFile(), `Packaged Desktop executable is not a regular file: ${executable}`);
  await mkdir(output, { recursive: true });
  for (const payload of payloads) {
    const source = path.join(path.dirname(buildInfoPath), payload.name);
    assert.equal((await lstat(source)).size, payload.size, `Payload size: ${payload.name}`);
    assert.equal(await sha256(source), payload.sha256, `Payload digest: ${payload.name}`);
    await copyFile(source, path.join(output, payload.name));
  }
  const buildInfo = `${name}.build-info.json`;
  await copyFile(buildInfoPath, path.join(output, buildInfo));
  const parent = path.dirname(packagedDir);
  const archive = `${name}.tar.gz`;
  await rename(packagedDir, path.join(parent, name));
  const flags = process.platform === 'linux' ? ['--sort=name', '--owner=0', '--group=0', '--numeric-owner'] : [];
  run(tarExecutable(), [...flags, '-czf', archive, name], parent);
  await copyFile(path.join(parent, archive), path.join(output, archive));
  await rm(path.join(parent, archive));
  const index: DesktopPackageIndex = {
    schemaVersion: 1, ...build, target: `${build.platform}-${build.arch}`, appName,
    entry: { root: name, ...layout },
    archive: { file: archive, sha256: await sha256(path.join(output, archive)) },
    buildInfo: { file: buildInfo, sha256: await sha256(path.join(output, buildInfo)) },
    payloads,
  };
  await writeFile(path.join(output, DESKTOP_PACKAGE_INDEX), JSON.stringify(index, null, 2) + '\n');
  await writeFile(path.join(output, 'SHA256SUMS'), formatChecksums(index));
  return index;
}

export async function verifyDesktopPackage(output: string, temporary: string, expected: { commit: string; target: string }) {
  const index = await readJson<DesktopPackageIndex>(path.join(output, DESKTOP_PACKAGE_INDEX));
  return verifyDesktopPackageIndex(output, temporary, expected, index);
}

export async function verifyDesktopPackageIndex(output: string, temporary: string, expected: { commit: string; target: string },
  index: DesktopPackageIndex) {
  assert.equal(index.schemaVersion, 1, 'Desktop package index schema');
  assert.equal(index.commit, expected.commit, 'Desktop package commit');
  assert.equal(index.target, expected.target, 'Desktop package target');
  assert.equal(index.target, `${index.platform}-${index.arch}`, 'Desktop package target matches platform and arch');
  const name = desktopPackageName(index);
  checkPayloads(index.payloads, index);
  assert.equal(await readFile(path.join(output, 'SHA256SUMS'), 'utf8'), formatChecksums(index), 'SHA256SUMS does not match the package index');
  for (const [file, digest] of [[index.archive.file, index.archive.sha256], [index.buildInfo.file, index.buildInfo.sha256],
    ...index.payloads.map(p => [p.name, p.sha256])]) {
    assert.equal(file, path.basename(file), `Listed file must be a bare name: ${file}`);
    assert.equal(await sha256(path.join(output, file)), digest, `Digest: ${file}`);
  }
  assert.equal(index.archive.file, `${name}.tar.gz`, 'Archive name');
  assert.equal(index.buildInfo.file, `${name}.build-info.json`, 'build-info name');
  const payloads = checkCiBuildInfo(await readJson<CiBuildInfo>(path.join(output, index.buildInfo.file)), index);
  assert.deepEqual(byRole(index.payloads), payloads, 'Index payloads must equal build-info files');
  for (const payload of payloads) assert.equal((await lstat(path.join(output, payload.name))).size, payload.size, `Payload size: ${payload.name}`);
  const layout = packagedDesktopLayout(index.platform, index.appName);
  assert.deepEqual(index.entry, { root: name, ...layout }, 'Desktop package entry');
  const unpacked = await mkdtemp(path.join(temporary, 'desktop package '));
  run(tarExecutable(), ['-xzf', path.join(output, index.archive.file)], unpacked);
  const entries = await readdir(unpacked, { withFileTypes: true });
  assert.ok(entries.length === 1 && entries[0].name === name && entries[0].isDirectory(), `Archive must contain only ${name}/`);
  const root = path.join(unpacked, name);
  const executable = within(root, layout.executable);
  const stats = await lstat(executable);
  assert.ok(stats.isFile(), `Packaged Desktop executable is not a regular file: ${layout.executable}`);
  if (process.platform !== 'win32') assert.notEqual(stats.mode & 0o111, 0, `Packaged Desktop executable lost its execute bit: ${layout.executable}`);
  const resources = within(root, layout.resources);
  const source = await readJson<{ sourceCommit?: string }>(path.join(resources, 'cindy-source.json'));
  assert.equal(source.sourceCommit, index.commit, 'Packaged cindy-source.json commit');
  return { index, root, executable, resources };
}

async function buildDesktopPackage(output: string, spec: DesktopPackageBuild) {
  const env = { ...process.env };
  delete env.CINDY_WIN_SIGN_CMD;
  const args = ['scripts/package-desktop.mjs', '--platform', spec.platform, '--arch', spec.arch, '--region', spec.region,
    '--version', spec.version, '--vendors', 'pinned', '--skip-smoke', '--no-sign', '--ci-artifact'];
  if (spec.platform === 'darwin') await runWithPackageWatchdog(process.execPath, args, desktopRoot, env);
  else run(process.execPath, args, desktopRoot, env);
  const { RELEASE_DIR, packagedAppName } = await import('./ci/lib.mjs');
  const target = `${spec.platform}-${spec.arch}`;
  const appName = packagedAppName(spec.region);
  const artifactDir = within(RELEASE_DIR, artifactRelDir({
    region: spec.region, version: spec.version, versionless: false, platformKey: target, ciArtifact: true,
  }));
  const index = await archiveDesktopPackage({
    ...spec, appName, output, buildInfoPath: path.join(artifactDir, 'build-info.json'),
    packagedDir: path.join(desktopRoot, 'out', `${appName}-${target}`),
  });
  if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `artifact=${index.entry.root}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, [
    `### Cindy Desktop ${spec.version} for ${target} (${spec.region})`, '', `Commit \`${spec.commit}\`. Entry \`${index.entry.executable}\`.`, '',
    '| File | SHA-256 |', '| --- | --- |', ...formatChecksums(index).trim().split('\n').map(line => `| \`${line.slice(66)}\` | ${line.slice(0, 64)} |`), '',
  ].join('\n'));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const mode = process.argv[2];
  assert.ok(mode === 'build' || mode === 'verify', 'Expected build or verify');
  const target = `${process.platform}-${process.arch}`;
  assert.equal(process.env.DESKTOP_TARGET, target, 'Run on the native target');
  const output = process.env.DESKTOP_PACKAGE_OUT ?? (process.env.RUNNER_TEMP && path.join(process.env.RUNNER_TEMP, 'desktop-package'));
  assert.ok(output && path.isAbsolute(output), 'DESKTOP_PACKAGE_OUT must be an absolute path');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: desktopRoot, encoding: 'utf8' }).trim();
  if (mode === 'build') {
    const spec = { commit, platform: process.platform, arch: process.arch, region: process.env.DESKTOP_REGION ?? '', version: process.env.DESKTOP_VERSION ?? '' };
    desktopPackageName(spec);
    await buildDesktopPackage(output, spec);
  } else {
    const temporary = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cindy desktop package '));
    try {
      const { index, executable } = await verifyDesktopPackage(output, temporary, { commit, target });
      console.log(`Verified ${index.archive.file}: ${path.relative(temporary, executable)}`);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }
}

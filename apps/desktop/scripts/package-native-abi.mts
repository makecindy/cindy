import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractFile } from '@electron/asar';
import { FuseV1Options, getCurrentFuseWire } from '@electron/fuses';
import { build } from 'esbuild';
import { unpackVerifiedHostPackages } from '../../host/scripts/host-package-ci.ts';
import { describeBinary, type NativeAbiProbeReport, type ProbeBinary } from '../src/main/localDb/nativeAbiProbe.ts';
import { isolatedEnv } from '../../../scripts/shared/packaged-env.mts';
import { appendNativeAbiSmokeTrace } from '../src/main/nativeAbiSmokeTrace.ts';
import { verifyDesktopPackage } from './desktop-package-ci.mts';

export type PackagedBinary = { file: string; format: string; arches: string[] };
export type WrongAbiResult = { loaded: boolean; code?: string; message?: string };
export type NativeAbiReport = {
  schemaVersion: 1;
  commit: string;
  target: string;
  region: string;
  host: { version: string; probe: NativeAbiProbeReport; helpers: PackagedBinary[] };
  desktop: {
    version: string;
    executable: string;
    runAsNode: 'disabled' | 'enabled';
    launch: 'verified' | 'unverified';
    probe: NativeAbiProbeReport | null;
    helpers: PackagedBinary[];
  };
  wrongAbi: (WrongAbiResult & { file: string }) | null;
};
export type NativeAbiFacts = {
  commit: string;
  target: string;
  region: string;
  host: { root: string; version: string; probe: NativeAbiProbeReport; inventory: Record<string, string> };
  desktop: { root: string; version: string; executable: string; fuses: Readonly<Partial<Record<FuseV1Options, number>>>; probe: NativeAbiProbeReport | null };
  wrongAbi: NativeAbiReport['wrongAbi'];
};
export type HelperScan = (root: string, files: string[]) => Promise<PackagedBinary[]>;

const FORMATS: Record<string, string> = { linux: 'elf', darwin: 'macho', win32: 'pe' };
const ATOMIC_RENAME = 'resources/tools/windows-atomic-rename/cindy-windows-atomic-rename.exe';
const BINARY_MAGIC = [0x7f454c46, 0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca];
const scripts = fileURLToPath(new URL('.', import.meta.url));
const readJson = async <T,>(file: string): Promise<T> => JSON.parse(await readFile(file, 'utf8'));
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const probeBinaries = (probe: NativeAbiProbeReport): [string, ProbeBinary, string][] => [
  ['better-sqlite3', probe.betterSqlite3.binary, 'node'],
  ['sqlite-vec', probe.sqliteVec.binary, 'none'],
  ['node-pty', probe.nodePty.binary, 'napi'],
  ['sharp', probe.sharp.binary, 'napi'],
];

function splitTarget(target: string) {
  const [platform, arch] = target.split('-');
  assert.ok(FORMATS[platform] && ['x64', 'arm64'].includes(arch), `Unsupported target ${target}`);
  return { platform, arch };
}

export function checkBinary(binary: { format: string; arches: string[] } | null, label: string, target: string) {
  const { platform, arch } = splitTarget(target);
  assert.ok(binary, `${label} is not a native binary`);
  assert.equal(binary.format, FORMATS[platform], `${label} binary format`);
  assert.ok(binary.arches.includes(arch), `${label} lacks ${arch}: ${binary.arches.join(',')}`);
}

export function checkProbeReport(probe: NativeAbiProbeReport, kind: 'node' | 'electron', target: string) {
  const { platform, arch } = splitTarget(target);
  assert.equal(probe.schemaVersion, 1, 'Probe schema');
  assert.equal(probe.runtime.kind, kind, 'Probe runtime');
  assert.deepEqual([probe.runtime.platform, probe.runtime.arch], [platform, arch], 'Probe runtime target');
  assert.match(probe.runtime.modules, /^\d+$/, 'Runtime NODE_MODULE_VERSION');
  assert.match(probe.runtime.napi, /^\d+$/, 'Runtime N-API version');
  for (const [label, binary, abi] of probeBinaries(probe)) {
    checkBinary(binary, label, target);
    assert.equal(binary.abi.kind, abi, `${label} ABI kind`);
    assert.match(binary.sha256, /^[0-9a-f]{64}$/, `${label} digest`);
  }
  const sqliteAbi = probe.betterSqlite3.binary.abi;
  assert.equal(sqliteAbi.kind === 'node' && sqliteAbi.modules, probe.runtime.modules, 'better-sqlite3 NODE_MODULE_VERSION');
  for (const version of [probe.betterSqlite3.version, probe.nodePty.version, probe.sharp.version, probe.sharp.libvips]) {
    assert.match(version, /^\d+\.\d+\.\d+/, 'Module version');
  }
  const { userVersion, matched, integrity } = probe.betterSqlite3;
  assert.deepEqual({ userVersion, matched, integrity }, { userVersion: 3, matched: 2, integrity: 'ok' }, 'better-sqlite3 migration and query');
  assert.match(probe.sqliteVec.version, /^v\d+\.\d+\.\d+/, 'sqlite-vec version');
  assert.deepEqual(probe.sqliteVec.nearest, [2, 1], 'sqlite-vec nearest neighbours');
  assert.deepEqual([probe.nodePty.echoed, probe.nodePty.exitCode], [true, 0], 'node-pty echo and exit');
  const { width, height, first, last } = probe.sharp;
  assert.deepEqual({ width, height, first, last }, { width: 4, height: 2, first: [0, 0, 255], last: [255, 0, 0] }, 'sharp transform');
}

export function checkWrongAbi(result: WrongAbiResult | null, compiled: string, required: string) {
  assert.ok(result, 'Wrong-ABI control is missing');
  assert.equal(result.loaded, false, 'Wrong-ABI control must not load');
  assert.equal(result.code, 'ERR_DLOPEN_FAILED', 'Wrong-ABI control error code');
  const versions = /NODE_MODULE_VERSION (\d+)[\s\S]*NODE_MODULE_VERSION (\d+)/.exec(result.message ?? '');
  assert.ok(versions, 'Wrong-ABI control must fail on NODE_MODULE_VERSION');
  assert.notEqual(compiled, required, 'Wrong-ABI control needs two runtimes');
  assert.deepEqual([versions[1], versions[2]], [compiled, required], 'Wrong-ABI control versions');
}

export function checkNativeAbiReport(report: NativeAbiReport, expected: { commit: string; target: string }) {
  assert.equal(report.schemaVersion, 1, 'Report schema');
  assert.deepEqual([report.commit, report.target], [expected.commit, expected.target], 'Report commit and target');
  assert.match(report.region, /^(?:cn|global)$/, 'Report region');
  const { platform } = splitTarget(report.target);
  checkProbeReport(report.host.probe, 'node', report.target);
  assert.equal(report.host.probe.runtime.execPath, platform === 'win32' ? 'bin/node.exe' : 'bin/node', 'Host probe must run the packaged Node');
  const { desktop } = report;
  const atomic = platform === 'win32' ? [ATOMIC_RENAME] : [];
  for (const [side, helpers, required] of [
    ['Host', report.host.helpers, [report.host.probe.runtime.execPath, report.host.probe.nodePty.binary.file, ...atomic]],
    ['Desktop', desktop.helpers, [desktop.executable, ...(desktop.probe ? [desktop.probe.nodePty.binary.file] : []), ...atomic]],
  ] as const) {
    for (const file of required) assert.ok(helpers.some(helper => helper.file === file), `${side} helper check misses ${file}`);
    for (const helper of helpers) checkBinary(helper, `${side} ${helper.file}`, report.target);
  }
  assert.equal(desktop.runAsNode, 'disabled', 'Desktop RunAsNode fuse');
  if (desktop.launch === 'unverified') {
    assert.equal(report.target, 'darwin-x64', 'Only x64 Mac packages may skip the Desktop launch');
    assert.deepEqual([desktop.probe, report.wrongAbi], [null, null], 'Unverified launch carries no probe');
    return;
  }
  assert.equal(desktop.launch, 'verified', 'Desktop launch state');
  assert.ok(desktop.probe, 'Desktop probe is missing');
  checkProbeReport(desktop.probe, 'electron', report.target);
  assert.equal(desktop.probe.runtime.execPath, desktop.executable, 'Desktop probe must run the packaged app');
  assert.equal(report.wrongAbi?.file, desktop.probe.betterSqlite3.binary.file, 'Wrong-ABI control uses the Desktop better-sqlite3');
  checkWrongAbi(report.wrongAbi, desktop.probe.runtime.modules, report.host.probe.runtime.modules);
}

export function packageRelative(root: string, file: string) {
  const segments = file.split(/[\\/]/);
  const archive = segments.indexOf('app.asar');
  const anchor = archive < 0 ? file : segments.slice(0, archive + 1).join(path.sep);
  const real = path.join(realpathSync.native(anchor), ...(archive < 0 ? [] : segments.slice(archive + 1)));
  const relative = path.relative(realpathSync.native(root), real);
  assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative), `Loaded outside the package: ${file}`);
  return relative.split(path.sep).join('/');
}

export async function readPackagedFile(root: string, relative: string) {
  const segments = relative.split('/');
  const archive = segments.indexOf('app.asar');
  if (archive < 0) return readFile(path.join(root, ...segments));
  return extractFile(path.join(root, ...segments.slice(0, archive + 1)), segments.slice(archive + 1).join(path.sep));
}

export async function packageProbe(root: string, probe: NativeAbiProbeReport) {
  const packaged = structuredClone(probe);
  packaged.runtime.execPath = packageRelative(root, probe.runtime.execPath);
  for (const [label, binary] of probeBinaries(packaged)) {
    binary.file = packageRelative(root, binary.file);
    const bytes = await readPackagedFile(root, binary.file);
    assert.equal(sha256(bytes), binary.sha256, `Packaged ${label} digest`);
    assert.deepEqual(describeBinary(bytes), { format: binary.format, arches: binary.arches, abi: binary.abi }, `Packaged ${label} header`);
  }
  return packaged;
}

export function looksNative(bytes: Buffer) {
  return (bytes.length >= 4 && BINARY_MAGIC.includes(bytes.readUInt32BE(0))) || bytes.toString('latin1', 0, 2) === 'MZ';
}

export async function scanHelpers(root: string, files: string[]) {
  const helpers: PackagedBinary[] = [];
  const visit = async (relative: string): Promise<void> => {
    const full = path.join(root, ...relative.replace('/app.asar/', '/app.asar.unpacked/').split('/'));
    if ((await readdir(full, { withFileTypes: true }).catch(() => null)) === null) {
      const bytes = await readFile(full);
      const info = describeBinary(bytes);
      assert.ok(info || !looksNative(bytes), `Unparsed native binary ${relative}`);
      if (info) helpers.push({ file: relative, format: info.format, arches: info.arches });
      return;
    }
    for (const entry of await readdir(full)) await visit(`${relative}/${entry}`);
  };
  for (const file of files) await visit(file);
  return helpers.sort((a, b) => a.file.localeCompare(b.file));
}

export async function assembleNativeAbiReport(facts: NativeAbiFacts, scan: HelperScan = scanHelpers): Promise<NativeAbiReport> {
  const { platform } = splitTarget(facts.target);
  const { host, desktop } = facts;
  for (const [label, binary] of probeBinaries(host.probe)) assert.equal(host.inventory[binary.file], binary.sha256, `Host inventory ${label}`);
  const ptyDir = (probe: NativeAbiProbeReport) => path.posix.dirname(probe.nodePty.binary.file);
  const atomic = platform === 'win32' ? [ATOMIC_RENAME] : [];
  return {
    schemaVersion: 1, commit: facts.commit, target: facts.target, region: facts.region,
    host: { version: host.version, probe: host.probe, helpers: await scan(host.root, [host.probe.runtime.execPath, ptyDir(host.probe), ...atomic]) },
    desktop: {
      version: desktop.version, executable: desktop.executable,
      runAsNode: desktop.fuses[FuseV1Options.RunAsNode] === '0'.charCodeAt(0) ? 'disabled' : 'enabled',
      launch: desktop.probe ? 'verified' : 'unverified', probe: desktop.probe,
      helpers: await scan(desktop.root, [desktop.executable, ...(desktop.probe ? [ptyDir(desktop.probe)] : []), ...atomic]),
    },
    wrongAbi: facts.wrongAbi,
  };
}

export async function bundleHostProbe(directory: string) {
  const outfile = path.join(directory, 'native-abi-host-probe.mjs');
  await build({ entryPoints: [path.join(scripts, 'native-abi-host-probe.mts')], outfile, bundle: true,
    platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning' });
  return outfile;
}

export async function runHostProbe<T,>(node: string, entry: string, mode: 'probe' | 'wrong-abi', input: string, env: NodeJS.ProcessEnv): Promise<T> {
  const output = path.join(path.dirname(entry), `${mode}-${Date.now()}.json`);
  execFileSync(node, [entry, mode, input, output], { env, cwd: path.dirname(entry), stdio: 'inherit', timeout: 120_000, windowsHide: true });
  return readJson<T>(output);
}

export async function runDesktopProbe(root: string, appName: string, directory: string, env: NodeJS.ProcessEnv) {
  const output = path.join(directory, 'desktop-native-abi.json');
  const trace = path.join(directory, 'desktop-native-abi.trace');
  appendNativeAbiSmokeTrace(trace, 'runner:launch:start');
  const smoke = spawnSync(process.execPath, [path.join(scripts, 'smoke-packaged.mjs'), `--out-dir=${root}`,
    `--app-name=${appName}`, `--native-abi-out=${output}`], {
    env: { ...env, CINDY_NATIVE_ABI_SMOKE_TRACE: trace }, encoding: 'utf8', timeout: 180_000, windowsHide: true,
  });
  appendNativeAbiSmokeTrace(trace, `runner:launch:done status=${smoke.status} signal=${smoke.signal ?? 'none'}`);
  process.stderr.write(`[native-abi] Desktop smoke trace:\n${await readFile(trace, 'utf8')}`);
  process.stdout.write(smoke.stdout ?? '');
  process.stderr.write(smoke.stderr ?? '');
  assert.equal(smoke.status, 0, 'Desktop smoke failed');
  if (/SKIP: x64 Electron launch/.test(smoke.stdout)) return null;
  return readJson<NativeAbiProbeReport>(output);
}

export function shouldWriteLifecycleReceipt(target: string, receipt: string | undefined): receipt is string {
  return Boolean(receipt) && splitTarget(target).platform === 'win32';
}

export async function writeLifecycleReceipt(options: {
  receipt: string;
  hostOut: string;
  hostRoot: string;
  target: string;
  commit: string;
  region: string;
  runId?: string;
  tempBaseDir?: string;
}) {
  const { receipt, hostOut, hostRoot, target, commit, region, runId, tempBaseDir = os.tmpdir() } = options;
  assert.equal(splitTarget(target).platform, 'win32', `Lifecycle receipt only applies to win32 targets: ${target}`);
  const root = path.join(await mkdtemp(path.join(tempBaseDir, 'Cindy verified Host ')), 'release');
  const index = await readJson<{ archives: { region: string; sha256: string }[] }>(path.join(hostOut, 'host-package-index.json'));
  const archive = index.archives.find(row => row.region === region);
  assert.ok(archive);
  await rename(hostRoot, root);
  await writeFile(receipt, JSON.stringify({ root, target, commit, region, sha256: archive.sha256, runId }), { flag: 'wx' });
  return root;
}

export async function collectNativeAbi(hostOut: string, desktopOut: string, commit: string, target: string): Promise<NativeAbiReport> {
  const { platform } = splitTarget(target);
  const temporary = await mkdtemp(path.join(await realpath(os.tmpdir()), 'cindy native abi '));
  try {
    const home = path.join(temporary, 'home');
    await mkdir(home);
    const env = isolatedEnv(home);
    const desktop = await verifyDesktopPackage(desktopOut, temporary, { commit, target });
    const hostRoot = (await unpackVerifiedHostPackages(hostOut, temporary, commit)).get(desktop.index.region as 'cn' | 'global');
    assert.ok(hostRoot, `No Host package for ${desktop.index.region}`);
    const entry = await bundleHostProbe(temporary);
    const hostNode = path.join(hostRoot, 'bin', platform === 'win32' ? 'node.exe' : 'node');
    const hostProbe = await packageProbe(hostRoot, await runHostProbe(hostNode, entry, 'probe', hostRoot, env));
    const inventory = await readJson<Record<string, string>>(path.join(hostRoot, 'SHA256SUMS.json'));
    const executable = packageRelative(desktop.root, desktop.executable);
    const wire = await getCurrentFuseWire(platform === 'darwin' ? path.join(desktop.root, desktop.index.entry.app) : desktop.executable);
    const rawDesktop = await runDesktopProbe(desktop.root, desktop.index.appName, temporary, env);
    const desktopProbe = rawDesktop && await packageProbe(desktop.root, rawDesktop);
    let wrongAbi: NativeAbiReport['wrongAbi'] = null;
    if (desktopProbe) {
      const file = desktopProbe.betterSqlite3.binary.file;
      const copy = path.join(temporary, 'wrong-abi', path.posix.basename(file));
      await mkdir(path.dirname(copy));
      await writeFile(copy, await readPackagedFile(desktop.root, file));
      wrongAbi = { file, ...await runHostProbe<WrongAbiResult>(hostNode, entry, 'wrong-abi', copy, env) };
    }
    const hostRelease = await readJson<{ version: string }>(path.join(hostRoot, 'release.json'));
    const report = await assembleNativeAbiReport({
      commit, target, region: desktop.index.region,
      host: { root: hostRoot, version: hostRelease.version, probe: hostProbe, inventory },
      desktop: { root: desktop.root, version: desktop.index.version, executable, fuses: wire, probe: desktopProbe },
      wrongAbi,
    });
    const receipt = process.env.LIFECYCLE_RECEIPT;
    if (shouldWriteLifecycleReceipt(target, receipt)) {
      await writeLifecycleReceipt({
        receipt,
        hostOut,
        hostRoot,
        target,
        commit,
        region: report.region,
        runId: process.env.GITHUB_RUN_ID,
      });
    }
    return report;
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const target = `${process.platform}-${process.arch}`;
  assert.equal(target, process.env.DESKTOP_TARGET, 'Run on the native target');
  const at = (name: string, fallback: string) => {
    const value = process.env[name] ?? (process.env.RUNNER_TEMP && path.join(process.env.RUNNER_TEMP, fallback));
    assert.ok(value && path.isAbsolute(value), `${name} must be an absolute path`);
    return value;
  };
  const output = at('NATIVE_ABI_OUT', 'native-abi');
  const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const report = await collectNativeAbi(at('HOST_OUT', 'host-release'), at('DESKTOP_PACKAGE_OUT', 'desktop-package'), commit, target);
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, 'native-abi-report.json'), JSON.stringify(report, null, 2) + '\n');
  checkNativeAbiReport(report, { commit, target });
  const row = (side: string, probe: NativeAbiProbeReport | null) => probe
    ? `| ${side} | ${probe.runtime.kind} ${probe.runtime.version} | ${probe.runtime.modules} | ${probe.runtime.napi} | ${probeBinaries(probe).map(([label, binary]) => `${label} \`${binary.file}\``).join('<br>')} |`
    : `| ${side} | not launched | — | — | Mach-O only |`;
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      `### Native ABI ${target} ${report.region}`, '', `Commit \`${commit}\`, RunAsNode ${report.desktop.runAsNode}.`, '',
      '| Side | Runtime | Modules | N-API | Binaries |', '| --- | --- | --- | --- | --- |',
      row('Host', report.host.probe), row('Desktop', report.desktop.probe), '',
    ].join('\n'));
  }
}

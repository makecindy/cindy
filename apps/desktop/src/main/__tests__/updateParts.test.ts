import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { buildSync } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { runTool, threads } = vi.hoisted(() => ({
  runTool: vi.fn<(command: string, args: string[]) => string | void>(),
  threads: {
    directory: '',
    started: [] as { task: string; stopped: boolean }[],
    onStart: undefined as ((task: string, stop: () => void) => void) | undefined,
  },
}));
vi.mock('node:worker_threads', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:worker_threads')>();
  return {
    ...original,
    Worker: class extends original.Worker {
      constructor(file: string, options: { workerData: { task: { kind: string } } }) {
        super(path.join(threads.directory, path.basename(file)), options);
        const thread = { task: options.workerData.task.kind, stopped: false };
        threads.started.push(thread);
        this.once('exit', () => { thread.stopped = true; });
        threads.onStart?.(thread.task, () => void this.terminate());
      }
    },
  };
});
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: Object.assign(vi.fn(), {
    [promisify.custom]: async (command: string, args: string[]) => {
      return { stdout: runTool(command, args) ?? '', stderr: 'Identifier=app\nTeamIdentifier=ABCDE12345\n' };
    },
  }),
}));
vi.mock('../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion';
import { DownloadError, type DownloadErrorCode } from '../downloader/index';
import * as service from '../updateParts';
import { parseUpdatePartsIndex, type UpdatePart } from '../updatePartsCore';
import { composeUpdateInThread } from '../updatePartsThread';

beforeAll(() => {
  threads.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-update-worker-'));
  buildSync({
    entryPoints: ['updatePartsWorker.ts', 'releaseVerifyWorker.ts'].map((name) => path.resolve(import.meta.dirname, '..', name)),
    outdir: threads.directory,
    bundle: true, platform: 'node', format: 'cjs', logLevel: 'silent',
  });
});
afterAll(() => fs.rmSync(threads.directory, { recursive: true, force: true }));

const VERSION = '1.2.4';
const MAIN = 'Contents/MacOS/Cindy';
const ASAR = 'Contents/Resources/app.asar';
const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

let root: string;
let installedApp: string;
let served: Map<string, Buffer>;
let index: ReturnType<typeof buildIndex>;
let base = '';
let archiveSummary = '';
let needsManagedHost = false;
let testCount = 0;

const parts = () => service.resolveUpdateParts({
  file: 'hotfix/darwin-arm64/cindy-1.2.4-hotfix.zip', sha256: sha256('full'), size: 1_000_000,
  parts: { file: `hotfix/darwin-arm64/parts/${base}.json`, sha256: sha256('index'), size: 500 },
});

function serve(name: string, bytes: Buffer): UpdatePart {
  served.set(name, bytes);
  return { file: name, sha256: sha256(bytes), size: bytes.length };
}

function signedFile(relative: string, mode: number, head: string, body: string, tail: string) {
  const archive = gzipSync(body);
  return {
    edges: head + tail,
    whole: head + body + tail,
    entry: {
      path: relative, mode, size: (head + body + tail).length, sha256: sha256(head + body + tail),
      head: head.length, tail: tail.length, bodySha256: sha256(body),
      part: serve(`cindy-part-${sha256(archive)}.gz`, archive),
    },
  };
}

const plist = (version: string, identifier = 'com.example.cindy') => JSON.stringify({ CFBundleIdentifier: identifier, CFBundleShortVersionString: version });

function buildIndex(extra: Record<string, string> = {}) {
  const main = signedFile(MAIN, 0o755, 'HEAD-2', 'same code', 'signature two');
  const asar = signedFile(ASAR, 0o644, '', 'new application code', '');
  const packageBytes = Buffer.from(JSON.stringify({
    'Cindy.app/Contents/Info.plist': plist(VERSION), 'update-edges.bin': main.edges + asar.edges, ...extra,
  }));
  return {
    schemaVersion: 1, version: VERSION, arch: process.arch as string, app: 'Cindy.app',
    package: serve(`${base}.zip`, packageBytes),
    files: [main.entry, asar.entry],
  };
}

function unpack(archive: string, directory: string) {
  for (const [name, content] of Object.entries(JSON.parse(fs.readFileSync(archive, 'utf8')) as Record<string, string>)) {
    fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
    fs.writeFileSync(path.join(directory, name), content);
  }
  for (const folder of ['MacOS', 'Resources']) fs.mkdirSync(path.join(directory, 'Cindy.app/Contents', folder), { recursive: true });
}

function failTool(argument: string, error: Error) {
  runTool.mockImplementation((command, args) => {
    if (args[0] === argument) throw error;
    if (command === '/usr/bin/ditto') unpack(args[2]!, args[3]!);
    if (command === '/usr/bin/zipinfo') return archiveSummary;
    if (command === '/usr/bin/plutil') return `${JSON.parse(fs.readFileSync(args.at(-1)!, 'utf8'))[args[1]!]}\n`;
  });
}

function afterUnpacking(change: (directory: string) => void) {
  const tool = runTool.getMockImplementation()!;
  runTool.mockImplementation((command, args) => {
    const output = tool(command, args);
    if (command === '/usr/bin/ditto') change(args[3]!);
    return output;
  });
}
const HOST = 'Cindy.app/Contents/Resources/cindy-host';
const OBSERVER = 'resources/native/cindy-tree-observer';
const observer = Buffer.alloc(128);
observer.writeUInt32LE(0xfeedfacf, 0);
observer.writeUInt32LE(process.arch === 'arm64' ? 0x0100000c : 0x01000007, 4);
observer.writeUInt32LE(2, 12);

function addHost(release: Record<string, unknown> = {}) {
  const files: Record<string, string> = {
    'bin/node': 'node', 'bin/host.mjs': 'host', 'release.json': JSON.stringify({
      version: VERSION, platform: 'darwin', arch: process.arch, region: CURRENT_CINDY_REGION, commit: 'a'.repeat(40), modules: '127', runId: '1', ...release,
    }),
  };
  const sums = Object.fromEntries(Object.entries(files).map(([name, content]) => [name, sha256(content)]));
  files['SHA256SUMS.json'] = JSON.stringify({ ...sums, [OBSERVER]: sha256(observer) });
  index = buildIndex(Object.fromEntries(Object.entries(files).map(([name, content]) => [`${HOST}/${name}`, content])));
  afterUnpacking((directory) => {
    fs.mkdirSync(path.dirname(path.join(directory, HOST, OBSERVER)), { recursive: true });
    fs.writeFileSync(path.join(directory, HOST, OBSERVER), observer, { mode: 0o755 });
    fs.chmodSync(path.join(directory, HOST, 'bin/node'), 0o755);
  });
}

const onTotal = vi.fn();
const download = vi.fn();
const downloaded = () => download.mock.calls.map(([part]) => (part as UpdatePart).file);
const partOf = (relative: string) => index.files.find((file) => file.path === relative)!.part.file;

function stage() {
  return service.stageUpdateParts({
    parts: parts()!, fullSize: 1_000_000, updatesDirectory: path.join(root, 'updates'), installedApp, version: VERSION,
    needsManagedHost, download, onTotal, onVerifying: vi.fn(),
  });
}

function write(relative: string, content: string, mode = 0o644) {
  const file = path.join(installedApp, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, { mode });
}

const packageFile = () => path.join(root, 'updates', `${base}.zip`);
const prepared = (relative = '') => path.join(root, 'updates', base, relative);
const read = (relative: string) => fs.readFileSync(prepared(`Cindy.app/${relative}`), 'utf8');

beforeEach(() => {
  base = `cindy-1.2.4-test${++testCount}-parts`;
  vi.clearAllMocks();
  threads.started = [];
  threads.onStart = undefined;
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-update-parts-')));
  installedApp = path.join(root, 'Installed/Cindy.app');
  served = new Map();
  index = buildIndex();
  archiveSummary = '3 files, 300 bytes uncompressed, 200 bytes compressed:  33.3%\n';
  needsManagedHost = false;
  write('Contents/Info.plist', plist('1.2.3'));
  write(MAIN, 'HEAD-1same codesignature one is longer', 0o755);
  write(ASAR, 'old application code');
  download.mockReset().mockImplementation(async (part: UpdatePart, targetPath: string) => {
    if (part.file.endsWith('.json')) fs.writeFileSync(targetPath, JSON.stringify(index));
    else fs.writeFileSync(targetPath, served.get(part.file)!);
  });
  failTool('nothing', new Error());
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('stageUpdateParts', () => {
  it('compares and composes away from the main thread', async () => {
    const reads = vi.spyOn(fs, 'createReadStream');
    const writes = vi.spyOn(fs, 'createWriteStream');
    await expect(stage()).resolves.toBeDefined();
    expect(threads.started).toEqual([{ task: 'compare', stopped: true }, { task: 'compose', stopped: true }]);
    expect([reads.mock.calls, writes.mock.calls]).toEqual([[], []]);
  });

  it.each(['compare', 'compose', 'verify-host'])('gives up on the small update when the %s thread stops early', async (task) => {
    addHost();
    threads.onStart = (started, stop) => { if (started === task) stop(); };
    await expect(stage()).resolves.toBeUndefined();
    expect(threads.started.at(-1)).toEqual({ task, stopped: true });
    expect(fs.existsSync(prepared())).toBe(false);
  });

  it('keeps the error code of the thread, which tells a full disk from an unusable update', async () => {
    const edgesFile = path.join(root, 'missing');
    await expect(composeUpdateInThread({ app: root, installedApp, files: [], changed: [], edgesFile, downloads: root }, vi.fn()))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports a result only after the thread has stopped, so nothing is written while the folder is cleared', async () => {
    const edgesFile = path.join(root, 'edges');
    const compose = () => composeUpdateInThread({ app: root, installedApp, files: [], changed: [], edgesFile, downloads: root }, vi.fn());
    await compose().catch(() => expect(threads.started.at(-1)).toEqual({ task: 'compose', stopped: true }));
    fs.writeFileSync(edgesFile, '');
    await compose().then(() => expect(threads.started.at(-1)).toEqual({ task: 'compose', stopped: true }));
    expect(threads.started).toHaveLength(2);
  });

  it('stops composing before it clears up when a missing part cannot be downloaded', async () => {
    const serveFile = download.getMockImplementation()!;
    download.mockImplementation(async (part: UpdatePart, targetPath: string) => {
      if (part.file === partOf(MAIN)) throw new DownloadError('NETWORK', 'offline');
      await serveFile(part, targetPath);
      if (part.file === partOf(ASAR)) write(MAIN, 'HEAD-1changed after the comparison', 0o755);
    });
    await expect(stage()).rejects.toMatchObject({ code: 'NETWORK' });
    expect(threads.started.at(-1)).toEqual({ task: 'compose', stopped: true });
    expect(fs.existsSync(prepared('composing'))).toBe(false);
    expect(fs.existsSync(prepared(`downloads/${partOf(ASAR)}`))).toBe(true);
  });

  it('reuses installed code, downloads only what changed and never touches the installed app', async () => {
    const installed = () => [MAIN, ASAR, 'Contents/Info.plist'].map((relative) => {
      const { ino, mode, mtimeNs, ctimeNs } = fs.statSync(path.join(installedApp, relative), { bigint: true });
      return [ino, mode, mtimeNs, ctimeNs, fs.readFileSync(path.join(installedApp, relative), 'utf8')];
    });
    const before = installed();
    const result = await stage();

    expect(downloaded()).toEqual([`${base}.json`, index.package.file, partOf(ASAR)]);
    const total = 500 + index.package.size + index.files[1]!.part.size;
    expect(onTotal.mock.calls).toEqual([[total]]);
    expect(result).toEqual({ path: packageFile(), sha256: index.package.sha256, size: total });
    expect(read(MAIN)).toBe('HEAD-2same codesignature two');
    expect(read(ASAR)).toBe('new application code');
    expect(read('Contents/Info.plist')).toBe(plist(VERSION));
    if (process.platform !== 'win32') expect(fs.statSync(prepared(`Cindy.app/${MAIN}`)).mode & 0o777).toBe(0o755);
    expect(runTool.mock.calls.filter(([command]) => command === '/usr/bin/codesign')).toEqual([
      ['/usr/bin/codesign', ['-dv', installedApp]],
      ['/usr/bin/codesign', ['--verify', '--deep', '--strict', '-R',
        '=anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"', prepared('composing/Cindy.app')]],
    ]);
    expect(threads.started.map(({ task }) => task)).toEqual(['compare', 'compose']);
    expect(fs.readdirSync(prepared())).toEqual(['Cindy.app']);
    expect(service.updatePackageExists(packageFile())).toBe(true);
    expect(installed()).toEqual(before);
  });

  it.runIf(process.platform !== 'win32')('checks the Host files of the finished app before it can be installed', async () => {
    addHost();
    await expect(stage()).resolves.toBeDefined();
    expect(threads.started.at(-1)).toEqual({ task: 'verify-host', stopped: true });
    expect(fs.existsSync(prepared('Cindy.app/Contents/Resources/cindy-host/bin/node'))).toBe(true);
  });

  it.runIf(process.platform !== 'win32').each([
    ['was changed', () => { addHost(); afterUnpacking((directory) => fs.writeFileSync(path.join(directory, HOST, 'bin/node'), 'other')); }],
    ['is missing', () => { addHost(); afterUnpacking((directory) => fs.rmSync(path.join(directory, HOST, 'bin/host.mjs'))); }],
    ['was added', () => { addHost(); afterUnpacking((directory) => fs.writeFileSync(path.join(directory, HOST, 'bin/extra'), '')); }],
    ['is for another region', () => addHost({ region: 'elsewhere' })],
    ['is for another version', () => addHost({ version: '1.2.5' })],
  ])('gives up on the small update when a Host file %s', async (_name, breakIt) => {
    breakIt();
    await expect(stage()).resolves.toBeUndefined();
    expect(threads.started.at(-1)).toEqual({ task: 'verify-host', stopped: true });
    expect(fs.existsSync(prepared())).toBe(false);
  });

  it('downloads the part when the installed file does not match', async () => {
    write(MAIN, 'HEAD-1changed!!signature one', 0o755);
    await expect(stage()).resolves.toBeDefined();
    expect(downloaded()).toContain(partOf(MAIN));
    expect(read(MAIN)).toBe('HEAD-2same codesignature two');
  });

  it('downloads the part when the rebuilt file does not match', async () => {
    const serveFile = download.getMockImplementation()!;
    download.mockImplementation(async (part: UpdatePart, targetPath: string) => {
      await serveFile(part, targetPath);
      if (part.file === partOf(ASAR)) write(MAIN, 'HEAD-1changed after the comparison', 0o755);
    });
    await expect(stage()).resolves.toBeDefined();
    expect(downloaded().slice(-1)).toEqual([partOf(MAIN)]);
    expect(read(MAIN)).toBe('HEAD-2same codesignature two');
    expect(onTotal.mock.lastCall).toEqual([500 + [...served.values()].reduce((bytes, file) => bytes + file.length, 0)]);
  });

  it.each([
    ['a downloaded part does not match', () => { served.set(partOf(ASAR), gzipSync('bad application code')); }],
    ['a downloaded part is too long', () => { served.set(partOf(ASAR), gzipSync('new application code and more')); }],
    ['the finished app fails its signature check', () => failTool('--verify', new Error('rejected'))],
    ['a part is gone from the server', () => { download.mockRejectedValue(new DownloadError('HTTP_4XX', 'not found')); }],
    ['the index is for another version', () => { index.version = '1.2.5'; }],
    ['the index is for another chip', () => { index.arch = 'other'; }],
    ['a path leaves the app', () => { index.files[0]!.path = '../../outside'; }],
    ['the edges do not cover every file', () => { index.files[0]!.head += 1; }],
    ['the package holds too many files', () => { archiveSummary = '200001 files, 300 bytes uncompressed'; }],
    ['the package unpacks to too much', () => { archiveSummary = `3 files, ${4 * 1024 ** 3 + 1} bytes uncompressed`; }],
    ['the size of the package is unknown', () => { archiveSummary = 'Empty zipfile.'; }],
    ['the finished app is another app', () => { index = buildIndex({ 'Cindy.app/Contents/Info.plist': plist(VERSION, 'com.example.other') }); }],
    ['the finished app is another version', () => { index = buildIndex({ 'Cindy.app/Contents/Info.plist': plist('1.2.2') }); }],
    ['this computer needs the Host and it is missing', () => { needsManagedHost = true; }],
    ['it would not be a smaller download', () => { index.files[1]!.part.size = 1_000_000; }],
  ])('gives up on the small update when %s', async (_name, breakIt) => {
    breakIt();
    await expect(stage()).resolves.toBeUndefined();
    expect(fs.existsSync(packageFile())).toBe(false);
    expect(fs.existsSync(prepared())).toBe(false);
    expect(parts()).toBeUndefined();
  });

  it.runIf(process.platform !== 'win32').each([
    'Cindy.app', 'Cindy.app/Contents/MacOS', 'Cindy.app/Contents/Resources/extra', 'update-edges.bin',
  ])('refuses a package in which %s is a link to somewhere else', async (linked) => {
    const outside = path.join(root, 'outside');
    afterUnpacking((directory) => {
      const target = path.join(directory, linked);
      if (fs.existsSync(target)) fs.cpSync(target, outside, { recursive: true });
      else fs.mkdirSync(outside);
      fs.rmSync(target, { recursive: true, force: true });
      fs.symlinkSync(outside, target);
    });
    await expect(stage()).resolves.toBeUndefined();
    const written = fs.statSync(outside).isFile() ? [] : fs.readdirSync(outside, { recursive: true }).map(String);
    expect(written.filter((name) => /Cindy$|app\.asar$/.test(name))).toEqual([]);
    expect(runTool.mock.calls.some(([, args]) => args[0] === '--verify')).toBe(false);
  });

  it.runIf(process.platform !== 'win32')('keeps links that stay inside the app', async () => {
    afterUnpacking((directory) => fs.symlinkSync('../MacOS/Cindy', path.join(directory, 'Cindy.app/Contents/Resources/link')));
    await expect(stage()).resolves.toBeDefined();
    expect(read('Contents/Resources/link')).toBe('HEAD-2same codesignature two');
  });

  it('keeps finished downloads after a network failure and gives up after three', async () => {
    const serveFile = download.getMockImplementation()!;
    download.mockImplementation(async (part: UpdatePart, targetPath: string) => {
      if (part.file === partOf(ASAR)) throw new DownloadError('NETWORK', 'offline');
      return serveFile(part, targetPath);
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(parts()).toBeDefined();
      await expect(stage()).rejects.toMatchObject({ code: 'NETWORK' });
      expect(fs.existsSync(packageFile())).toBe(true);
      expect(fs.existsSync(prepared(`downloads/${base}.json`))).toBe(true);
    }
    expect(parts()).toBeUndefined();
  });

  it.each([
    ['a file write', () => Object.assign(new Error('write'), { code: 'ENOSPC' })],
    ['unpacking', () => Object.assign(new Error('ditto'), { code: 1, stderr: 'ditto: No space left on device' })],
  ])('reports a full disk during %s instead of starting the larger download', async (_name, failure) => {
    failTool('-x', failure());
    await expect(stage()).rejects.toMatchObject({ code: 'DISK' satisfies DownloadErrorCode });
    expect(fs.existsSync(prepared('composing'))).toBe(false);
    expect(parts()).toBeDefined();
  });
});

it.each([
  undefined,
  { file: 'parts/cindy-1.2.4-arm64-parts.zip', sha256: sha256('index'), size: 500 },
  { file: 'parts/cindy-1.2.4-arm64-parts.json', sha256: 'abc', size: 500 },
  { file: 'parts/cindy-1.2.4-arm64-parts.json', sha256: sha256('index'), size: 0 },
  ...['../', '/', 'a/../', 'a//', 'https://example.com/'].map((directory) => (
    { file: `${directory}cindy-1.2.4-arm64-parts.json`, sha256: sha256('index'), size: 500 })),
])('ignores unusable small update information %#', (value) => {
  expect(service.resolveUpdateParts({ file: 'full.zip', sha256: sha256('full'), size: 1_000_000, parts: value })).toBeUndefined();
});

describe('version 0.1.218 reading a manifest that lists parts', () => {
  interface PlatformAsset { file: string; sha256: string; size: number; managedHost?: true }
  interface Manifest { app: { version: string; hotfix?: PlatformAsset; installer?: PlatformAsset } }
  const log = { warn: vi.fn(), error: vi.fn() };
  const hostlessPackageHashes = new Set<string>();
  let requiresManagedHost = false;

  function resolveUpdateAsset(manifest: Manifest): PlatformAsset | undefined {
    const asset = resolveManifestAsset(manifest);
    if (!asset || !requiresManagedHost) return asset;
    if (asset.managedHost === true && !hostlessPackageHashes.has(asset.sha256.toLowerCase())) return asset;
    log.warn('ignoring update %s: this computer needs a package with the managed Host', asset.file);
    return undefined;
  }

  function resolveManifestAsset(manifest: Manifest): PlatformAsset | undefined {
    if (process.platform === 'linux') {
      const installer = manifest.app.installer;
      if (!installer?.file || !installer.sha256) return undefined;
      if (!installer.file.toLowerCase().endsWith('.deb')) {
        log.error('Linux installer is not a .deb, refusing in-app update: %s', installer.file);
        return undefined;
      }
      return installer;
    }
    return manifest.app.hotfix;
  }

  it.each([false, true])('downloads the full package when the computer needs the Host: %s', (needsHost) => {
    requiresManagedHost = needsHost;
    const full = { file: 'app/darwin-arm64/cindy-1.2.4.deb', sha256: sha256('full'), size: 1_000_000, managedHost: true as const };
    const asset = { ...full, parts: { file: 'parts/cindy-1.2.4-arm64-parts.json', sha256: sha256('index'), size: 500 } };
    const chosen = resolveUpdateAsset(JSON.parse(JSON.stringify({ app: { version: VERSION, hotfix: asset, installer: asset } })))!;
    expect([chosen.file, chosen.sha256, chosen.size]).toEqual([full.file, full.sha256, full.size]);
  });
});

const GIB = 1024 ** 3;
it.each([
  ['another app', () => { index.app = 'Other.app'; }],
  ['too many files', () => { index.files = Array.from({ length: 2_001 }, (_, i) => ({ ...index.files[1]!, path: `Contents/${i}` })); }],
  ['a file that is too large', () => { index.files[1]!.size = 2 * GIB + 1; }],
  ['files that are too large together', () => {
    index.files.push(...Array.from({ length: 4 }, (_, i) => ({ ...index.files[1]!, path: `Contents/${i}`, size: 2 * GIB })));
  }],
  ['edges that are too large together', () => { Object.assign(index.files[1]!, { size: GIB, tail: GIB / 16 }); }],
])('refuses an index with %s', (_name, change) => {
  const parse = () => parseUpdatePartsIndex(index, { version: VERSION, arch: process.arch, app: 'Cindy.app' });
  expect(parse().files).toHaveLength(2);
  change();
  expect(parse).toThrow('invalid_update_parts');
});

it('removes prepared apps that no longer belong to the current download', async () => {
  await stage();
  const updates = path.join(root, 'updates');
  fs.mkdirSync(path.join(updates, 'unrelated'));
  service.removeOldUpdateParts(updates, path.basename(packageFile()));
  expect(service.updatePackageExists(packageFile())).toBe(true);
  service.removeOldUpdateParts(updates, 'cindy-1.2.5-hotfix.zip');
  expect(service.updatePackageExists(packageFile())).toBe(false);
  await vi.waitFor(() => expect(fs.readdirSync(updates).sort()).toEqual([path.basename(packageFile()), 'unrelated']));
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userData: '',
  version: '2.1.358',
  archive: Buffer.alloc(0) as Buffer,
  sha256: '',
  announceManifest: undefined as ((manifest: unknown) => void) | undefined,
}));

vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('electron', () => ({
  app: { isPackaged: true, getPath: () => state.userData, getVersion: () => '2.0.0' },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({ isCindyPersonalRuntime: () => false }));
vi.mock('../../manifestService.js', () => ({
  getCachedManifest: () => ({ app: { version: '2.0.0' } }),
  fetchManifest: async () => ({ app: { version: '2.0.0' } }),
  onManifestFetched: (listener: (manifest: unknown) => void) => {
    state.announceManifest = listener;
    return () => { state.announceManifest = undefined; };
  },
  getBaseUrl: () => 'https://cdn.test',
  getPlatformKey: () => 'darwin-arm64',
}));
vi.mock('../manifest.js', () => ({
  getVendorAsset: (_manifest: unknown, field: string) => field === 'claudeCode' ? {
    version: state.version,
    file: `claude/${state.version}/runtime.gz`,
    size: state.archive.length,
    sha256: state.sha256,
  } : undefined,
  resolveVendorAssetUrl: () => `https://cdn.test/claude/${state.version}/runtime.gz`,
}));
vi.mock('../binary-version-probe.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../binary-version-probe.js')>()),
  probeBinaryVersion: async () => state.version,
}));
vi.mock('../dev-fallback.js', () => ({ findDevBinary: () => null }));

import * as binaries from '../index.js';
import { abortBinaryBackgroundUpdate, startBinaryBackgroundUpdates, stopBinaryBackgroundUpdates } from '../background-update.js';
import { selectInitialEngineRoot } from '../managed-root.js';
import { createManagedCliOperations, type ManagedCliOperationPorts } from '../managedCliOperationsCore.js';
import { configureDefaultDownloadRequest } from '../../downloader/transport.js';
import { download } from '../../downloader/index.js';

const originalPlatform = process.platform;
const kind = 'claude-code';
const binaryName = originalPlatform === 'win32' ? 'claude.exe' : 'claude';

function setArchive(content: Buffer): void {
  state.archive = content;
  state.sha256 = createHash('sha256').update(content).digest('hex');
}

function installRootEntries(): string[] {
  return fs.readdirSync(path.join(state.userData, kind), { recursive: true, encoding: 'utf8' })
    .map((entry) => entry.split(path.sep).join('/'))
    .filter((entry) => entry !== 'install.lock')
    .sort();
}

function serve(
  send: (controller: ReadableStreamDefaultController<Uint8Array>, bytes: Buffer, attempt: number) => void | Promise<void>,
  { etag = (): string => '"v1"', honorRange = true, rejectRange = 0 } = {},
): Array<string | null> {
  const ranges: Array<string | null> = [];
  configureDefaultDownloadRequest(async (_url, init) => {
    const range = new Headers(init.headers).get('range');
    ranges.push(range);
    if (range && rejectRange) return { response: new Response(null, { status: rejectRange }) };
    const attempt = ranges.length;
    const start = range && honorRange ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const bytes = state.archive.subarray(start);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        init.signal?.addEventListener('abort', () => {
          try { controller.error(new Error('aborted')); } catch { return; }
        }, { once: true });
      },
      pull(controller) { return send(controller, bytes, attempt); },
    }, { highWaterMark: 0 });
    return { response: new Response(body, {
      status: start ? 206 : 200,
      headers: {
        etag: etag(),
        'accept-ranges': 'bytes',
        'content-length': String(bytes.length),
        ...(start ? { 'content-range': `bytes ${start}-${state.archive.length - 1}/${state.archive.length}` } : {}),
      },
    }) };
  });
  return ranges;
}

function stallAfterHalf(onStall: () => void) {
  let sent = false;
  return (controller: ReadableStreamDefaultController<Uint8Array>, bytes: Buffer, attempt: number) => {
    if (attempt > 1) {
      controller.enqueue(new Uint8Array(bytes));
      controller.close();
      return;
    }
    if (sent) {
      onStall();
      return;
    }
    sent = true;
    controller.enqueue(new Uint8Array(bytes.subarray(0, Math.floor(bytes.length / 2))));
  };
}

async function settleWithTimers(work: Promise<unknown>): Promise<void> {
  let settled = false;
  void work.finally(() => { settled = true; });
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(5_000);
  }
}

async function announceBackgroundUpdate(): Promise<void> {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  startBinaryBackgroundUpdates();
  state.announceManifest!({ app: { version: '2.0.0' } });
  await vi.advanceTimersByTimeAsync(10_001);
  vi.useRealTimers();
}

function createOperations(overrides: Partial<ManagedCliOperationPorts> = {}) {
  return createManagedCliOperations({
    isEnvDisabled: binaries.isManagedCliEnvDisabled,
    isDisabled: binaries.isManagedCliDisabled,
    setDisabled: binaries.setManagedCliDisabled,
    hasResidualFiles: binaries.hasResidualManagedCliFiles,
    install: binaries.installManagedCli,
    uninstall: binaries.uninstallManagedCli,
    abortBackgroundUpdate: abortBinaryBackgroundUpdate,
    stopRuntime: async () => undefined,
    clearVersionCache: () => undefined,
    notifyChanged: async () => undefined,
    ...overrides,
  });
}

describe('reinstalling a managed CLI over a slow connection', () => {
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-cli-reinstall-'));
    state.version = '2.1.358';
    setArchive(gzipSync(randomBytes(2 * 1024 * 1024)));
    selectInitialEngineRoot('');
  });

  afterEach(async () => {
    stopBinaryBackgroundUpdates();
    await binaries.abortManagedCliOperations(kind);
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    fs.rmSync(state.userData, { recursive: true, force: true });
  });

  it('finishes a download that keeps progressing for longer than three minutes', async () => {
    const operations = createOperations();
    await operations.run(kind, 'uninstall');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(new DOMException('timed out', 'TimeoutError')), ms);
      return controller.signal;
    });
    const chunk = Math.ceil(state.archive.length / 12);
    let offset = 0;
    let elapsedMs = 0;
    const ranges = serve((controller, bytes) => {
      vi.advanceTimersByTime(20_000);
      elapsedMs += 20_000;
      controller.enqueue(new Uint8Array(bytes.subarray(offset, offset += chunk)));
      if (offset >= bytes.length) controller.close();
    });

    await expect(operations.run(kind, 'install')).resolves.toMatchObject({ disabled: false });

    expect(elapsedMs).toBeGreaterThan(180_000);
    expect(ranges).toEqual([null]);
    expect(binaries.getReadyBinaryPath(kind)).toBeTruthy();
  });

  it('continues from the bytes already downloaded after an interruption', async () => {
    const interruption = new AbortController();
    const ranges = serve(stallAfterHalf(() => interruption.abort()));

    await binaries.uninstallManagedCli(kind);
    expect(await binaries.installManagedCli(kind, interruption.signal)).toMatchObject({ ready: false, error: 'ABORTED' });
    expect(binaries.isManagedCliDisabled(kind)).toBe(true);
    expect(binaries.getCachedBinaryStatus(kind)).toEqual({ binaryReady: false });

    expect((await binaries.installManagedCli(kind)).ready).toBe(true);
    expect(ranges).toEqual([null, `bytes=${Math.floor(state.archive.length / 2)}-`]);
    expect(installRootEntries()).toEqual(['2.1.358', '2.1.358/.verified', `2.1.358/${binaryName}`]);
  });

  it('starts over instead of appending when the published file changed since the interruption', async () => {
    const interruption = new AbortController();
    let etag = '"v1"';
    const ranges = serve(stallAfterHalf(() => interruption.abort()), { etag: () => etag, honorRange: false });

    await binaries.installManagedCli(kind, interruption.signal);
    etag = '"v2"';

    expect((await binaries.installManagedCli(kind)).ready).toBe(true);
    expect(ranges[1]).toMatch(/^bytes=/);
  });

  it('discards a damaged partial download so the next attempt starts clean', async () => {
    const interruption = new AbortController();
    const ranges = serve(stallAfterHalf(() => interruption.abort()));
    await binaries.installManagedCli(kind, interruption.signal);
    const part = installRootEntries().find((entry) => entry.endsWith('.part'))!;
    const partFile = path.join(state.userData, kind, part);
    fs.writeFileSync(partFile, Buffer.alloc(fs.statSync(partFile).size));

    expect(await binaries.installManagedCli(kind)).toMatchObject({ ready: false, error: 'CHECKSUM' });
    expect(installRootEntries()).toEqual([]);

    expect((await binaries.installManagedCli(kind)).ready).toBe(true);
    expect(ranges[2]).toBeNull();
  });

  it.each([[403, 'HTTP_4XX'], [502, 'HTTP_5XX']])('downloads from the beginning after the server keeps answering %i to a resumed download', async (status, error) => {
    const interruption = new AbortController();
    const ranges = serve(stallAfterHalf(() => interruption.abort()), { rejectRange: status });
    await binaries.installManagedCli(kind, interruption.signal);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const refused = binaries.installManagedCli(kind);
    await settleWithTimers(refused);
    vi.useRealTimers();

    expect(await refused).toMatchObject({ ready: false, error });
    expect(ranges.at(-1)).toMatch(/^bytes=/);
    expect((await binaries.installManagedCli(kind)).ready).toBe(true);
    expect(ranges.at(-1)).toBeNull();
  });

  it.each([
    { etag: '"v1"\nx', lastModified: null },
    { etag: null, lastModified: 'Wed, 30 Dec 2026\r\nx' },
    { etag: '"\u7248"', lastModified: null },
  ])('starts over when the saved resume record cannot be sent to the server: %j', async (validators) => {
    const interruption = new AbortController();
    const ranges = serve(stallAfterHalf(() => interruption.abort()));
    await binaries.installManagedCli(kind, interruption.signal);
    const metaFile = path.join(state.userData, kind, installRootEntries().find((entry) => entry.endsWith('.meta.json'))!);
    fs.writeFileSync(metaFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(metaFile, 'utf8')), ...validators }));

    expect((await binaries.installManagedCli(kind)).ready).toBe(true);
    expect(ranges).toEqual([null, null]);
  });

  it('removes everything when the downloaded archive cannot be extracted', async () => {
    setArchive(randomBytes(1024));
    serve((controller, bytes) => { controller.enqueue(new Uint8Array(bytes)); controller.close(); });

    expect((await binaries.installManagedCli(kind)).ready).toBe(false);
    expect(installRootEntries()).toEqual([]);
  });

  it('keeps only the current version when an interrupted download is superseded', async () => {
    for (const version of ['2.1.358', '2.1.359']) {
      state.version = version;
      const interruption = new AbortController();
      serve(stallAfterHalf(() => interruption.abort()));
      await binaries.installManagedCli(kind, interruption.signal);
    }

    expect(installRootEntries().filter((entry) => entry.includes('.gz'))).toEqual([
      `2.1.359/${binaryName}.gz.meta.json`,
      `2.1.359/${binaryName}.gz.part`,
    ]);
  });

  it('lets an uninstall stop an unfinished install and remove what it downloaded', async () => {
    const operations = createOperations();
    let stalled!: () => void;
    const stall = new Promise<void>((resolve) => { stalled = resolve; });
    serve(stallAfterHalf(() => stalled()));
    const install = operations.run(kind, 'install');
    const installFailure = expect(install).rejects.toMatchObject({ message: expect.stringContaining('managed cli install failed') });
    await stall;
    await expect(operations.run(kind, 'install')).rejects.toThrow('already in progress');

    await expect(operations.run(kind, 'uninstall')).resolves.toMatchObject({ disabled: true, hasResidualFiles: false });
    await installFailure;
    expect(binaries.isManagedCliDisabled(kind)).toBe(true);
    expect(fs.existsSync(path.join(state.userData, kind))).toBe(false);
  });

  it('lets another download finish while a reinstall is still downloading', async () => {
    let stalled!: () => void;
    const stall = new Promise<void>((resolve) => { stalled = resolve; });
    serve(stallAfterHalf(() => stalled()));
    const install = binaries.installManagedCli(kind);
    await stall;

    const target = path.join(state.userData, 'app-update');
    await expect(download({ url: 'https://cdn.test/app', targetPath: target, sha256: state.sha256 })).resolves.toBeTruthy();
    expect(fs.existsSync(target)).toBe(true);

    await binaries.abortManagedCliOperations(kind);
    expect((await install).ready).toBe(false);
  });

  it('keeps background updates away from an engine that is being reinstalled', async () => {
    let stalled!: () => void;
    const stall = new Promise<void>((resolve) => { stalled = resolve; });
    const ranges = serve(stallAfterHalf(() => stalled()));
    const install = binaries.installManagedCli(kind);
    await stall;
    await expect(binaries.prepare(kind)).resolves.toMatchObject({ ready: false, error: 'install_busy' });
    await announceBackgroundUpdate();
    await abortBinaryBackgroundUpdate(kind);
    expect(ranges).toHaveLength(1);

    await binaries.abortManagedCliOperations(kind);
    expect((await install).ready).toBe(false);
  });

  it('takes over from a background download that started before the reinstall', async () => {
    let stalled!: () => void;
    const stall = new Promise<void>((resolve) => { stalled = resolve; });
    const ranges = serve(stallAfterHalf(() => stalled()));
    const background = binaries.prepare(kind, { broadcastProgress: false });
    await stall;

    expect((await binaries.installManagedCli(kind)).ready).toBe(true);
    expect((await background).ready).toBe(false);
    expect(ranges).toEqual([null, expect.stringMatching(/^bytes=/)]);
  });

  it('refuses to clean up leftovers while the engine is being reinstalled or is already back', async () => {
    const operations = createOperations();
    let release!: () => void;
    let stalled!: () => void;
    const stall = new Promise<void>((resolve) => { stalled = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    let sent = 0;
    serve((controller, bytes) => {
      if (sent++ === 0) { controller.enqueue(new Uint8Array(bytes.subarray(0, 1024))); return undefined; }
      stalled();
      return released.then(() => { controller.enqueue(new Uint8Array(bytes.subarray(1024))); controller.close(); });
    });
    binaries.setManagedCliDisabled(kind, true);
    const install = operations.run(kind, 'install');
    await stall;

    await expect(operations.run(kind, 'cleanup')).rejects.toThrow('PRECONDITION_FAILED');
    release();
    await expect(install).resolves.toMatchObject({ disabled: false });
    await expect(operations.run(kind, 'cleanup')).rejects.toThrow('PRECONDITION_FAILED');
    expect(binaries.getReadyBinaryPath(kind)).toBeTruthy();
  });

  it('cleans up what an unfinished reinstall left behind', async () => {
    const operations = createOperations();
    binaries.setManagedCliDisabled(kind, true);
    const interruption = new AbortController();
    serve(stallAfterHalf(() => interruption.abort()));
    await binaries.installManagedCli(kind, interruption.signal);
    expect(binaries.hasResidualManagedCliFiles(kind)).toBe(true);

    await expect(operations.run(kind, 'cleanup')).resolves.toMatchObject({ disabled: true, hasResidualFiles: false });
  });

  it('leaves the running install untouched when an uninstall cannot save its state', async () => {
    let failWrites = false;
    const operations = createOperations({
      setDisabled: (target, disabled) => {
        if (failWrites) throw Object.assign(new Error('ENOSPC: /private/path'), { code: 'ENOSPC' });
        binaries.setManagedCliDisabled(target, disabled);
      },
    });
    let release!: () => void;
    let stalled!: () => void;
    const stall = new Promise<void>((resolve) => { stalled = resolve; });
    const released = new Promise<void>((resolve) => { release = resolve; });
    serve((controller, bytes) => {
      stalled();
      return released.then(() => { controller.enqueue(new Uint8Array(bytes)); controller.close(); });
    });
    const install = operations.run(kind, 'install');
    await stall;
    failWrites = true;

    await expect(operations.run(kind, 'uninstall')).rejects.toThrow('managed cli state could not be saved');
    await expect(operations.run(kind, 'install')).rejects.toThrow('already in progress');
    release();
    await expect(install).resolves.toMatchObject({ disabled: false });
    expect(binaries.getReadyBinaryPath(kind)).toBeTruthy();
  });

  it('still knows the installed engine when saving the disabled state fails', async () => {
    serve((controller, bytes) => { controller.enqueue(new Uint8Array(bytes)); controller.close(); });
    await binaries.installManagedCli(kind);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('EACCES'); });
    expect(() => binaries.setManagedCliDisabled(kind, true)).toThrow('EACCES');
    rename.mockRestore();
    expect(binaries.getReadyBinaryPath(kind)).toBeTruthy();
  });

  it('does not report an install as successful once an uninstall has replaced it', async () => {
    let releaseNotification!: () => void;
    let notified!: () => void;
    const notification = new Promise<void>((resolve) => { releaseNotification = resolve; });
    const installed = new Promise<void>((resolve) => { notified = resolve; });
    let notifications = 0;
    const operations = createOperations({
      notifyChanged: async () => {
        if (++notifications > 1) return;
        notified();
        await notification;
      },
    });
    serve((controller, bytes) => { controller.enqueue(new Uint8Array(bytes)); controller.close(); });
    const lateInstall = expect(operations.run(kind, 'install')).rejects.toThrow('interrupted by uninstall');
    await installed;

    await expect(operations.run(kind, 'uninstall')).resolves.toMatchObject({ disabled: true });
    releaseNotification();
    await lateInstall;
    expect(binaries.getReadyBinaryPath(kind)).toBeUndefined();
  });
});

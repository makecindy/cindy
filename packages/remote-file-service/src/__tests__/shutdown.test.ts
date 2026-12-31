import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { existsSync, promises as fsPromises, watch } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, type Readable, type Writable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as esbuild from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { encodeNdjsonFrame, NdjsonLineDecoder } from '../codec.js';
import { isFsRpcResponse, type FsRpcFrame } from '../protocol.js';
import { runFileService } from '../server.js';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function createFakeRg(dir: string, markerDir: string): Promise<string> {
  const scriptPath = path.join(dir, 'fake-rg.mjs');
  const body = [
    `import { writeFileSync } from 'node:fs';`,
    `import path from 'node:path';`,
    `const isList = process.argv.includes('--files');`,
    `const prefix = isList ? 'list' : 'search';`,
    `writeFileSync(path.join(${JSON.stringify(markerDir)}, prefix + '-' + process.pid + '.pid'), String(process.pid), 'utf8');`,
    `if (!isList) {`,
    `  process.stdout.write(JSON.stringify({ type: 'match', data: { path: { text: 'a.txt' }, lines: { text: 'hit\\n' }, line_number: 1, submatches: [{ match: { text: 'hit' }, start: 0, end: 3 }] } }) + '\\n');`,
    `}`,
    `setInterval(() => {}, 60000);`,
  ].join('\n');
  if (process.platform === 'win32') {
    await writeFile(scriptPath, body, 'utf8');
    const cmdPath = path.join(dir, 'fake-rg.cmd');
    await writeFile(cmdPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`, 'utf8');
    return cmdPath;
  }
  await writeFile(scriptPath, `#!${process.execPath}\n${body}\n`, 'utf8');
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

async function waitForFilePrefix(dir: string, prefix: string): Promise<string> {
  const existing = (await readdir(dir)).find((name) => name.startsWith(prefix));
  if (existing) return path.join(dir, existing);
  return new Promise((resolve, reject) => {
    const watcher = watch(dir, async () => {
      try {
        const names = await readdir(dir);
        const found = names.find((name) => name.startsWith(prefix));
        if (found) {
          watcher.close();
          resolve(path.join(dir, found));
        }
      } catch (err) {
        watcher.close();
        reject(err);
      }
    });
    watcher.on('error', (err) => {
      watcher.close();
      reject(err);
    });
    void readdir(dir).then((names) => {
      const found = names.find((name) => name.startsWith(prefix));
      if (found) {
        watcher.close();
        resolve(path.join(dir, found));
      }
    });
  });
}

function createFrameReader(stream: Readable) {
  const decoder = new NdjsonLineDecoder();
  const frames: FsRpcFrame[] = [];
  const waiters: Array<{ pred: (f: FsRpcFrame) => boolean; resolve: (f: FsRpcFrame) => void }> = [];
  stream.on('data', (chunk: Buffer | string) => {
    for (const raw of decoder.push(chunk)) {
      const frame = raw as FsRpcFrame;
      frames.push(frame);
      for (let i = waiters.length - 1; i >= 0; i--) {
        if (waiters[i].pred(frame)) {
          const [hit] = waiters.splice(i, 1);
          hit.resolve(frame);
        }
      }
    }
  });
  return {
    frames,
    waitFor(pred: (f: FsRpcFrame) => boolean): Promise<FsRpcFrame> {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve) => {
        waiters.push({ pred, resolve });
      });
    },
  };
}

function waitForExit(
  child: ChildProcessByStdio<Writable, Readable, Readable>,
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
}

async function seedLargeTree(dir: string, dirs = 20, filesPerDir = 15): Promise<void> {
  await mkdir(dir, { recursive: true });
  for (let d = 0; d < dirs; d++) {
    const sub = path.join(dir, `dir-${d}`);
    await mkdir(sub, { recursive: true });
    const writes: Promise<void>[] = [];
    for (let f = 0; f < filesPerDir; f++) {
      writes.push(writeFile(path.join(sub, `file-${f}.txt`), `payload-${d}-${f}\n`, 'utf8'));
    }
    await Promise.all(writes);
  }
}

describe('remote-file-service disconnect shutdown', () => {
  let bundleDir = '';
  let bundlePath = '';
  let tmpDir = '';

  beforeAll(async () => {
    bundleDir = await mkdtemp(path.join(os.tmpdir(), 'rfs-shutdown-bundle-'));
    bundlePath = path.join(bundleDir, 'file-service.mjs');
    await esbuild.build({
      entryPoints: [path.join(PACKAGE_ROOT, 'src', 'bin', 'file-service.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'esm',
      outfile: bundlePath,
      external: [],
      legalComments: 'none',
    });
  });

  afterAll(async () => {
    await rm(bundleDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'rfs-shutdown-case-'));
    await writeFile(path.join(tmpDir, 'a.txt'), 'hit\n', 'utf8');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(tmpDir, { recursive: true, force: true });
  });

  // symlink-platform-skip: Windows cannot spawn a .cmd shim directly without a shell.
  it.skipIf(process.platform === 'win32').each(['stdin-end', 'stdin-destroy', 'sigterm'] as const)(
    'exits promptly without orphan rg when search, listAllFiles, and watch are active (%s)',
    async (mode) => {
      if (mode === 'sigterm' && process.platform === 'win32') return;
      const markerDir = path.join(tmpDir, 'markers');
      await mkdir(markerDir, { recursive: true });
      const rgPath = await createFakeRg(tmpDir, markerDir);

      const child = spawn(process.execPath, [bundlePath, '--rg', rgPath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const reader = createFrameReader(child.stdout);

      try {
        child.stdin.write(encodeNdjsonFrame({ id: 1, method: 'watchStart', params: { workdir: tmpDir } }));
        await reader.waitFor((f) => 'id' in f && f.id === 1);

        child.stdin.write(encodeNdjsonFrame({ id: 2, method: 'searchStart', params: { workdir: tmpDir, query: 'hit' } }));
        child.stdin.write(encodeNdjsonFrame({ id: 3, method: 'listAllFiles', params: { workdir: tmpDir } }));

        const [searchPidFile, listPidFile] = await Promise.all([
          waitForFilePrefix(markerDir, 'search-'),
          waitForFilePrefix(markerDir, 'list-'),
        ]);
        const searchPid = Number((await readFile(searchPidFile, 'utf8')).trim());
        const listPid = Number((await readFile(listPidFile, 'utf8')).trim());
        expect(isProcessAlive(searchPid)).toBe(true);
        expect(isProcessAlive(listPid)).toBe(true);

        const startedAt = Date.now();
        if (mode === 'stdin-end') {
          child.stdin.end();
        } else if (mode === 'stdin-destroy') {
          child.stdin.destroy();
        } else {
          child.kill('SIGTERM');
        }

        const exit = await waitForExit(child);
        const elapsedMs = Date.now() - startedAt;

        expect(exit.code).toBe(0);
        expect(elapsedMs).toBeLessThan(3000);
        expect(isProcessAlive(searchPid)).toBe(false);
        expect(isProcessAlive(listPid)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForExit(child);
        }
      }
    },
  );

  it.each(['end', 'destroy'] as const)(
    'aborts in-flight postSlackFile fetch signal and closes file handle on input %s',
    async (disconnectMode) => {
      const payloadFile = path.join(tmpDir, 'upload.bin');
      const payloadBytes = Buffer.alloc(1024 * 1024 + 64, 0x61);
      await writeFile(payloadFile, payloadBytes);

      const toServer = new PassThrough();
      const fromServer = new PassThrough();
      const reader = createFrameReader(fromServer);
      const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

      let openCount = 0;
      let closeCount = 0;
      const origOpen = fsPromises.open.bind(fsPromises);
      vi.spyOn(fsPromises, 'open').mockImplementation(async (...args) => {
        const handle = await origOpen(...args);
        openCount++;
        const origClose = handle.close.bind(handle);
        handle.close = async () => {
          closeCount++;
          return origClose();
        };
        return handle;
      });

      let fetchSignal: AbortSignal | undefined;
      let markFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        markFetchStarted = resolve;
      });

      vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        fetchSignal = init?.signal ?? undefined;
        markFetchStarted();
        return new Promise<Response>((_resolve, reject) => {
          if (fetchSignal?.aborted) {
            reject(new Error('aborted'));
            return;
          }
          fetchSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      });

      const serverDone = runFileService(toServer, fromServer, { logger: silent });

      toServer.write(
        encodeNdjsonFrame({
          id: 1,
          method: 'inspectSlackFile',
          params: { workdir: tmpDir, file: 'upload.bin' },
        }),
      );
      const inspectResp = (await reader.waitFor((f) => 'id' in f && f.id === 1)) as {
        id: number;
        ok: true;
        result: { length: number; revision: string };
      };
      expect(inspectResp.ok).toBe(true);

      toServer.write(
        encodeNdjsonFrame({
          id: 2,
          method: 'postSlackFile',
          params: {
            workdir: tmpDir,
            file: 'upload.bin',
            snapshot: inspectResp.result,
            url: 'https://files.slack.com/upload/disconnect-test',
          },
        }),
      );
      await fetchStarted;
      expect(fetchSignal?.aborted).toBe(false);
      expect(openCount).toBe(1);

      if (disconnectMode === 'end') {
        toServer.end();
      } else {
        toServer.destroy();
      }

      await serverDone;
      expect(fetchSignal?.aborted).toBe(true);
      expect(closeCount).toBe(openCount);
      expect((await readFile(payloadFile)).equals(payloadBytes)).toBe(true);
    },
  );

  it.each(['stdin-end', 'all-pipes-broken'] as const)(
    'finishes in-flight recursive deleteEntry cleanly without EPIPE crash (%s)',
    async (mode) => {
      const victim = path.join(tmpDir, 'large-victim');
      await seedLargeTree(victim, 25, 16);

      const child = spawn(process.execPath, [bundlePath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const reader = createFrameReader(child.stdout);

      try {
        child.stdin.write(encodeNdjsonFrame({ id: 1, method: 'watchStart', params: { workdir: tmpDir } }));
        await reader.waitFor((f) => 'id' in f && f.id === 1);

        let deleteWatcher: ReturnType<typeof watch> | undefined;
        const deleteStarted =
          mode === 'all-pipes-broken'
            ? new Promise<void>((resolve) => {
                deleteWatcher = watch(victim, () => {
                  deleteWatcher?.close();
                  resolve();
                });
                deleteWatcher.on('error', () => {
                  deleteWatcher?.close();
                  resolve();
                });
              })
            : Promise.resolve();

        child.stdin.write(
          encodeNdjsonFrame({ id: 2, method: 'deleteEntry', params: { workdir: tmpDir, relPath: 'large-victim' } }),
        );
        if (mode === 'stdin-end') {
          child.stdin.end();
        } else {
          await deleteStarted;
          deleteWatcher?.close();
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        }

        const exit = await waitForExit(child);
        expect(exit.code).toBe(0);
        expect(existsSync(victim)).toBe(false);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForExit(child);
        }
      }
    },
  );

  it.each(['stdin-end', 'all-pipes-broken', 'sigterm'] as const)(
    'finishes in-flight writeFile across delayed fsync without leaving .xdt-tmp (%s)',
    async (mode) => {
      if (mode === 'sigterm' && process.platform === 'win32') return;
      const targetFile = path.join(tmpDir, 'doc.txt');
      await writeFile(targetFile, 'old-content', 'utf8');
      const gateDir = path.join(tmpDir, 'sync-gate');
      await mkdir(gateDir, { recursive: true });
      const preloadPath = path.join(tmpDir, 'slow-sync-preload.mjs');
      await writeFile(
        preloadPath,
        [
          `import fs, { watch, writeFileSync } from 'node:fs';`,
          `import path from 'node:path';`,
          `const gateDir = ${JSON.stringify(gateDir)};`,
          `const origOpen = fs.promises.open.bind(fs.promises);`,
          `fs.promises.open = async function patchedOpen(target, ...rest) {`,
          `  const handle = await origOpen(target, ...rest);`,
          `  if (String(target).endsWith('.xdt-tmp')) {`,
          `    const origSync = handle.sync.bind(handle);`,
          `    handle.sync = async () => {`,
          `      writeFileSync(path.join(gateDir, 'sync-entered'), '1', 'utf8');`,
          `      await new Promise((resolve) => {`,
          `        if (fs.existsSync(path.join(gateDir, 'release-sync'))) { resolve(); return; }`,
          `        const w = watch(gateDir, () => {`,
          `          if (fs.existsSync(path.join(gateDir, 'release-sync'))) { w.close(); resolve(); }`,
          `        });`,
          `        w.on('error', () => { w.close(); resolve(); });`,
          `        if (fs.existsSync(path.join(gateDir, 'release-sync'))) { w.close(); resolve(); }`,
          `      });`,
          `      return origSync();`,
          `    };`,
          `  }`,
          `  return handle;`,
          `};`,
        ].join('\n'),
        'utf8',
      );

      const child = spawn(process.execPath, ['--import', pathToFileURL(preloadPath).href, bundlePath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const reader = createFrameReader(child.stdout);

      try {
        child.stdin.write(encodeNdjsonFrame({ id: 1, method: 'watchStart', params: { workdir: tmpDir } }));
        await reader.waitFor((f) => 'id' in f && f.id === 1);

        child.stdin.write(
          encodeNdjsonFrame({
            id: 2,
            method: 'writeFile',
            params: { workdir: tmpDir, relPath: 'doc.txt', content: 'new-content-after-sync' },
          }),
        );
        await waitForFilePrefix(gateDir, 'sync-entered');

        if (mode === 'stdin-end') {
          child.stdin.end();
        } else if (mode === 'all-pipes-broken') {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        } else {
          child.kill('SIGTERM');
        }

        await writeFile(path.join(gateDir, 'release-sync'), '1', 'utf8');

        const exit = await waitForExit(child);
        expect(exit.code).toBe(0);
        expect(await readFile(targetFile, 'utf8')).toBe('new-content-after-sync');
        const tmpLeftovers = (await readdir(tmpDir)).filter((name) => name.includes('.xdt-tmp'));
        expect(tmpLeftovers).toEqual([]);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForExit(child);
        }
      }
    },
  );

  it.skipIf(process.platform === 'win32').each([
    ['SIGTERM', 'SIGTERM'],
    ['SIGINT', 'SIGINT'],
    ['SIGTERM', 'SIGINT'],
    ['SIGINT', 'SIGTERM'],
  ] as const)(
    '%s then %s ends the process by the second signal while a write is stuck (POSIX signals only)',
    async (first, second) => {
      const targetFile = path.join(tmpDir, 'doc.txt');
      await writeFile(targetFile, 'old-content', 'utf8');
      const gateDir = path.join(tmpDir, 'signal-gate');
      await mkdir(gateDir, { recursive: true });
      const preloadPath = path.join(tmpDir, 'slow-sync-signal-preload.mjs');
      await writeFile(
        preloadPath,
        [
          `import fs, { watch, writeFileSync } from 'node:fs';`,
          `import path from 'node:path';`,
          `const gateDir = ${JSON.stringify(gateDir)};`,
          `const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];`,
          `const mark = (name) => {`,
          `  for (const s of signals) process.removeListener(s, mark);`,
          `  process.nextTick(() => writeFileSync(path.join(gateDir, 'signal-' + name), '1', 'utf8'));`,
          `};`,
          `for (const s of signals) process.on(s, mark);`,
          `const origOpen = fs.promises.open.bind(fs.promises);`,
          `fs.promises.open = async function patchedOpen(target, ...rest) {`,
          `  const handle = await origOpen(target, ...rest);`,
          `  if (String(target).endsWith('.xdt-tmp')) {`,
          `    const origSync = handle.sync.bind(handle);`,
          `    handle.sync = async () => {`,
          `      writeFileSync(path.join(gateDir, 'sync-entered'), '1', 'utf8');`,
          `      await new Promise((resolve) => {`,
          `        if (fs.existsSync(path.join(gateDir, 'release-sync'))) { resolve(); return; }`,
          `        const w = watch(gateDir, () => {`,
          `          if (fs.existsSync(path.join(gateDir, 'release-sync'))) { w.close(); resolve(); }`,
          `        });`,
          `        w.on('error', () => { w.close(); resolve(); });`,
          `        if (fs.existsSync(path.join(gateDir, 'release-sync'))) { w.close(); resolve(); }`,
          `      });`,
          `      return origSync();`,
          `    };`,
          `  }`,
          `  return handle;`,
          `};`,
        ].join('\n'),
        'utf8',
      );

      const child = spawn(process.execPath, ['--import', pathToFileURL(preloadPath).href, bundlePath], {
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      try {
        child.stdin.write(
          encodeNdjsonFrame({
            id: 1,
            method: 'writeFile',
            params: { workdir: tmpDir, relPath: 'doc.txt', content: 'new-content-after-sync' },
          }),
        );
        await waitForFilePrefix(gateDir, 'sync-entered');
        child.kill(first);
        await waitForFilePrefix(gateDir, `signal-${first}`);
        const startedAt = Date.now();
        child.kill(second);
        const exit = await waitForExit(child);
        expect(exit).toEqual({ code: null, signal: second });
        expect(Date.now() - startedAt).toBeLessThan(3000);
        expect(await readFile(targetFile, 'utf8')).toBe('old-content');
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await waitForExit(child);
        }
      }
    },
  );

  it('delivers all replies for pipelined requests followed immediately by stdin end', async () => {
    await writeFile(path.join(tmpDir, 'p1.txt'), 'init-1', 'utf8');
    await writeFile(path.join(tmpDir, 'p2.txt'), 'init-2', 'utf8');

    const child = spawn(process.execPath, [bundlePath], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const reader = createFrameReader(child.stdout);

    try {
      child.stdin.write(
        encodeNdjsonFrame({ id: 1, method: 'writeFile', params: { workdir: tmpDir, relPath: 'p1.txt', content: 'one' } }) +
        encodeNdjsonFrame({ id: 2, method: 'writeFile', params: { workdir: tmpDir, relPath: 'p2.txt', content: 'two' } }) +
        encodeNdjsonFrame({ id: 3, method: 'readFile', params: { workdir: tmpDir, relPath: 'a.txt' } }),
      );
      child.stdin.end();

      const exit = await waitForExit(child);
      expect(exit.code).toBe(0);

      const responses = reader.frames.filter(isFsRpcResponse);
      expect(responses.map((r) => r.id).sort((a, b) => a - b)).toEqual([1, 2, 3]);
      expect(responses.every((r) => r.ok)).toBe(true);
      expect(await readFile(path.join(tmpDir, 'p1.txt'), 'utf8')).toBe('one');
      expect(await readFile(path.join(tmpDir, 'p2.txt'), 'utf8')).toBe('two');
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await waitForExit(child);
      }
    }
  });

  it('logs input stream errors and cleans up external signal listener on normal close', async () => {
    const toServer = new PassThrough();
    const fromServer = new PassThrough();
    const errors: string[] = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: (...args: unknown[]) => errors.push(args.map(String).join(' ')),
    };
    const controller = new AbortController();

    const serverDone = runFileService(toServer, fromServer, {
      logger,
      signal: controller.signal,
    });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);

    toServer.emit('error', new Error('simulated pipe error'));
    await serverDone;

    expect(errors.some((line) => line.includes('input stream error'))).toBe(true);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

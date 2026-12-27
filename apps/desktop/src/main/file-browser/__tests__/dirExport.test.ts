import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => os.tmpdir() } }));
vi.mock('../../device-link/index.js', () => ({ remoteInvoke: vi.fn() }));
vi.mock('../../device-link/filePeer.js', () => ({ tryUploadPeerAttachment: vi.fn() }));
vi.mock('../../device-link/mediaTransfer.desktop.js', () => ({
  MAX_MEDIA_BYTES: 2 ** 31,
  removeRemote: vi.fn(),
  uploadLocalFile: vi.fn(),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import {
  __dirExportTesting,
  getDirExportStatus,
  startDirExport,
  type DirExportDeps,
} from '../dir-export';

let tmp: string;
beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'dir-export-test-'));
});
afterEach(async () => {
  await fsp.rm(tmp, { recursive: true, force: true });
});

async function waitTerminal(id: string) {
  const job = __dirExportTesting.jobs.get(id);
  if (!job?.settled) throw new Error(`missing export completion: ${id}`);
  await job.settled;
  const status = getDirExportStatus(id);
  if (!status) throw new Error(`missing export status: ${id}`);
  return status;
}

function makeDeps(overrides: Partial<DirExportDeps> = {}): DirExportDeps & { temps: string } {
  const temps = path.join(tmp, 'temp');
  return {
    temps,
    tempRoot: () => temps,
    maxPartBytes: 4096,
    removeRemote: vi.fn(),
    sendPart: vi.fn(async (_controller, file: string, onProgress) => {
      const size = (await fsp.stat(file)).size;
      onProgress(size);
      return { ref: `ref-${size}`, size, sha256: 'a'.repeat(64), ossKey: `key-${size}` };
    }),
    ...overrides,
  };
}

describe('startDirExport', () => {
  it('打包后按分段推送给控制端,终态带回分段引用并清掉临时目录', async () => {
    const dir = path.join(tmp, 'src');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'big.bin'), Buffer.alloc(10_000, 7));
    const deps = makeDeps();
    await fsp.mkdir(deps.temps);

    const status = await waitTerminal(startDirExport(dir, 'ctrl-1', deps));

    expect(status.state).toBe('done');
    expect(status.total).toBeGreaterThan(10_000);
    expect(status.sent).toBe(status.total);
    expect(status.file).toMatchObject({ size: status.total });
    expect((status.file as { parts: unknown[] }).parts.length).toBeGreaterThan(1);
    expect(status.parts).toEqual((status.file as { parts: unknown[] }).parts);
    expect(deps.sendPart).toHaveBeenCalledWith(
      'ctrl-1',
      expect.any(String),
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
    );
    expect(deps.removeRemote).not.toHaveBeenCalled();
    expect(await fsp.readdir(deps.temps)).toEqual([]);
  });

  it('推送失败:终态 error,已传的 OSS 对象被清理,临时目录被删', async () => {
    const dir = path.join(tmp, 'src');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'big.bin'), Buffer.alloc(10_000, 7));
    let calls = 0;
    const deps = makeDeps({
      sendPart: vi.fn(async (_c, file: string) => {
        if (++calls === 2) throw new Error('relay down');
        const size = (await fsp.stat(file)).size;
        return { ref: 'r', size, sha256: 'a'.repeat(64), ossKey: 'first-key' };
      }),
    });
    await fsp.mkdir(deps.temps);

    const status = await waitTerminal(startDirExport(dir, 'ctrl-1', deps));

    expect(status).toMatchObject({ state: 'error', message: 'relay down' });
    expect(status.parts).toHaveLength(1);
    expect(deps.removeRemote).toHaveBeenCalledWith('first-key');
    expect(await fsp.readdir(deps.temps)).toEqual([]);
  });

  it('未知 transfer 返回 null', () => {
    expect(getDirExportStatus('dir_missing')).toBeNull();
  });

  it('仅发起方控制端与当前账号可查询目录导出状态，其他控制端查询不续期', async () => {
    const dir = path.join(tmp, 'src');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'big.bin'), Buffer.alloc(10_000, 7));
    const deps = makeDeps();
    await fsp.mkdir(deps.temps);

    let activeOwner = 'cloud:owner-a:1';
    const id = startDirExport(dir, 'ctrl-1', deps, {
      ownerScope: 'cloud:owner-a:1',
      isCurrent: () => activeOwner === 'cloud:owner-a:1',
    });
    const job = __dirExportTesting.jobs.get(id)!;
    await job.settled;

    job.polledAt = 1234;
    expect(
      getDirExportStatus(id, { controller: 'ctrl-2', ownerScope: 'cloud:owner-a:1' }),
    ).toBeNull();
    expect(job.polledAt).toBe(1234);

    expect(
      getDirExportStatus(id, { controller: 'ctrl-1', ownerScope: 'cloud:owner-a:1' }),
    ).toMatchObject({ state: 'done' });
    expect(job.polledAt).toBeGreaterThan(1234);

    expect(
      getDirExportStatus(id, { controller: 'ctrl-1', ownerScope: 'cloud:owner-b:2' }),
    ).toBeNull();

    activeOwner = 'cloud:owner-b:2';
    expect(
      getDirExportStatus(id, { controller: 'ctrl-1', ownerScope: 'cloud:owner-a:1' }),
    ).toBeNull();
  });

  it('账号切换时中止进行中的目录导出、清理本地临时目录且不以新账号删远端对象', async () => {
    const dir = path.join(tmp, 'src');
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'big.bin'), Buffer.alloc(10_000, 7));
    let activeOwner = 'cloud:owner-a:1';
    const invalidatedListeners = new Set<() => void>();
    let firstPartSignal: AbortSignal | undefined;
    let releaseFirstPart!: () => void;
    let sendCalls = 0;

    const deps = makeDeps({
      onInvalidated: (listener) => {
        invalidatedListeners.add(listener);
        return () => {
          invalidatedListeners.delete(listener);
        };
      },
      sendPart: vi.fn(async (_controller, file: string, _onProgress, signal, assertCurrent) => {
        sendCalls += 1;
        assertCurrent?.();
        if (sendCalls === 1) {
          const size = (await fsp.stat(file)).size;
          return { ref: 'r-1', size, sha256: 'a'.repeat(64), ossKey: 'owner-a-key-1' };
        }
        firstPartSignal = signal;
        await new Promise<void>((resolve) => {
          releaseFirstPart = resolve;
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
        assertCurrent?.();
        throw new Error('should have aborted');
      }),
    });
    await fsp.mkdir(deps.temps);

    const id = startDirExport(dir, 'ctrl-1', deps, {
      ownerScope: 'cloud:owner-a:1',
      isCurrent: () => activeOwner === 'cloud:owner-a:1',
    });

    await vi.waitFor(() => expect(firstPartSignal).toBeDefined());
    activeOwner = 'cloud:owner-b:2';
    for (const listener of invalidatedListeners) listener();
    releaseFirstPart();

    const job = __dirExportTesting.jobs.get(id)!;
    await job.settled;

    expect(firstPartSignal?.aborted).toBe(true);
    expect(job.state).toBe('error');
    expect(sendCalls).toBe(2);
    expect(deps.removeRemote).not.toHaveBeenCalled();
    expect(await fsp.readdir(deps.temps)).toEqual([]);
    expect(
      getDirExportStatus(id, { controller: 'ctrl-1', ownerScope: 'cloud:owner-a:1' }),
    ).toBeNull();
  });
});

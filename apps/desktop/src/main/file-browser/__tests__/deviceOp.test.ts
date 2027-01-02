import childProcess from 'node:child_process';
import { mkdtemp, mkdir, realpath, rm, symlink, readFile as fsReadFile, writeFile as fsWriteFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  FileServiceRpcError,
  WorkdirWatchManager,
  type RemoteFileTreeEvent,
} from '@cindy/remote-file-service';
import { FILE_BROWSER_EVENT_CHANNEL } from '@cindy/device-link';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { setPathWatchBackend, type PathWatcher, type PathWatchListener } from '../../pathWatch.js';
import type { RemoteWorkingDirCheckResult } from '../../device-link/remote-workdir-guard.js';

const pushSpy = vi.fn();
const ownerStampState = vi.hoisted(() => ({
  current: { dataOwnerId: 'owner-a', ownerGeneration: 7 },
}));
const guardMock = vi.fn<(dir: string) => Promise<RemoteWorkingDirCheckResult>>(async () => ({
  allowed: true,
  source: 'filesystem',
}));
const sshRequestMock = vi.fn();
const sshListenerState = vi.hoisted(() => ({
  hostEventHandlers: [] as Array<(event: unknown) => void>,
  hostConnectedHandlers: [] as Array<() => void>,
}));
const dbRowsMock = vi.fn((): Array<{ remoteHostId: string | null }> => []);
const dbWhereMock = vi.fn(async (_condition: unknown) => dbRowsMock());

function hasDeepValue(root: unknown, expected: unknown): boolean {
  const seen = new Set<object>();
  const visit = (value: unknown): boolean => {
    if (value === expected) return true;
    if (!value || typeof value !== 'object' || seen.has(value)) return false;
    seen.add(value);
    return Object.values(value).some(visit);
  };
  return visit(root);
}

vi.mock('electron', () => ({
  app: { once: vi.fn() },
  ipcMain: { handle: vi.fn() },
  utilityProcess: { fork: vi.fn() },
}));
const uploadMock = vi.fn(async (p: string, _opts?: unknown) => ({
  key: `oss/${p.split('/').pop()}`,
  size: 4,
  contentType: 'text/plain',
}));
vi.mock('../../device-link/mediaTransfer.desktop.js', () => ({
  uploadLocalFile: (p: string, opts: unknown) => uploadMock(p, opts),
}));
vi.mock('../../device-link/remote-workdir-guard.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../device-link/remote-workdir-guard.js')>();
  return {
    ...actual,
    checkRemoteWorkingDir: (dir: string) => guardMock(dir),
  };
});
vi.mock('../../device-link/broadcast-tap.js', () => ({
  getSafeDataOwnerPushStamp: () => ownerStampState.current,
}));
vi.mock('../../device-link/dispatch.desktop.js', () => ({
  pushToTopicSubscribers: (channel: string, payload: unknown, ownerStamp?: unknown) =>
    pushSpy(channel, payload, ownerStamp),
}));
vi.mock('../../device-link/subscriptions.js', () => ({
  setTopicsSubscribedListener: vi.fn(),
  setTopicsReleasedListener: vi.fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({
          where: () => ({ limit: async () => dbRowsMock() }),
        }),
      }),
      selectDistinct: () => ({
        from: () => ({
          where: (condition: unknown) => dbWhereMock(condition),
        }),
      }),
    },
  }),
}));
const sharedWorkdirMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ remoteHostId: string | null }>>(async () => ({
    remoteHostId: null,
  })),
);
vi.mock('../../device-link/sharedTaskFileAccess.js', () => ({
  assertSharedTaskWorkdir: sharedWorkdirMock,
}));
const startDirExportMock = vi.hoisted(() => vi.fn<(...args: unknown[]) => string>(() => 'dir_1'));
const getDirExportStatusMock = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => unknown>((id: unknown) =>
    id === 'dir_1' ? { state: 'packing', packed: 10, sent: 0, total: 0, skipped: 0 } : null,
  ),
);
vi.mock('../dir-export.js', () => ({
  createDirExportDeps: () => ({}),
  startDirExport: startDirExportMock,
  getDirExportStatus: getDirExportStatusMock,
}));
vi.mock('../../maker-host/runtime-configs.js', () => ({
  getRipgrepBinaryPath: () => '/nonexistent/rg',
}));
vi.mock('../remote-deps.js', () => ({
  getRemoteFileBrowser: () => ({
    request: sshRequestMock,
    onHostEvent: vi.fn((_hostId: string, cb: (event: unknown) => void) => {
      sshListenerState.hostEventHandlers.push(cb);
      return () => {
        const index = sshListenerState.hostEventHandlers.indexOf(cb);
        if (index >= 0) sshListenerState.hostEventHandlers.splice(index, 1);
      };
    }),
    onHostConnected: vi.fn((_hostId: string, cb: () => void) => {
      sshListenerState.hostConnectedHandlers.push(cb);
      return () => {
        const index = sshListenerState.hostConnectedHandlers.indexOf(cb);
        if (index >= 0) sshListenerState.hostConnectedHandlers.splice(index, 1);
      };
    }),
  }),
}));

import { __deviceOpTesting } from '../device-op.js';
import {
  activeOwnerScopeKey,
  beginAppSessionBoundary,
  commitVolatileAppSession,
} from '../../appSessionState.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';

const { handleRemoteOp, onFsWatchSubscribed, onFsWatchReleased } = __deviceOpTesting;

describe('file-browser device-op', () => {
  let workdir: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    ownerStampState.current = { dataOwnerId: 'owner-a', ownerGeneration: 7 };
    sshListenerState.hostEventHandlers.length = 0;
    sshListenerState.hostConnectedHandlers.length = 0;
    guardMock.mockResolvedValue({ allowed: true, source: 'filesystem' });
    dbRowsMock.mockReturnValue([]);
    workdir = await mkdtemp(path.join(os.tmpdir(), 'device-op-'));
    await mkdir(path.join(workdir, 'src'));
    await fsWriteFile(path.join(workdir, '.gitignore'), 'ignored/\n', 'utf8');
    await fsWriteFile(path.join(workdir, 'src', 'a.ts'), 'export const a = 1;\n', 'utf8');
  });

  afterEach(async () => {
    onFsWatchReleased(workdir);
    await rm(workdir, { recursive: true, force: true });
  });

  it('rejects invalid args and guard-denied workdir', async () => {
    expect(await handleRemoteOp({ op: 'listDir', workdir: '' })).toMatchObject({ ok: false });
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    await expect(handleRemoteOp({ op: 'listDir', workdir })).rejects.toThrow(
      /REMOTE_WORKDIR_NOT_FOUND/,
    );
    expect(guardMock).toHaveBeenCalledWith(workdir);
  });

  it('known network workdir whose async endpoint probe times out is rejected clearly', async () => {
    guardMock.mockResolvedValue({ allowed: false, reason: 'timeout' });

    await expect(handleRemoteOp({ op: 'listDir', workdir })).rejects.toThrow(
      /REMOTE_WORKDIR_UNAVAILABLE/,
    );
  });

  it('guard rejection wins before compressed input decoding', async () => {
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });

    await expect(
      handleRemoteOp({
        op: 'writeFile',
        workdir,
        relPath: 'src/a.ts',
        contentGz: 'not-a-gzip-stream',
      }),
    ).rejects.toThrow(/REMOTE_WORKDIR_NOT_FOUND/);
  });

  it('uses the same listDir for complete listings without changing legacy filtering', async () => {
    await mkdir(path.join(workdir, 'dist'));
    await fsWriteFile(path.join(workdir, '.env'), 'fixture');
    const filtered = (await handleRemoteOp({ op: 'listDir', workdir })) as Array<{ name: string }>;
    const all = (await handleRemoteOp({
      op: 'listDir',
      workdir,
      includeIgnored: true,
      docMode: true,
    })) as Array<{ name: string }>;
    expect(filtered.map((e) => e.name)).not.toContain('dist');
    expect(all.map((e) => e.name)).toEqual(expect.arrayContaining(['dist', '.env']));
  });

  it('local listDir / readFile / stat match local handler shapes', async () => {
    const entries = (await handleRemoteOp({ op: 'listDir', workdir })) as Array<{ name: string }>;
    expect(entries.map((e) => e.name)).toContain('src');

    const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
      ok: true;
      data: { content: string };
    };
    expect(read.ok).toBe(true);
    expect(read.data.content).toBe('export const a = 1;\n');

    const stat = (await handleRemoteOp({ op: 'stat', workdir, relPath: 'src/a.ts' })) as {
      type: string;
    };
    expect(stat.type).toBe('file');
  });

  it('local write path ops work end to end', async () => {
    await handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts', content: 'changed\n' });
    const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
      data: { content: string };
    };
    expect(read.data.content).toBe('changed\n');

    expect(await handleRemoteOp({ op: 'createFolder', workdir, relPath: 'docs' })).toMatchObject({
      ok: true,
    });
    expect(await handleRemoteOp({ op: 'createFile', workdir, relPath: 'docs/x.md' })).toMatchObject(
      {
        ok: true,
      },
    );
    expect(
      await handleRemoteOp({
        op: 'renameEntry',
        workdir,
        fromRel: 'docs/x.md',
        toRel: 'docs/y.md',
      }),
    ).toMatchObject({ ok: true });
    expect(
      await handleRemoteOp({ op: 'deleteEntry', workdir, relPath: 'docs/y.md' }),
    ).toMatchObject({
      ok: true,
    });
  });

  it('writeFile:另一台设备保存 Linux 本地文件时，ACL 查询失败保留原内容', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const exec = vi.spyOn(childProcess, 'execFile');
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      exec.mockImplementation(((_bin: string, _args: string[], done: (err: Error) => void) => {
        done(Object.assign(new Error('denied'), { code: 'EACCES' }));
      }) as never);
      const saved = await handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts', content: 'changed\n' });
      expect(saved).toMatchObject({ ok: false, message: expect.stringContaining('FILE_ACCESS_ACL') });
      expect(await fsReadFile(path.join(workdir, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
    } finally {
      exec.mockRestore();
      Object.defineProperty(process, 'platform', platform);
    }
  });

  it('writeFile:另一台设备保存非 UTF-8 文件时拒绝，原字节不变', async () => {
    const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
    await fsWriteFile(path.join(workdir, 'src/gbk.txt'), gbk);
    const opened = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/gbk.txt' })) as {
      data: { content: string; notUtf8: boolean };
    };
    expect(opened.data.notUtf8).toBe(true);
    const saved = await handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/gbk.txt',
      content: `${opened.data.content}edited\n` });
    expect(await fsReadFile(path.join(workdir, 'src/gbk.txt'))).toEqual(gbk);
    expect(saved).toMatchObject({ ok: false, message: expect.stringContaining('FILE_NOT_UTF8') });
  });

  describe('shared task guest', () => {
    let current = true;
    const sharedTask = {
      author: { sharedTaskId: 'shared', sessionId: 'task', memberId: 'm', accountId: 'guest', displayName: 'Guest' },
      isCurrent: () => current,
      authorize: () => current,
    };
    const asGuest = <T>(fn: () => Promise<T>) =>
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'guest', channel: 'file-browser:remote-op', sharedTask },
        fn,
      );

    beforeEach(() => {
      current = true;
      sharedWorkdirMock.mockImplementation(async () => {
        if (!current) throw new Error('[PERMISSION_DENIED] Shared task access changed');
        return { remoteHostId: null };
      });
    });

    it('reads and writes the task workdir like the owner after binding it', async () => {
      const entries = (await asGuest(() => handleRemoteOp({ op: 'listDir', workdir }))) as Array<{
        name: string;
      }>;
      expect(entries.map((e) => e.name)).toContain('src');
      expect(sharedWorkdirMock).toHaveBeenCalledWith(sharedTask, workdir, 'file.read');
      expect(
        await asGuest(() =>
          handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts', content: 'guest\n' }),
        ),
      ).toMatchObject({ ok: true });
      expect(sharedWorkdirMock).toHaveBeenLastCalledWith(sharedTask, workdir, 'file.write');
      const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
        data: { content: string };
      };
      expect(read.data.content).toBe('guest\n');
    });

    it('refuses export jobs, foreign workdirs and a different execution endpoint', async () => {
      expect(
        await asGuest(() => handleRemoteOp({ op: 'exportFileStart', workdir, relPath: 'src/a.ts' })),
      ).toEqual({ ok: false, message: 'REMOTE_UNSUPPORTED' });
      expect(uploadMock).not.toHaveBeenCalled();
      sharedWorkdirMock.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] not this task'));
      await expect(asGuest(() => handleRemoteOp({ op: 'listDir', workdir }))).rejects.toThrow(
        'PERMISSION_DENIED',
      );
      expect(guardMock).not.toHaveBeenCalled();
    });

    it('gates an SSH search start like every other SSH request', async () => {
      sharedWorkdirMock.mockImplementation(async () => {
        if (!current) throw new Error('[PERMISSION_DENIED] Shared task access changed');
        return { remoteHostId: 'host-1' };
      });
      const started = vi.fn();
      sshRequestMock.mockImplementation(
        async (
          _h: string,
          method: string,
          _p: unknown,
          options?: { beforeSend?: () => void | Promise<void> },
        ) => {
          current = false;
          await options?.beforeSend?.();
          started(method);
          return { searchId: 's-1' };
        },
      );
      await expect(
        asGuest(() =>
          handleRemoteOp({ op: 'searchCollect', workdir: '/remote/proj', query: 'needle' }),
        ),
      ).rejects.toThrow('PERMISSION_DENIED');
      expect(started).not.toHaveBeenCalled();
      sshRequestMock.mockReset();
    });

    it('routes by the recorded task endpoint instead of reverse-resolving the path', async () => {
      dbRowsMock.mockReturnValue([{ remoteHostId: 'other-host' }]);
      await expect(handleRemoteOp({ op: 'listDir', workdir })).rejects.toThrow(/ambiguous/);
      const entries = (await asGuest(() => handleRemoteOp({ op: 'listDir', workdir }))) as Array<{
        name: string;
      }>;
      expect(entries.map((e) => e.name)).toContain('src');
      expect(sshRequestMock).not.toHaveBeenCalled();
      sharedWorkdirMock.mockImplementation(async () => ({ remoteHostId: 'ssh-1' }));
      sshRequestMock.mockResolvedValue({ entries: [{ name: 'remote.ts' }] });
      const remote = (await asGuest(() => handleRemoteOp({ op: 'listDir', workdir }))) as Array<{
        name: string;
      }>;
      expect(remote.map((e) => e.name)).toEqual(['remote.ts']);
      expect(sshRequestMock.mock.calls[0]?.[0]).toBe('ssh-1');
      sshRequestMock.mockReset();
    });

    it('does not write when membership ends during the endpoint checks', async () => {
      guardMock.mockImplementationOnce(async () => {
        current = false;
        return { allowed: true, source: 'filesystem' };
      });
      await expect(
        asGuest(() =>
          handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts', content: 'late\n' }),
        ),
      ).rejects.toThrow('PERMISSION_DENIED');
      const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
        data: { content: string };
      };
      expect(read.data.content).toBe('export const a = 1;\n');
    });

    it('does not send an SSH write when membership ends while the connection is being built', async () => {
      guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
      dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
      let taskHost = 'host-1';
      sharedWorkdirMock.mockImplementation(async () => {
        if (!current) throw new Error('[PERMISSION_DENIED] Shared task access changed');
        return { remoteHostId: taskHost };
      });
      const sent = vi.fn();
      sshRequestMock.mockImplementation(
        async (
          _h: string,
          method: string,
          _p: unknown,
          options?: { beforeSend?: () => void | Promise<void> },
        ) => {
          current = false;
          await options?.beforeSend?.();
          sent(method);
          return { size: 1, mtimeMs: 1 };
        },
      );
      await expect(
        asGuest(() =>
          handleRemoteOp({ op: 'writeFile', workdir: '/remote/proj', relPath: 'a.ts', content: 'x' }),
        ),
      ).rejects.toThrow('PERMISSION_DENIED');
      expect(sent).not.toHaveBeenCalled();
      current = true;
      sshRequestMock.mockImplementation(
        async (
          _h: string,
          method: string,
          _p: unknown,
          options?: { beforeSend?: () => void | Promise<void> },
        ) => {
          taskHost = 'host-2';
          await options?.beforeSend?.();
          sent(method);
          return { size: 1, mtimeMs: 1 };
        },
      );
      await expect(
        asGuest(() =>
          handleRemoteOp({ op: 'writeFile', workdir: '/remote/proj', relPath: 'a.ts', content: 'x' }),
        ),
      ).rejects.toThrow('PERMISSION_DENIED');
      expect(sent).not.toHaveBeenCalled();
      sshRequestMock.mockReset();
      sshRequestMock.mockResolvedValue({ size: 1, mtimeMs: 1 });
      await handleRemoteOp({ op: 'writeFile', workdir: '/remote/proj', relPath: 'a.ts', content: 'x' });
      expect(sshRequestMock).toHaveBeenLastCalledWith('host-1', 'writeFile', {
        workdir: '/remote/proj',
        relPath: 'a.ts',
        content: 'x',
      });
      sshRequestMock.mockReset();
    });

    it('rebinds the task workdir and endpoint after the endpoint checks, before touching files', async () => {
      guardMock.mockImplementationOnce(async () => {
        sharedWorkdirMock.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] moved'));
        return { allowed: true, source: 'filesystem' };
      });
      await expect(
        asGuest(() =>
          handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts', content: 'moved\n' }),
        ),
      ).rejects.toThrow('PERMISSION_DENIED');
      expect(sharedWorkdirMock).toHaveBeenCalledTimes(2);
      guardMock.mockImplementationOnce(async () => {
        sharedWorkdirMock.mockResolvedValueOnce({ remoteHostId: 'ssh-1' });
        return { allowed: true, source: 'filesystem' };
      });
      await expect(
        asGuest(() =>
          handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts', content: 'moved\n' }),
        ),
      ).rejects.toThrow('PERMISSION_DENIED');
      const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
        data: { content: string };
      };
      expect(read.data.content).toBe('export const a = 1;\n');
    });
  });

  it('exportFile two-phase: start/status lifecycle and traversal rejection', async () => {
    await fsWriteFile(path.join(workdir, 'docs', 'x.md'), 'big\n', 'utf8').catch(async () => {
      await mkdir(path.join(workdir, 'docs'), { recursive: true });
      await fsWriteFile(path.join(workdir, 'docs', 'x.md'), 'big\n', 'utf8');
    });
    const start = (await handleRemoteOp({
      op: 'exportFileStart',
      workdir,
      relPath: 'docs/x.md',
    })) as {
      ok: boolean;
      transferId?: string;
    };
    expect(start.ok).toBe(true);
    expect(start.transferId).toBeTruthy();
    expect(uploadMock).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 10));
    const st = (await handleRemoteOp({
      op: 'exportFileStatus',
      workdir,
      transferId: start.transferId,
    })) as { ok: boolean; state?: string; key?: string };
    expect(st.ok).toBe(true);
    expect(st.state).toBe('done');
    expect(st.key).toContain('x.md');
    const again = (await handleRemoteOp({
      op: 'exportFileStatus',
      workdir,
      transferId: start.transferId,
    })) as { ok: boolean; state?: string; key?: string };
    expect(again.ok).toBe(true);
    expect(again.state).toBe('done');
    expect(again.key).toContain('x.md');

    const esc = (await handleRemoteOp({
      op: 'exportFileStart',
      workdir,
      relPath: '../outside.txt',
    })) as { ok: boolean };
    expect(esc.ok).toBe(false);
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  it('rejects growth beyond the snapshot budget before export and forwards valid bounds', async () => {
    await fsWriteFile(path.join(workdir, 'grown.txt'), '12345');
    expect(
      await handleRemoteOp({ op: 'exportFileStart', workdir, relPath: 'grown.txt', maxBytes: 4 }),
    ).toMatchObject({ ok: false });
    expect(uploadMock).not.toHaveBeenCalled();
    expect(
      await handleRemoteOp({ op: 'exportFileStart', workdir, relPath: 'grown.txt', maxBytes: 5 }),
    ).toMatchObject({ ok: true });
    expect(uploadMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ maxBytes: 5 }),
    );
  });

  it('oversize readFile returns structured OVERSIZE with stat (never a raw frame blowup)', async () => {
    await fsWriteFile(path.join(workdir, 'big.txt'), 'x'.repeat(1_900_000), 'utf8');
    const res = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'big.txt' })) as {
      ok: false;
      code: string;
      stat: { size: number };
    };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('OVERSIZE');
    expect(res.stat.size).toBe(1_900_000);
  });

  it('oversize precheck measures serialized UTF-8 bytes, not UTF-16 chars (CJK regression)', async () => {
    await fsWriteFile(path.join(workdir, 'cjk.txt'), '中'.repeat(700_000), 'utf8');
    const res = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'cjk.txt' })) as {
      ok: false;
      code: string;
      stat: { size: number };
    };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('OVERSIZE');
    expect(res.stat.size).toBe(2_100_000);
  });

  it('mid-size ASCII file stays readable (old char-count limit was over-conservative)', async () => {
    await fsWriteFile(path.join(workdir, 'mid.txt'), 'y'.repeat(1_500_000), 'utf8');
    const res = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'mid.txt' })) as {
      ok: true;
      data: { content: string };
    };
    expect(res.ok).toBe(true);
    expect(res.data.content.length).toBe(1_500_000);
  });

  it('nested: non-local workdir with SSH session rows forwards to the SSH route', async () => {
    const sshWorkdir = '/remote/home/user/proj';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockResolvedValue({ entries: [{ name: 'r.ts' }] });

    const entries = (await handleRemoteOp({
      op: 'listDir',
      workdir: sshWorkdir,
      includeIgnored: true,
      maxEntries: 2000,
    })) as Array<{
      name: string;
    }>;
    expect(entries.map((e) => e.name)).toEqual(['r.ts']);
    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'listDir', {
      workdir: sshWorkdir,
      relPath: '',
      hideMetaFiles: true,
      docMode: undefined,
      includeIgnored: true,
      maxEntries: 2000,
      showIgnoredDirs: false,
    });
  });

  it.each(['timeout', 'unavailable'] as const)(
    'nested: local probe %s does not mask a unique SSH route',
    async (reason) => {
      const sshWorkdir = '/remote/home/user/offline-locally';
      guardMock.mockResolvedValue({ allowed: false, reason });
      dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
      sshRequestMock.mockResolvedValue({ entries: [{ name: 'remote.ts' }] });

      const entries = (await handleRemoteOp({ op: 'listDir', workdir: sshWorkdir })) as Array<{
        name: string;
      }>;
      expect(entries.map((entry) => entry.name)).toEqual(['remote.ts']);
      expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'listDir', {
        workdir: sshWorkdir,
        relPath: '',
        hideMetaFiles: true,
        docMode: undefined,
        showIgnoredDirs: false,
      });
    },
  );

  it('ambiguous: workdir belonging to multiple SSH hosts is rejected, not guessed', async () => {
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }, { remoteHostId: 'host-2' }]);
    let caught: unknown;
    try {
      await handleRemoteOp({ op: 'listDir', workdir: '/remote/home/user/proj' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(String(caught)).toMatch(/\[INVALID_PARAMS\].*ambiguous/);
    expect(String(caught)).not.toMatch(/host-[12]/);
    expect(sshRequestMock).not.toHaveBeenCalled();
  });

  it('normalizes an equivalent workdir before looking up its SSH endpoint', async () => {
    const rawWorkdir = '/remote/home/user/proj/';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockResolvedValue({ entries: [] });

    await handleRemoteOp({ op: 'listDir', workdir: rawWorkdir });

    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'listDir', {
      workdir: rawWorkdir,
      relPath: '',
      hideMetaFiles: true,
      docMode: undefined,
      showIgnoredDirs: false,
    });
    const condition = dbWhereMock.mock.calls.at(-1)?.[0];
    expect(hasDeepValue(condition, '/remote/home/user/proj')).toBe(true);
    expect(hasDeepValue(condition, rawWorkdir)).toBe(false);
  });

  it('ambiguous: workdir that exists locally AND has SSH session rows is rejected', async () => {
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    await expect(handleRemoteOp({ op: 'listDir', workdir })).rejects.toThrow(/ambiguous/);
  });

  it('watch: subscribe starts local watch and pushes fileTree events to topic subscribers', async () => {
    await onFsWatchSubscribed(workdir);
    await new Promise((r) => setTimeout(r, 100));
    ownerStampState.current = { dataOwnerId: 'owner-b', ownerGeneration: 8 };
    await fsWriteFile(path.join(workdir, 'src', 'watched.ts'), 'w\n', 'utf8');
    await vi.waitFor(
      () => {
        const hit = pushSpy.mock.calls.find(
          ([channel, payload]) =>
            channel === 'maker:file-browser:event' &&
            (payload as { relPath?: string }).relPath === 'src/watched.ts',
        );
        if (!hit) throw new Error('no push yet');
      },
      { timeout: 3000, interval: 50 },
    );
    const [, payload, ownerStamp] = pushSpy.mock.calls.find(
      ([, p]) => (p as { relPath?: string }).relPath === 'src/watched.ts',
    )!;
    expect((payload as { workdir: string }).workdir).toBe(workdir);
    expect(ownerStamp).toEqual({ dataOwnerId: 'owner-a', ownerGeneration: 7 });
    onFsWatchReleased(workdir);
  });

  it('watch: guard-denied workdir never starts watching', async () => {
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    await onFsWatchSubscribed(workdir);
    await fsWriteFile(path.join(workdir, 'src', 'nope.ts'), 'n\n', 'utf8');
    await new Promise((r) => setTimeout(r, 250));
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('watch: unavailable local probe still starts a unique SSH watch route', async () => {
    const sshWorkdir = '/remote/home/user/watch-project';
    guardMock.mockResolvedValue({ allowed: false, reason: 'unavailable' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockResolvedValue({ ok: true });

    await onFsWatchSubscribed(sshWorkdir);

    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'watchStart', {
      workdir: sshWorkdir,
      hideMetaFiles: true,
      consumerId: 'device-link',
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: release while the guard is pending cancels the stale start', async () => {
    let resolveGuard!: (result: RemoteWorkingDirCheckResult) => void;
    guardMock.mockReturnValueOnce(
      new Promise<RemoteWorkingDirCheckResult>((resolve) => {
        resolveGuard = resolve;
      }),
    );

    const starting = onFsWatchSubscribed(workdir);
    onFsWatchReleased(workdir);
    resolveGuard({ allowed: true, source: 'filesystem' });
    await starting;

    expect(sshRequestMock).not.toHaveBeenCalled();
    await fsWriteFile(path.join(workdir, 'src', 'released.ts'), 'released\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(pushSpy).not.toHaveBeenCalled();
  });

  it('watch: an immediate resubscribe while the guard is pending keeps one current start', async () => {
    let resolveGuard!: (result: RemoteWorkingDirCheckResult) => void;
    guardMock.mockReturnValueOnce(
      new Promise<RemoteWorkingDirCheckResult>((resolve) => {
        resolveGuard = resolve;
      }),
    );

    const firstStart = onFsWatchSubscribed(workdir);
    onFsWatchReleased(workdir);
    await onFsWatchSubscribed(workdir);
    resolveGuard({ allowed: true, source: 'filesystem' });
    await firstStart;

    let writeSeq = 0;
    await vi.waitFor(
      async () => {
        writeSeq += 1;
        await fsWriteFile(
          path.join(workdir, 'src', 'resubscribed.ts'),
          `active ${writeSeq}\n`,
          'utf8',
        );
        expect(
          pushSpy.mock.calls.some(
            ([, payload]) => (payload as { relPath?: string }).relPath === 'src/resubscribed.ts',
          ),
        ).toBe(true);
      },
      { timeout: 5_000, interval: 100 },
    );
  });

  it('watch: release during SSH watchStart stops a late successful watcher', async () => {
    const sshWorkdir = '/remote/home/user/slow-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let resolveStart!: () => void;
    const startPending = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });
    sshRequestMock.mockImplementation((_hostId: string, op: string) =>
      op === 'watchStart' ? startPending : Promise.resolve({ ok: true }),
    );

    const starting = onFsWatchSubscribed(sshWorkdir);
    await vi.waitFor(() => {
      expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'watchStart', {
        workdir: sshWorkdir,
        hideMetaFiles: true,
        consumerId: 'device-link',
      });
    });
    onFsWatchReleased(sshWorkdir);
    resolveStart();
    await starting;

    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: sshWorkdir,
      consumerId: 'device-link',
    });
  });

  it('watch: release then resubscribe rebuilds SSH watch after the stale start rejects', async () => {
    const sshWorkdir = '/remote/home/user/retry-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let rejectFirstStart!: (error: Error) => void;
    const firstStart = new Promise<never>((_resolve, reject) => {
      rejectFirstStart = reject;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart' && watchStartCount++ === 0) return firstStart;
      return Promise.resolve({ ok: true });
    });

    const staleStart = onFsWatchSubscribed(sshWorkdir);
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(1);
    });
    onFsWatchReleased(sshWorkdir);
    await onFsWatchSubscribed(sshWorkdir);
    rejectFirstStart(new Error('connection reset'));
    await staleStart;

    await vi.waitFor(() => {
      expect(watchStartCount).toBe(2);
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: owner change during local start discards stale owner and rebuilds', async () => {
    let resolveFirstStart!: () => void;
    const firstStart = new Promise<void>((resolve) => {
      resolveFirstStart = resolve;
    });
    const managers: WorkdirWatchManager[] = [];
    const startSpy = vi.spyOn(WorkdirWatchManager.prototype, 'start').mockImplementation(function (
      this: WorkdirWatchManager,
    ) {
      managers.push(this);
      return managers.length === 1 ? firstStart : Promise.resolve();
    });
    const stopSpy = vi
      .spyOn(WorkdirWatchManager.prototype, 'stop')
      .mockImplementation(() => undefined);

    try {
      const starting = onFsWatchSubscribed(workdir);
      await vi.waitFor(() => {
        expect(startSpy).toHaveBeenCalledTimes(1);
      });

      ownerStampState.current = { dataOwnerId: 'owner-b', ownerGeneration: 8 };
      resolveFirstStart();
      await starting;

      await vi.waitFor(() => {
        expect(startSpy).toHaveBeenCalledTimes(2);
      });
      expect(managers[1]).not.toBe(managers[0]);
      expect(stopSpy.mock.instances).toContain(managers[0]);

      const event: RemoteFileTreeEvent = {
        workdir,
        type: 'change',
        relPath: 'src/owner-b.ts',
      };
      (managers[1] as unknown as { emit: (value: RemoteFileTreeEvent) => void }).emit(event);
      expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, event, {
        dataOwnerId: 'owner-b',
        ownerGeneration: 8,
      });
    } finally {
      onFsWatchReleased(workdir);
      startSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  it('watch: release while local watch start is in flight immediately stops the manager', async () => {
    let resolveStart!: () => void;
    const pendingStart = new Promise<void>((resolve) => {
      resolveStart = resolve;
    });
    const managers: WorkdirWatchManager[] = [];
    const startSpy = vi.spyOn(WorkdirWatchManager.prototype, 'start').mockImplementation(function (
      this: WorkdirWatchManager,
    ) {
      managers.push(this);
      return pendingStart;
    });
    const stopSpy = vi
      .spyOn(WorkdirWatchManager.prototype, 'stop')
      .mockImplementation(() => undefined);

    try {
      const starting = onFsWatchSubscribed(workdir);
      await vi.waitFor(() => {
        expect(startSpy).toHaveBeenCalledTimes(1);
      });

      onFsWatchReleased(workdir);
      expect(stopSpy).toHaveBeenCalledWith(workdir);
      expect(stopSpy.mock.instances).toContain(managers[0]);

      resolveStart();
      await starting;
    } finally {
      resolveStart();
      onFsWatchReleased(workdir);
      startSpy.mockRestore();
      stopSpy.mockRestore();
    }
  });

  it('watch: owner change during SSH start discards stale owner and rebuilds', async () => {
    const sshWorkdir = '/remote/home/user/owner-race-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let resolveFirstStart!: () => void;
    const firstStart = new Promise<void>((resolve) => {
      resolveFirstStart = resolve;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart' && watchStartCount++ === 0) return firstStart;
      return Promise.resolve({ ok: true });
    });

    const starting = onFsWatchSubscribed(sshWorkdir);
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(1);
    });

    ownerStampState.current = { dataOwnerId: 'owner-b', ownerGeneration: 8 };
    resolveFirstStart();
    await starting;

    await vi.waitFor(() => {
      expect(watchStartCount).toBe(2);
    });
    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: sshWorkdir,
      consumerId: 'device-link',
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: a released SSH registration ignores a late reconnect callback', async () => {
    const sshWorkdir = '/remote/home/user/released-reconnect-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart') watchStartCount += 1;
      return Promise.resolve({ ok: true });
    });

    await onFsWatchSubscribed(sshWorkdir);
    const staleReconnect = sshListenerState.hostConnectedHandlers[0]!;
    onFsWatchReleased(sshWorkdir);
    staleReconnect();
    await Promise.resolve();

    expect(watchStartCount).toBe(1);
  });

  it('watch: release during SSH reconnect stops a late successful watcher', async () => {
    const sshWorkdir = '/remote/home/user/reconnect-release-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let resolveReconnect!: () => void;
    const reconnectPending = new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart') {
        watchStartCount += 1;
        if (watchStartCount === 2) return reconnectPending;
      }
      return Promise.resolve({ ok: true });
    });

    await onFsWatchSubscribed(sshWorkdir);
    sshListenerState.hostConnectedHandlers[0]!();
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(2);
    });
    onFsWatchReleased(sshWorkdir);
    const stopCountBeforeSettle = sshRequestMock.mock.calls.filter(
      ([, op]) => op === 'watchStop',
    ).length;
    resolveReconnect();

    await vi.waitFor(() => {
      expect(sshRequestMock.mock.calls.filter(([, op]) => op === 'watchStop').length).toBe(
        stopCountBeforeSettle + 1,
      );
    });
    expect(sshListenerState.hostConnectedHandlers).toHaveLength(0);
    expect(sshListenerState.hostEventHandlers).toHaveLength(0);
  });

  it('watch: a late old reconnect does not stop the replacement registration', async () => {
    const sshWorkdir = '/remote/home/user/reconnect-replaced-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let resolveOldReconnect!: () => void;
    const oldReconnectPending = new Promise<void>((resolve) => {
      resolveOldReconnect = resolve;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart') {
        watchStartCount += 1;
        if (watchStartCount === 2) return oldReconnectPending;
      }
      return Promise.resolve({ ok: true });
    });

    await onFsWatchSubscribed(sshWorkdir);
    sshListenerState.hostConnectedHandlers[0]!();
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(2);
    });
    onFsWatchReleased(sshWorkdir);
    ownerStampState.current = { dataOwnerId: 'owner-b', ownerGeneration: 8 };
    await onFsWatchSubscribed(sshWorkdir);
    expect(watchStartCount).toBe(3);
    const stopCountWithReplacement = sshRequestMock.mock.calls.filter(
      ([, op]) => op === 'watchStop',
    ).length;

    resolveOldReconnect();
    await Promise.resolve();
    expect(sshRequestMock.mock.calls.filter(([, op]) => op === 'watchStop')).toHaveLength(
      stopCountWithReplacement,
    );
    const event = {
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'src/replacement-owner.ts' },
    };
    sshListenerState.hostEventHandlers.at(-1)?.(event);
    expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, event.data, {
      dataOwnerId: 'owner-b',
      ownerGeneration: 8,
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: owner change after a failed initial SSH start rebuilds current listeners', async () => {
    const sshWorkdir = '/remote/home/user/owner-reject-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let rejectFirstStart!: (error: Error) => void;
    const firstStart = new Promise<never>((_resolve, reject) => {
      rejectFirstStart = reject;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart' && watchStartCount++ === 0) return firstStart;
      return Promise.resolve({ ok: true });
    });

    const starting = onFsWatchSubscribed(sshWorkdir);
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(1);
    });
    ownerStampState.current = { dataOwnerId: 'owner-b', ownerGeneration: 8 };
    rejectFirstStart(new Error('connection reset'));
    await starting;

    await vi.waitFor(() => {
      expect(watchStartCount).toBe(2);
    });
    const event = {
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'src/current-owner.ts' },
    };
    sshListenerState.hostEventHandlers.at(-1)?.(event);
    expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, event.data, {
      dataOwnerId: 'owner-b',
      ownerGeneration: 8,
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: owner change during SSH reconnect retires the stale registration', async () => {
    const sshWorkdir = '/remote/home/user/owner-reconnect-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let resolveReconnect!: () => void;
    const reconnectPending = new Promise<void>((resolve) => {
      resolveReconnect = resolve;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart') {
        watchStartCount += 1;
        if (watchStartCount === 2) return reconnectPending;
      }
      return Promise.resolve({ ok: true });
    });

    await onFsWatchSubscribed(sshWorkdir);
    const staleReconnect = sshListenerState.hostConnectedHandlers[0]!;
    staleReconnect();
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(2);
    });
    ownerStampState.current = { dataOwnerId: 'owner-b', ownerGeneration: 8 };
    resolveReconnect();

    await vi.waitFor(() => {
      expect(watchStartCount).toBe(3);
    });
    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'watchStop', {
      workdir: sshWorkdir,
      consumerId: 'device-link',
    });
    const event = {
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'src/reconnected-owner.ts' },
    };
    sshListenerState.hostEventHandlers.at(-1)?.(event);
    expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, event.data, {
      dataOwnerId: 'owner-b',
      ownerGeneration: 8,
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: SSH 转发前按 device-link 的隐藏态可见性过滤被忽略目录事件', async () => {
    const sshWorkdir = '/remote/home/user/reveal-union-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockImplementation(() => Promise.resolve({ ok: true }));

    await onFsWatchSubscribed(sshWorkdir);
    const handler = sshListenerState.hostEventHandlers.at(-1);

    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'dist/bundle.js' },
    });
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'add', relPath: 'packages/foo/build/out.map' },
    });
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'DIST/bundle.js' },
    });
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'remote/Library/x.dat' },
    });
    expect(pushSpy).not.toHaveBeenCalled();

    const visible = {
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'src/app.ts' },
    };
    handler?.(visible);
    expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, visible.data, {
      dataOwnerId: 'owner-a',
      ownerGeneration: 7,
    });

    const sameNameFile = {
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'dist' },
    };
    handler?.(sameNameFile);
    expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, sameNameFile.data, {
      dataOwnerId: 'owner-a',
      ownerGeneration: 7,
    });
    onFsWatchReleased(sshWorkdir);
  });

  it('watch: a second release cancels an already scheduled SSH reconcile', async () => {
    const sshWorkdir = '/remote/home/user/cancel-retry-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    let rejectFirstStart!: (error: Error) => void;
    const firstStart = new Promise<never>((_resolve, reject) => {
      rejectFirstStart = reject;
    });
    let watchStartCount = 0;
    sshRequestMock.mockImplementation((_hostId: string, op: string) => {
      if (op === 'watchStart' && watchStartCount++ === 0) return firstStart;
      return Promise.resolve({ ok: true });
    });

    const staleStart = onFsWatchSubscribed(sshWorkdir);
    await vi.waitFor(() => {
      expect(watchStartCount).toBe(1);
    });
    onFsWatchReleased(sshWorkdir);
    await onFsWatchSubscribed(sshWorkdir);
    rejectFirstStart(new Error('connection reset'));
    await staleStart;
    onFsWatchReleased(sshWorkdir);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(watchStartCount).toBe(1);
  });

  it('caps op advertises gzip + showIgnoredDirs; unknown op stays a deterministic negative signal', async () => {
    expect(await handleRemoteOp({ op: 'caps', workdir })).toEqual({
      ok: true,
      gzip: true,
      showIgnoredDirs: true,
      completeDirectoryListing: true,
      fileRead: true,
      dirExport: true,
      folderAttachment: true,
    });
    expect(await handleRemoteOp({ op: 'nope', workdir })).toEqual({
      ok: false,
      message: 'unknown op: nope',
    });
  });

  it('exportDirStart 只接受来自同账号控制端的目录导出,并把推送目标定为该控制端', async () => {
    expect(await handleRemoteOp({ op: 'exportDirStart', workdir, relPath: 'src' })).toEqual({
      ok: false,
      message: 'REMOTE_UNSUPPORTED',
    });
    const asController = <T>(fn: () => Promise<T>) =>
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'ctrl-1', channel: 'file-browser:remote-op' },
        fn,
      );
    expect(
      await asController(() => handleRemoteOp({ op: 'exportDirStart', workdir, relPath: 'src' })),
    ).toEqual({ ok: true, transferId: 'dir_1' });
    expect(startDirExportMock).toHaveBeenCalledWith(
      path.join(await realpath(workdir), 'src'),
      'ctrl-1',
      expect.anything(),
      expect.objectContaining({ ownerScope: activeOwnerScopeKey(), isCurrent: expect.any(Function) }),
    );
    expect(
      await asController(() =>
        handleRemoteOp({ op: 'exportDirStart', workdir, relPath: 'src/a.ts' }),
      ),
    ).toEqual({ ok: false, message: 'not a directory' });
    expect(
      await runDeviceLinkInvokeContext(
        {
          controllerDeviceId: 'guest',
          channel: 'file-browser:remote-op',
          sharedTask: {} as never,
        },
        () => handleRemoteOp({ op: 'exportDirStart', workdir, relPath: 'src' }),
      ),
    ).toEqual({ ok: false, message: 'REMOTE_UNSUPPORTED' });
    expect(
      await asController(() => handleRemoteOp({ op: 'exportDirStart', workdir, relPath: '' })),
    ).toEqual({ ok: true, transferId: 'dir_1' });
    expect(startDirExportMock).toHaveBeenLastCalledWith(
      await realpath(workdir),
      'ctrl-1',
      expect.anything(),
      expect.objectContaining({ ownerScope: activeOwnerScopeKey(), isCurrent: expect.any(Function) }),
    );
    expect(startDirExportMock).toHaveBeenCalledTimes(2);

    const blockedDir = process.platform === 'win32' ? (process.env.SystemRoot ?? 'C:\\Windows') : '/etc';
    expect(
      await asController(() => handleRemoteOp({ op: 'exportDirStart', workdir: blockedDir, relPath: '' })),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/FORBIDDEN/) });
    expect(startDirExportMock).toHaveBeenCalledTimes(2);

    const releaseBoundary = beginAppSessionBoundary();
    try {
      expect(
        await asController(() => handleRemoteOp({ op: 'exportDirStart', workdir, relPath: 'src' })),
      ).toEqual({ ok: false, message: 'DEVICE_LINK_SCOPE_CHANGED' });
      expect(startDirExportMock).toHaveBeenCalledTimes(2);
    } finally {
      releaseBoundary();
    }
  });

  it('exportDirStatus 仅允许同账号控制端查询并传递控制端与账号作用域', async () => {
    expect(await handleRemoteOp({ op: 'exportDirStatus', workdir, transferId: 'dir_1' })).toEqual({
      ok: false,
      message: 'REMOTE_UNSUPPORTED',
    });
    const asController = <T>(fn: () => Promise<T>) =>
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'ctrl-1', channel: 'file-browser:remote-op' },
        fn,
      );
    expect(
      await asController(() =>
        handleRemoteOp({ op: 'exportDirStatus', workdir, transferId: 'dir_1' }),
      ),
    ).toEqual({
      ok: true,
      state: 'packing',
      packed: 10,
      sent: 0,
      total: 0,
      skipped: 0,
    });
    expect(getDirExportStatusMock).toHaveBeenLastCalledWith('dir_1', {
      controller: 'ctrl-1',
      ownerScope: activeOwnerScopeKey(),
    });
    expect(
      await asController(() => handleRemoteOp({ op: 'exportDirStatus', workdir, transferId: 'x' })),
    ).toEqual({
      ok: false,
      message: 'unknown transfer: x',
    });
    const releaseBoundary = beginAppSessionBoundary();
    try {
      expect(
        await asController(() =>
          handleRemoteOp({ op: 'exportDirStatus', workdir, transferId: 'dir_1' }),
        ),
      ).toEqual({
        ok: false,
        message: 'unknown transfer: dir_1',
      });
    } finally {
      releaseBoundary();
    }
  });

  it('exportFileStatus 拒绝跨控制端、账号切换和会话边界期间读取，且 reusable 按控制端隔离', async () => {
    commitVolatileAppSession('cloud', 'owner-a', true);
    await fsWriteFile(path.join(workdir, 'src', 'isolated.txt'), 'data', 'utf8');
    const asController = <T>(controllerDeviceId: string, fn: () => Promise<T>) =>
      runDeviceLinkInvokeContext(
        { controllerDeviceId, channel: 'file-browser:remote-op' },
        fn,
      );

    const startedA = (await asController('ctrl-a', () =>
      handleRemoteOp({
        op: 'exportFileStart',
        workdir,
        relPath: 'src/isolated.txt',
        reusable: true,
      }),
    )) as { ok: true; transferId: string };
    expect(startedA.ok).toBe(true);
    await vi.waitFor(async () => {
      const st = (await asController('ctrl-a', () =>
        handleRemoteOp({ op: 'exportFileStatus', workdir, transferId: startedA.transferId }),
      )) as { ok: boolean; state?: string; key?: string };
      expect(st).toMatchObject({ ok: true, state: 'done', key: expect.stringContaining('isolated.txt') });
    });

    expect(
      await asController('ctrl-b', () =>
        handleRemoteOp({ op: 'exportFileStatus', workdir, transferId: startedA.transferId }),
      ),
    ).toEqual({ ok: false, message: `unknown transfer: ${startedA.transferId}` });
    expect(
      await handleRemoteOp({ op: 'exportFileStatus', workdir, transferId: startedA.transferId }),
    ).toEqual({ ok: false, message: `unknown transfer: ${startedA.transferId}` });

    const startedB = (await asController('ctrl-b', () =>
      handleRemoteOp({
        op: 'exportFileStart',
        workdir,
        relPath: 'src/isolated.txt',
        reusable: true,
      }),
    )) as { ok: true; transferId: string };
    expect(startedB.ok).toBe(true);
    expect(startedB.transferId).not.toBe(startedA.transferId);
    expect(uploadMock).toHaveBeenCalledTimes(2);

    const releaseBoundary = beginAppSessionBoundary();
    try {
      expect(
        await asController('ctrl-a', () =>
          handleRemoteOp({ op: 'exportFileStatus', workdir, transferId: startedA.transferId }),
        ),
      ).toEqual({ ok: false, message: `unknown transfer: ${startedA.transferId}` });
    } finally {
      releaseBoundary();
    }

    commitVolatileAppSession('cloud', 'owner-b', true);
    expect(
      await asController('ctrl-a', () =>
        handleRemoteOp({ op: 'exportFileStatus', workdir, transferId: startedA.transferId }),
      ),
    ).toEqual({ ok: false, message: `unknown transfer: ${startedA.transferId}` });
  });

  it('writeFile accepts contentGz (gzip+base64) and lands the plaintext on disk', async () => {
    const original = '# 标题\n' + '正文内容 body text\n'.repeat(5000);
    const contentGz = gzipSync(Buffer.from(original, 'utf8')).toString('base64');
    const res = (await handleRemoteOp({
      op: 'writeFile',
      workdir,
      relPath: 'src/a.ts',
      contentGz,
    })) as {
      ok: boolean;
    };
    expect(res.ok).toBe(true);
    const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
      data: { content: string };
    };
    expect(read.data.content).toBe(original);
  });

  it('writeFile rejects decompression bombs (contentGz expanding past the decoded cap)', async () => {
    const bombGz = gzipSync(Buffer.alloc(10 * 1024 * 1024)).toString('base64');
    const res = (await handleRemoteOp({
      op: 'writeFile',
      workdir,
      relPath: 'src/a.ts',
      contentGz: bombGz,
    })) as { ok: boolean; message?: string };
    expect(res.ok).toBe(false);
    expect(res.message).toContain('invalid contentGz');
    const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
      data: { content: string };
    };
    expect(read.data.content).toBe('export const a = 1;\n');
  });

  it('writeFile rejects corrupted contentGz without touching the file', async () => {
    const res = (await handleRemoteOp({
      op: 'writeFile',
      workdir,
      relPath: 'src/a.ts',
      contentGz: 'not-a-gzip-stream',
    })) as { ok: boolean; message?: string };
    expect(res.ok).toBe(false);
    expect(res.message).toContain('invalid contentGz');
    const read = (await handleRemoteOp({ op: 'readFile', workdir, relPath: 'src/a.ts' })) as {
      data: { content: string };
    };
    expect(read.data.content).toBe('export const a = 1;\n');
  });

  it('readFile + acceptGzip lifts the CJK oversize cliff (gzip-encoded roundtrip)', async () => {
    const original = '中'.repeat(650_000);
    await fsWriteFile(path.join(workdir, 'cjk.txt'), original, 'utf8');
    const res = (await handleRemoteOp({
      op: 'readFile',
      workdir,
      relPath: 'cjk.txt',
      acceptGzip: true,
    })) as { ok: true; data: { content: string; contentEncoding?: string } };
    expect(res.ok).toBe(true);
    expect(res.data.contentEncoding).toBe('gzip');
    expect(gunzipSync(Buffer.from(res.data.content, 'base64')).toString('utf8')).toBe(original);
  });

  it('readFile + acceptGzip keeps small files plaintext (no needless encoding)', async () => {
    const res = (await handleRemoteOp({
      op: 'readFile',
      workdir,
      relPath: 'src/a.ts',
      acceptGzip: true,
    })) as { ok: true; data: { content: string; contentEncoding?: string } };
    expect(res.ok).toBe(true);
    expect(res.data.contentEncoding).toBeUndefined();
    expect(res.data.content).toBe('export const a = 1;\n');
  });

  it('readFile + acceptGzip still returns OVERSIZE for incompressible oversize content', async () => {
    const incompressible = randomBytes(1_500_000).toString('base64').slice(0, 1_950_000);
    await fsWriteFile(path.join(workdir, 'noise.txt'), incompressible, 'utf8');
    const res = (await handleRemoteOp({
      op: 'readFile',
      workdir,
      relPath: 'noise.txt',
      acceptGzip: true,
    })) as { ok: false; code: string };
    expect(res.ok).toBe(false);
    expect(res.code).toBe('OVERSIZE');
  });

  it('rejects a mismatched target on compressed device-link writes', async () => {
    const result = await handleRemoteOp({ op: 'writeFile', workdir, relPath: 'src/a.ts',
      contentGz: gzipSync(Buffer.from('lost')).toString('base64'), expectedResolvedPath: 'b/a.ts' });
    expect(result).toMatchObject({ ok: false, message: expect.stringContaining('FILE_TARGET_CHANGED') });
    expect(await fsReadFile(path.join(workdir, 'src/a.ts'), 'utf8')).toBe('export const a = 1;\n');
  });

  it('nested SSH: contentGz is decoded before the two-hop forward (daemon sees plaintext)', async () => {
    const sshWorkdir = '/remote/home/user/proj';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockResolvedValue({ size: 4, mtimeMs: 1 });
    const original = 'ssh 二跳明文 payload\n'.repeat(100);
    const contentGz = gzipSync(Buffer.from(original, 'utf8')).toString('base64');
    const res = (await handleRemoteOp({
      op: 'writeFile',
      workdir: sshWorkdir,
      relPath: 'a.md',
      contentGz,
      expectedResolvedPath: 'actual/a.md',
    })) as { ok: boolean };
    expect(res.ok).toBe(true);
    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'writeFile', {
      workdir: sshWorkdir,
      relPath: 'a.md',
      content: original,
      expectedResolvedPath: 'actual/a.md',
    });
  });

  it('nested SSH: returns the non-UTF-8 refusal without rejecting the device invocation', async () => {
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    const message = 'FILE_NOT_UTF8: saving would corrupt non-UTF-8 file: a.md';
    sshRequestMock.mockRejectedValueOnce(new FileServiceRpcError('OPERATION_FAILED', message));

    await expect(
      handleRemoteOp({ op: 'writeFile', workdir: '/remote/proj', relPath: 'a.md', content: 'x' }),
    ).resolves.toEqual({ ok: false, message });
  });

  it('nested SSH: returns target-change failures without rejecting the device invocation', async () => {
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockRejectedValueOnce(
      new FileServiceRpcError(
        'OPERATION_FAILED',
        'FILE_TARGET_CHANGED: file target changed; reopen the file before saving',
      ),
    );

    await expect(
      handleRemoteOp({
        op: 'writeFile',
        workdir: '/remote/proj',
        relPath: 'alias/a.md',
        contentGz: gzipSync(Buffer.from('retained draft')).toString('base64'),
        expectedResolvedPath: 'original/a.md',
      }),
    ).resolves.toEqual({ ok: false, message: 'FILE_TARGET_CHANGED' });
    expect(sshRequestMock).toHaveBeenCalledTimes(1);
    expect(sshRequestMock).toHaveBeenCalledWith('host-1', 'writeFile', {
      workdir: '/remote/proj',
      relPath: 'alias/a.md',
      content: 'retained draft',
      expectedResolvedPath: 'original/a.md',
    });
  });

  describe('thumbnail op(手机网格缩略图)', () => {
    const TINY_PNG = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );

    it('local: 图片返回 webp base64 + 尺寸/stat 元数据', async () => {
      await fsWriteFile(path.join(workdir, 'src', 'tiny.png'), TINY_PNG);
      const res = (await handleRemoteOp({ op: 'thumbnail', workdir, relPath: 'src/tiny.png' })) as {
        ok: boolean;
        dataBase64?: string;
        mimeType?: string;
        width?: number;
        height?: number;
        size?: number;
        mtimeMs?: number;
        code?: string;
      };
      expect(res.ok).toBe(true);
      expect(res.mimeType).toBe('image/webp');
      expect((res.dataBase64 ?? '').length).toBeGreaterThan(0);
      expect(res.width).toBe(1);
      expect(res.height).toBe(1);
      expect(res.size).toBe(TINY_PNG.byteLength);
      expect(res.mtimeMs).toBeGreaterThan(0);
    });

    it('local: 非图片内容结构化失败(THUMB_FAILED),不 throw', async () => {
      const res = (await handleRemoteOp({ op: 'thumbnail', workdir, relPath: 'src/a.ts' })) as {
        ok: boolean;
        code?: string;
      };
      expect(res.ok).toBe(false);
      expect(res.code).toBe('THUMB_FAILED');
    });

    it('local: 路径穿越被拒绝', async () => {
      const res = (await handleRemoteOp({
        op: 'thumbnail',
        workdir,
        relPath: '../outside.png',
      })) as {
        ok: boolean;
      };
      expect(res.ok).toBe(false);
    });

    it('local: 工作目录为系统根目录时允许子目录图片缩略图与目录导出，并继续拒绝越界符号链接', async () => {
      const realWorkdir = await realpath(workdir);
      const fsRoot = path.parse(realWorkdir).root;
      const relWorkdir = path.relative(fsRoot, realWorkdir).split(path.sep).join('/');
      await fsWriteFile(path.join(realWorkdir, 'src', 'root-tiny.png'), TINY_PNG);

      const thumb = (await handleRemoteOp({
        op: 'thumbnail',
        workdir: fsRoot,
        relPath: `${relWorkdir}/src/root-tiny.png`,
      })) as { ok: boolean; mimeType?: string; message?: string };
      expect(thumb).toMatchObject({ ok: true, mimeType: 'image/webp' });

      const asController = <T>(fn: () => Promise<T>) =>
        runDeviceLinkInvokeContext(
          { controllerDeviceId: 'ctrl-1', channel: 'file-browser:remote-op' },
          fn,
        );
      const exported = await asController(() =>
        handleRemoteOp({
          op: 'exportDirStart',
          workdir: fsRoot,
          relPath: `${relWorkdir}/src`,
        }),
      );
      expect(exported).toEqual({ ok: true, transferId: 'dir_1' });
      expect(startDirExportMock).toHaveBeenLastCalledWith(
        path.join(realWorkdir, 'src'),
        'ctrl-1',
        expect.anything(),
        expect.objectContaining({ ownerScope: activeOwnerScopeKey(), isCurrent: expect.any(Function) }),
      );

      const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'xdt-device-op-outside-'));
      try {
        await fsWriteFile(path.join(outsideDir, 'outside.png'), TINY_PNG);
        await symlink(outsideDir, path.join(realWorkdir, 'escape-dir'), 'junction');
        const escapedThumb = await handleRemoteOp({
          op: 'thumbnail',
          workdir: realWorkdir,
          relPath: 'escape-dir/outside.png',
        });
        expect(escapedThumb).toMatchObject({ ok: false });
        const escapedDir = await asController(() =>
          handleRemoteOp({
            op: 'exportDirStart',
            workdir: realWorkdir,
            relPath: 'escape-dir',
          }),
        );
        expect(escapedDir).toMatchObject({ ok: false, message: expect.stringMatching(/path escapes workdir/) });
      } finally {
        await rm(outsideDir, { recursive: true, force: true });
      }
    });

    it('nested SSH: 返回 THUMB_UNSUPPORTED,不发起二跳', async () => {
      guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
      dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
      const res = (await handleRemoteOp({
        op: 'thumbnail',
        workdir: '/remote/home/user/proj',
        relPath: 'a.png',
      })) as { ok: boolean; code?: string };
      expect(res.ok).toBe(false);
      expect(res.code).toBe('THUMB_UNSUPPORTED');
      expect(sshRequestMock).not.toHaveBeenCalled();
    });
  });

  describe('展开后的本机 ~/ workdir 透传与歧义保护', () => {
    it('handleRemoteOp 使用 guard 返回的绝对 workingDir 执行本地操作，并在展开路径存在 SSH 归属时拒为歧义', async () => {
      guardMock.mockResolvedValue({ allowed: true, source: 'filesystem', workingDir: workdir });
      const entries = (await handleRemoteOp({ op: 'listDir', workdir: '~/repo' })) as Array<{
        name: string;
      }>;
      expect(entries.map((e) => e.name)).toContain('src');
      expect(dbWhereMock).toHaveBeenCalled();
      expect(
        hasDeepValue(dbWhereMock.mock.calls.at(-1)?.[0], normalizeWorkingDirForStorage(workdir)),
      ).toBe(true);

      dbRowsMock.mockReturnValueOnce([{ remoteHostId: 'host-a' }]);
      await expect(
        handleRemoteOp({ op: 'listDir', workdir: '~/repo' }),
      ).rejects.toThrow(/ambiguous/i);
    });

    it('fs-watch 收到“可能漏了改动”时通知控制端按原订阅目录重读', async () => {
      guardMock.mockResolvedValue({ allowed: true, source: 'filesystem', workingDir: workdir });
      let missedChanges: PathWatchListener = () => undefined;
      const watcher: PathWatcher = { close: () => undefined, on: () => watcher, once: () => watcher, off: () => watcher };
      const restoreWatch = setPathWatchBackend((_target, _options, listener) => {
        missedChanges = listener;
        return watcher;
      });
      try {
        await onFsWatchSubscribed('~/repo');
        missedChanges('rename', null);
        expect(pushSpy).toHaveBeenCalledWith(
          FILE_BROWSER_EVENT_CHANNEL,
          { workdir: '~/repo', type: 'rescan', relPath: '' },
          ownerStampState.current,
        );
      } finally {
        onFsWatchReleased('~/repo');
        restoreWatch();
      }
    });

    it('fs-watch 监听展开后的绝对目录、释放时按同一目录停止，并保留原订阅 workdir 路由事件', async () => {
      guardMock.mockResolvedValue({ allowed: true, source: 'filesystem', workingDir: workdir });
      const startSpy = vi.spyOn(WorkdirWatchManager.prototype, 'start');
      const stopSpy = vi.spyOn(WorkdirWatchManager.prototype, 'stop');
      try {
        await onFsWatchSubscribed('~/repo');
        expect(startSpy).toHaveBeenCalledWith(workdir, { hideMetaFiles: true });

        await fsWriteFile(path.join(workdir, 'src', 'tilde-watch.txt'), 'hi');
        await vi.waitFor(() => {
          expect(pushSpy).toHaveBeenCalledWith(
            FILE_BROWSER_EVENT_CHANNEL,
            expect.objectContaining({ workdir: '~/repo' }),
            ownerStampState.current,
          );
        });
      } finally {
        onFsWatchReleased('~/repo');
        expect(stopSpy).toHaveBeenCalledWith(workdir);
        startSpy.mockRestore();
        stopSpy.mockRestore();
      }
    });
  });
});

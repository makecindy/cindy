/**
 * device-op 单测:device-link 远程文件浏览的被控端执行层。
 * 覆盖——
 *   1. 参数/guard 拒绝(workdir 收敛是安全边界,必须有回归)
 *   2. 本地 op 全套(fixture 目录真实 fs;返回形状与本地 IPC handler 一致)
 *   3. readFile oversize → 结构化 OVERSIZE(不裸炸帧限)
 *   4. 嵌套:workdir 非本地目录 + 会话表带 remoteHostId → SSH 二跳透传
 *   5. watch 订阅生命周期:onFsWatchSubscribed → 真实 fs 变更 → push 出口收到事件
 */

import { mkdtemp, mkdir, realpath, rm, readFile as fsReadFile, writeFile as fsWriteFile } from 'node:fs/promises';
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
      // 端点判定改用 selectDistinct(歧义检测需要全部 host),where 直接可 await。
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
vi.mock('../dir-export.js', () => ({
  createDirExportDeps: () => ({}),
  startDirExport: startDirExportMock,
  getDirExportStatus: (id: string) =>
    id === 'dir_1' ? { state: 'packing', packed: 10, sent: 0, total: 0, skipped: 0 } : null,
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
      // Mirrors the real binding: membership is rechecked on every call.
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
      // The path exists locally and is also recorded for an SSH session: same-account
      // controllers still see an ambiguous endpoint, a guest of the local task does not.
      dbRowsMock.mockReturnValue([{ remoteHostId: 'other-host' }]);
      await expect(handleRemoteOp({ op: 'listDir', workdir })).rejects.toThrow(/ambiguous/);
      const entries = (await asGuest(() => handleRemoteOp({ op: 'listDir', workdir }))) as Array<{
        name: string;
      }>;
      expect(entries.map((e) => e.name)).toContain('src');
      expect(sshRequestMock).not.toHaveBeenCalled();
      // A task recorded on an SSH host goes to that host even though the path is local.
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
      // The manager awaits getClient, then awaits beforeSend right before sending.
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
      // The owner moves the task to another SSH host while the connection is built.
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
      // Same-account controllers keep the unchanged three-argument call.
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
      // The owner moves the task while this write is in flight.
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
      // The task switches to an SSH endpoint for the same path mid-request.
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
    // uploadMock 同步 resolve → 下一轮 status 即 done,并带回 key。
    await new Promise((r) => setTimeout(r, 10));
    const st = (await handleRemoteOp({
      op: 'exportFileStatus',
      workdir,
      transferId: start.transferId,
    })) as { ok: boolean; state?: string; key?: string };
    expect(st.ok).toBe(true);
    expect(st.state).toBe('done');
    expect(st.key).toContain('x.md');
    // 幂等:终态回包可能在 relay 上丢失,控制端重查同 id 必须仍拿到 done/key
    // (读到即删会让重查得到 unknown → 整次取回作废、大文件从头重传)。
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
    // 70 万个中文字符 = 2.1MB UTF-8;core readFile 按 2MiB 字节截断后仅 ~70 万
    // 码元——字符数判据会放行,序列化后必超 2MiB 帧限。必须按字节判为 OVERSIZE。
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
    // 1.5M ASCII 字符序列化后 ~1.5MB,离 2MiB 帧限有余量,应正常返回内容。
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
    // 经结构化 IPC 错误让控制端 reject,但不泄露 SSH host ID 等内部路由细节。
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
    // workdir 是真实本地目录(beforeEach 建的),同时会话表里有 SSH 归属——
    // 静默选本地(旧行为)会把读写落在错误机器,必须显式拒绝。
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

    // fs.watch(recursive) 靠 macOS FSEvents 流, start 返回后仍有短暂空窗,
    // 空窗内的一次性写入事件会整体丢失且不补发 → 在轮询里重复写直到事件到达。
    // 断言语义不变: resubscribe 后的 watcher 确实在推事件。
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

    // The first owner commits a new boundary while its watchStart is still in
    // flight. The old start must be stopped and the current subscription
    // rebuilt with the new owner stamp instead of reusing the stale callback.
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

  /**
   * 评审 P1：device-link 订阅的是**隐藏态**视图，而 daemon 的 watcher 用的是与
   * desktop 文件树（可能开着「显示被忽略的目录」）并集后的 matcher —— dist / build
   * 这类目录内部的事件也会发过来。转发前必须按 device-link 自己的可见性滤一道，
   * 否则一次构建会把成千上万条控制器根本不会显示的帧推过 relay。
   */
  it('watch: SSH 转发前按 device-link 的隐藏态可见性过滤被忽略目录事件', async () => {
    const sshWorkdir = '/remote/home/user/reveal-union-watch';
    guardMock.mockResolvedValue({ allowed: false, reason: 'not-found' });
    dbRowsMock.mockReturnValue([{ remoteHostId: 'host-1' }]);
    sshRequestMock.mockImplementation(() => Promise.resolve({ ok: true }));

    await onFsWatchSubscribed(sshWorkdir);
    const handler = sshListenerState.hostEventHandlers.at(-1);

    // 隐藏态不可见的目录内部事件：一律丢弃（一级与嵌套层都要管）。
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'dist/bundle.js' },
    });
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'add', relPath: 'packages/foo/build/out.map' },
    });
    // 大小写变体同样按不可见处理：matcher 的 ignorecase 默认让 DIST 与 dist 同义，
    // 事件不该继续推过 relay（评审 P2）。
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'DIST/bundle.js' },
    });
    // 名单本身是混合大小写（Library / Temp / Logs），段比较折叠后仍要命中。
    handler?.({
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'remote/Library/x.dat' },
    });
    expect(pushSpy).not.toHaveBeenCalled();

    // 普通路径照常转发。
    const visible = {
      event: 'fileTree',
      data: { workdir: sshWorkdir, type: 'change', relPath: 'src/app.ts' },
    };
    handler?.(visible);
    expect(pushSpy).toHaveBeenCalledWith(FILE_BROWSER_EVENT_CHANNEL, visible.data, {
      dataOwnerId: 'owner-a',
      ownerGeneration: 7,
    });

    // 与忽略目录同名的**普通文件**（叶子段）不算内部：listDir 会列出它，事件也必须转发
    // （否则它的行陈旧到手动刷新）—— 忽略名单是目录规则，只判祖先段。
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

  // ── gzip(应用层压缩)────────────────────────────────────────────────────

  it('caps op advertises gzip + showIgnoredDirs; unknown op stays a deterministic negative signal', async () => {
    // caps 与 workdir 无关,guard 之前处理——guard 拒绝也不影响探测。
    // 控制端用 showIgnoredDirs 决定「显示被忽略的目录」开关是可点还是禁用+升级提示。
    expect(await handleRemoteOp({ op: 'caps', workdir })).toEqual({
      ok: true,
      gzip: true,
      showIgnoredDirs: true,
      completeDirectoryListing: true,
      fileRead: true,
      dirExport: true,
      folderAttachment: true,
    });
    // 控制端把 unknown op 当"老端不支持压缩/开关"的确定性负信号,形状不能漂。
    expect(await handleRemoteOp({ op: 'nope', workdir })).toEqual({
      ok: false,
      message: 'unknown op: nope',
    });
  });

  // ── 文件夹下载(exportDirStart / exportDirStatus)──────────────────────

  it('exportDirStart 只接受来自同账号控制端的目录导出,并把推送目标定为该控制端', async () => {
    // 没有 device-link 调用上下文(不知道推给谁)→ 拒绝。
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
    );
    // 文件不是目录;共享任务访客不放行。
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
    // 工作目录本身(relPath 为空)也可导出。
    expect(
      await asController(() => handleRemoteOp({ op: 'exportDirStart', workdir, relPath: '' })),
    ).toEqual({ ok: true, transferId: 'dir_1' });
    expect(startDirExportMock).toHaveBeenLastCalledWith(
      await realpath(workdir),
      'ctrl-1',
      expect.anything(),
    );
    expect(startDirExportMock).toHaveBeenCalledTimes(2);

    // 敏感系统目录(如 /etc / C:\Windows)必须被敏感路径黑名单拒绝,不得打包导出。
    const blockedDir = process.platform === 'win32' ? (process.env.SystemRoot ?? 'C:\\Windows') : '/etc';
    expect(
      await asController(() => handleRemoteOp({ op: 'exportDirStart', workdir: blockedDir, relPath: '' })),
    ).toMatchObject({ ok: false, message: expect.stringMatching(/FORBIDDEN/) });
    expect(startDirExportMock).toHaveBeenCalledTimes(2);
  });

  it('exportDirStatus 幂等返回进度,未知 transfer 明确失败', async () => {
    expect(await handleRemoteOp({ op: 'exportDirStatus', workdir, transferId: 'dir_1' })).toEqual({
      ok: true,
      state: 'packing',
      packed: 10,
      sent: 0,
      total: 0,
      skipped: 0,
    });
    expect(await handleRemoteOp({ op: 'exportDirStatus', workdir, transferId: 'x' })).toEqual({
      ok: false,
      message: 'unknown transfer: x',
    });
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
    // 10MB 全零 gzip 后只有 ~10KB,轻松过帧限;解压侧必须按 maxOutputLength
    // 拒绝,不允许在被控端无界膨胀分配(gzip 可 1000:1)。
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
    // 1.95MB CJK:低于 core readFile 的 2MiB 截断线(全量读回),但明文 JSON
    // 字节超 1.8MB 帧预算(不带 acceptGzip 会判 OVERSIZE)。带 acceptGzip 后
    // 应改走 gzip 编码返回,解码等于原文——可编辑上限提升的核心回归。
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
    // base64 随机内容 ≈ 6bit/char 熵,gzip 压不动;编码后仍超预算必须维持
    // OVERSIZE 占位语义,绝不裸炸帧限。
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

  // #10882: device-link must preserve the read/write target guard. Unit via
  // real device-op and scanner; existing gzip tests only assert the content.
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

  // #10882, unit: the real device-op must return a
  // save failure that FileBodyView can localize. Existing coverage only checks
  // successful SSH forwarding and local rejection; the minimal missing input
  // is the daemon's OPERATION_FAILED / FILE_TARGET_CHANGED response.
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
    // 1x1 红色 PNG(有效可解码的最小图片)。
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

  // Unit: when checkRemoteWorkingDir expands a ~/ workdir locally, remote-op and fs-watch must operate on the resolved path and check expanded SSH ambiguity.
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

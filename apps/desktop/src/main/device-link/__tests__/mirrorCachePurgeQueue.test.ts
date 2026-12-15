import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

let userData: string;

vi.mock('electron', () => ({
  app: { getPath: (name: string) => (name === 'userData' ? userData : userData) },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

import {
  drainPurgeQueue,
  enqueuePurge,
  hasPendingPurgeRecords,
  isPurgableRoot,
  __testing,
} from '../mirrorCachePurgeQueue';

function queueFile(): string {
  return path.join(userData, __testing.queueFileName);
}

async function makeOwnerCache(ownerKey: string): Promise<string> {
  const root = path.join(userData, 'owners', ownerKey, 'device-link-mirror-cache');
  await fsp.mkdir(path.join(root, 'messages'), { recursive: true });
  await fsp.writeFile(path.join(root, 'messages', 'a.json'), '{}', 'utf8');
  return root;
}

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'mirror-purge-queue-'));
  __testing.resetMemoryQueue();
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
  __testing.resetMemoryQueue();
});

describe('isPurgableRoot', () => {
  it('只接受 `<ownerKey>/device-link-mirror-cache`,不接受同 owner 下的其它目录', () => {
    const owners = '/data/owners';
    expect(isPurgableRoot('/data/owners/abc/device-link-mirror-cache', owners)).toBe(true);
    expect(isPurgableRoot('/data/owners', owners)).toBe(false);
    expect(isPurgableRoot('/data/other/abc', owners)).toBe(false);
    expect(isPurgableRoot('/data/owners/../secrets', owners)).toBe(false);
    expect(isPurgableRoot('', owners)).toBe(false);
    expect(isPurgableRoot('/data/owners/abc', owners)).toBe(false);
    expect(isPurgableRoot('/data/owners/abc/dialogues', owners)).toBe(false);
    expect(isPurgableRoot('/data/owners/abc/device-link-mirror-cache/messages', owners)).toBe(
      false,
    );
    expect(isPurgableRoot('/data/owners/abc/device-link-mirror-cache.control', owners)).toBe(false);
  });
});

describe('enqueuePurge / drainPurgeQueue', () => {
  it('入队后消化成功 → 目录被删、队列文件消失', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    expect(fs.existsSync(queueFile())).toBe(true);

    const result = await drainPurgeQueue();

    expect(result).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.existsSync(queueFile())).toBe(false);
  });

  it('同一目录重复入队只保留一条,attempts 累加', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    await enqueuePurge(root);
    const entries = await __testing.readQueue();
    expect(entries).toHaveLength(1);
    expect(entries[0].attempts).toBe(2);
  });

  it('owners/ 之外的路径拒绝入队(不给自己造一把任意删除的武器)', async () => {
    const outside = path.join(userData, 'not-owners', 'x');
    await fsp.mkdir(outside, { recursive: true });
    await enqueuePurge(outside);
    expect(fs.existsSync(queueFile())).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('队列文件被改写成 owners 之外的路径 → 消化时丢弃,不照着删', async () => {
    const victim = path.join(userData, 'important');
    await fsp.mkdir(victim, { recursive: true });
    await fsp.writeFile(
      queueFile(),
      JSON.stringify({ version: 1, entries: [{ root: victim, since: 1, attempts: 1 }] }),
      'utf8',
    );

    const result = await drainPurgeQueue();

    expect(result).toEqual({ purged: 0, pending: 0 });
    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.existsSync(queueFile())).toBe(false);
  });

  it('空队列 / 损坏 JSON → 安全返回零,不抛错', async () => {
    expect(await drainPurgeQueue()).toEqual({ purged: 0, pending: 0 });
    await fsp.writeFile(queueFile(), 'not json', 'utf8');
    expect(await drainPurgeQueue()).toEqual({ purged: 0, pending: 0 });
  });

  it('目标已经不存在 → 算清掉(rm force 幂等),条目移除', async () => {
    const root = path.join(userData, 'owners', 'owner-gone', 'device-link-mirror-cache');
    await fsp.mkdir(root, { recursive: true });
    await enqueuePurge(root);
    await fsp.rm(root, { recursive: true, force: true });

    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(queueFile())).toBe(false);
  });
});

describe('文件级条目(clearDevice 删不掉时用)', () => {
  it('只删列出的文件,不动同目录的其它缓存', async () => {
    const root = await makeOwnerCache('owner-1');
    const mine = path.join(root, 'messages', 'a.json');
    const other = path.join(root, 'messages', 'b.json');
    await fsp.writeFile(other, '{}', 'utf8');

    await enqueuePurge(root, [mine]);
    const result = await drainPurgeQueue();

    expect(result).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(mine)).toBe(false);
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('目录型目标(枚举失败时登记的 messages/)能被递归清掉', async () => {
    const root = await makeOwnerCache('owner-1');
    const dir = path.join(root, 'messages');
    await fsp.writeFile(path.join(dir, 'b.json'), '{}', 'utf8');

    await enqueuePurge(root, [dir]);
    const result = await drainPurgeQueue();

    expect(result).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(root)).toBe(true);
  });

  it('root 之外的文件路径拒绝入队(不给自己造越界删除的能力)', async () => {
    const root = await makeOwnerCache('owner-1');
    const outside = path.join(userData, 'owners', 'owner-2', 'secret.json');
    await fsp.mkdir(path.dirname(outside), { recursive: true });
    await fsp.writeFile(outside, '{}', 'utf8');

    await enqueuePurge(root, [outside]);

    expect(fs.existsSync(queueFile())).toBe(false);
    expect(await drainPurgeQueue()).toEqual({ purged: 0, pending: 0 });
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('路径正好是 root 时升格成整根清理(不能当成越界路径拒收)', async () => {
    const root = await makeOwnerCache('owner-1');
    await fsp.writeFile(path.join(root, 'messages', 'a.json'), '{}', 'utf8');

    await enqueuePurge(root, [root]);

    expect(fs.existsSync(queueFile())).toBe(true);
    expect(await hasPendingPurgeRecords()).toBe(true);
    const entries = await __testing.readQueue();
    expect(entries).toHaveLength(1);
    expect(entries[0]?.paths).toBeUndefined();

    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('盘上老条目把 root 列在 paths 里时,drain 同样按整根清理处理', async () => {
    const root = await makeOwnerCache('owner-1');
    await fsp.writeFile(path.join(root, 'messages', 'a.json'), '{}', 'utf8');
    await fsp.writeFile(
      queueFile(),
      JSON.stringify({
        version: 1,
        entries: [{ root, paths: [root], since: Date.now(), attempts: 1 }],
      }),
      'utf8',
    );

    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(root)).toBe(false);
  });

  it('消化时顺手把作废屏障修好(账号级计数自增),且排在删除之前', async () => {
    const root = await makeOwnerCache('owner-1');
    const target = path.join(root, 'messages', 'a.json');
    const accountMark = path.join(`${root}.control`, 'cleared', '_account');
    await fsp.mkdir(path.dirname(accountMark), { recursive: true });
    await fsp.writeFile(accountMark, '3', 'utf8');

    const barrierAtFirstDelete: number[] = [];
    const originalRm = fsp.rm;
    const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (t: unknown, ...rest: unknown[]) => {
      if (typeof t === 'string' && t === target) {
        barrierAtFirstDelete.push(Number.parseInt(fs.readFileSync(accountMark, 'utf8'), 10));
      }
      return (originalRm as (...args: unknown[]) => Promise<unknown>)(t, ...rest);
    }) as unknown as typeof fsp.rm);
    try {
      await enqueuePurge(root, [target]);
      expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    } finally {
      spy.mockRestore();
    }

    expect(fs.existsSync(target)).toBe(false);
    expect(Number.parseInt(await fsp.readFile(accountMark, 'utf8'), 10)).toBe(5);
    expect(barrierAtFirstDelete).toEqual([4]);
  });

  it('登记了具体屏障 key 时自增它们(不是拿账号级顶替)', async () => {
    const root = await makeOwnerCache('owner-1');
    const target = path.join(root, 'messages', 'a.json');
    const cleared = path.join(`${root}.control`, 'cleared');
    await fsp.mkdir(cleared, { recursive: true });
    await fsp.writeFile(path.join(cleared, 'sess-key'), '5', 'utf8');
    await fsp.writeFile(path.join(cleared, '_account'), '3', 'utf8');

    await enqueuePurge(root, [target], ['sess-key']);
    expect((await __testing.readQueue())[0]?.barriers).toEqual(['sess-key']);
    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });

    expect(Number.parseInt(await fsp.readFile(path.join(cleared, 'sess-key'), 'utf8'), 10)).toBe(7);
    expect(Number.parseInt(await fsp.readFile(path.join(cleared, '_account'), 'utf8'), 10)).toBe(3);
  });

  it('屏障 key 带路径结构 / 超长 → 被过滤掉(队列文件是不可信 JSON)', async () => {
    const root = await makeOwnerCache('owner-1');
    const outside = path.join(userData, 'owners', 'owner-2', 'victim');
    await fsp.mkdir(path.dirname(outside), { recursive: true });
    await fsp.writeFile(outside, 'keep-me', 'utf8');

    await enqueuePurge(
      root,
      [path.join(root, 'messages', 'a.json')],
      ['../../owner-2/victim', 'a/b', 'x'.repeat(200), '', 'ok_key-1'],
    );
    expect((await __testing.readQueue())[0]?.barriers).toEqual(['ok_key-1']);

    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    expect(await fsp.readFile(outside, 'utf8')).toBe('keep-me');
  });

  it('同一条记录重复登记时屏障 key 取并集(不丢先前待修的)', async () => {
    const root = await makeOwnerCache('owner-1');
    const target = path.join(root, 'messages', 'a.json');
    await enqueuePurge(root, [target], ['sess-a']);
    await enqueuePurge(root, [target], ['sess-b']);
    expect((await __testing.readQueue())[0]?.barriers).toEqual(['sess-a', 'sess-b']);
  });

  it('补删成功后退役墓碑(否则一次瞬时失败会永久关掉该账号的缓存)', async () => {
    const root = await makeOwnerCache('owner-1');
    const target = path.join(root, 'messages', 'a.json');
    const mark = path.join(`${root}.control`, 'pending', 'dev-key');
    await fsp.mkdir(path.dirname(mark), { recursive: true });
    await fsp.writeFile(mark, '1', 'utf8');

    await enqueuePurge(root, [target], ['dev-key'], ['dev-key']);
    expect((await __testing.readQueue())[0]?.tombstones).toEqual(['dev-key']);

    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    expect(fs.existsSync(mark)).toBe(false);
  });

  it('补删没成功 → 墓碑保留(读继续被挡)', async () => {
    const root = await makeOwnerCache('owner-1');
    const target = path.join(root, 'messages', 'a.json');
    const mark = path.join(`${root}.control`, 'pending', 'dev-key');
    await fsp.mkdir(path.dirname(mark), { recursive: true });
    await fsp.writeFile(mark, '1', 'utf8');
    await enqueuePurge(root, [target], ['dev-key'], ['dev-key']);

    const originalRm = fsp.rm;
    const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (t: unknown, ...rest: unknown[]) => {
      if (typeof t === 'string' && t === target) {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      }
      return (originalRm as (...args: unknown[]) => Promise<unknown>)(t, ...rest);
    }) as unknown as typeof fsp.rm);
    try {
      expect(await drainPurgeQueue()).toEqual({ purged: 0, pending: 1 });
    } finally {
      spy.mockRestore();
    }
    expect(fs.existsSync(mark)).toBe(true);
  });

  it('整根条目自增该 root 下**所有**计数,并退役所有墓碑(不依赖条目里的清单)', async () => {
    const root = await makeOwnerCache('owner-1');
    const cleared = path.join(`${root}.control`, 'cleared');
    const pending = path.join(`${root}.control`, 'pending');
    await fsp.mkdir(cleared, { recursive: true });
    await fsp.mkdir(pending, { recursive: true });
    for (let i = 0; i < 20; i += 1) {
      await fsp.writeFile(path.join(cleared, `sess-${i}`), '1', 'utf8');
      await fsp.writeFile(path.join(pending, `sess-${i}`), '1', 'utf8');
    }

    await enqueuePurge(root);
    expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });

    for (let i = 0; i < 20; i += 1) {
      expect(Number.parseInt(await fsp.readFile(path.join(cleared, `sess-${i}`), 'utf8'), 10)).toBe(
        3,
      );
    }
    expect(await fsp.readdir(pending)).toEqual([]);
  });

  it('屏障修不好(计数读不出数字)→ 条目留着重试,不当成清干净了', async () => {
    const root = await makeOwnerCache('owner-1');
    const target = path.join(root, 'messages', 'a.json');
    const accountMark = path.join(`${root}.control`, 'cleared', '_account');
    await fsp.mkdir(path.dirname(accountMark), { recursive: true });
    await fsp.writeFile(accountMark, 'corrupted', 'utf8');

    await enqueuePurge(root, [target]);
    expect(await drainPurgeQueue()).toEqual({ purged: 0, pending: 1 });
    expect(await hasPendingPurgeRecords()).toBe(true);
  });

  it('文件级条目与整根条目互不覆盖', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    await enqueuePurge(root, [path.join(root, 'messages', 'a.json')]);
    expect(await __testing.readQueue()).toHaveLength(2);
  });
});

describe('并发 mutation', () => {
  it('drain 与 enqueue 并发时,新入队的条目不会被 drain 的收尾写入抹掉', async () => {
    const purgeable = await makeOwnerCache('owner-1');
    await enqueuePurge(purgeable);
    const late = path.join(userData, 'owners', 'owner-2', 'device-link-mirror-cache');
    await fsp.mkdir(path.join(late, 'messages'), { recursive: true });
    const stuck = path.join(late, 'messages', 'locked.json');
    await fsp.writeFile(stuck, '{}', 'utf8');
    await fsp.chmod(path.join(late, 'messages'), 0o500);

    try {
      await Promise.all([drainPurgeQueue(), enqueuePurge(late, [stuck])]);

      const entries = await __testing.readQueue();
      expect(fs.existsSync(purgeable)).toBe(false);
      expect(entries.map((e) => e.root)).toContain(late);
      const persisted = JSON.parse(await fsp.readFile(queueFile(), 'utf8')) as {
        entries: Array<{ root: string }>;
      };
      expect(persisted.entries.map((e) => e.root)).toContain(late);
    } finally {
      await fsp.chmod(path.join(late, 'messages'), 0o700);
    }
  });
});

describe('超量路径分片', () => {
  it('路径数超单条目上限时拆成多条,一条都不丢(尾部的 session-list 也在)', async () => {
    const root = path.join(userData, 'owners', 'owner-1', 'device-link-mirror-cache');
    await fsp.mkdir(path.join(root, 'messages'), { recursive: true });
    const files = Array.from({ length: 200 }, (_, i) => path.join(root, 'messages', `m${i}.json`));
    const listFile = path.join(root, 'session-list.json');
    for (const file of [...files, listFile]) await fsp.writeFile(file, '{}', 'utf8');

    await enqueuePurge(root, [...files, listFile]);

    const entries = await __testing.readQueue();
    const queued = entries.flatMap((entry) => entry.paths ?? []);
    expect(entries.length).toBe(2);
    expect(queued).toHaveLength(201);
    expect(queued).toContain(listFile);

    const result = await drainPurgeQueue();
    expect(result.pending).toBe(0);
    expect(fs.existsSync(listFile)).toBe(false);
    expect(fs.existsSync(files[0])).toBe(false);
  });

  it('条目数超上限时合并成整根条目(整根是超集,不静默丢路径)', async () => {
    const root = path.join(userData, 'owners', 'owner-1', 'device-link-mirror-cache');
    await fsp.mkdir(path.join(root, 'messages'), { recursive: true });
    for (let i = 0; i < 33; i += 1) {
      const file = path.join(root, 'messages', `dev-${i}.json`);
      await fsp.writeFile(file, '{}', 'utf8');
      await enqueuePurge(root, [file]);
    }

    const entries = await __testing.readQueue();
    expect(entries).toHaveLength(1);
    expect(entries[0].paths).toBeUndefined();
    expect(entries[0].root).toBe(root);

    const result = await drainPurgeQueue();
    expect(result.pending).toBe(0);
    expect(fs.existsSync(root)).toBe(false);

    expect(await hasPendingPurgeRecords()).toBe(false);
    expect(__testing.memoryQueueSize()).toBe(0);
    await fsp.mkdir(path.join(root, 'messages'), { recursive: true });
    await fsp.writeFile(path.join(root, 'messages', 'rebuilt.json'), '{}', 'utf8');
    expect(await drainPurgeQueue()).toEqual({ purged: 0, pending: 0 });
    expect(fs.existsSync(path.join(root, 'messages', 'rebuilt.json'))).toBe(true);
  });
});

describe('待清状态查询(读路径据此拒绝命中)', () => {
  it('队列干净 → false;入队之后立刻 → true(不等下一次 drain)', async () => {
    expect(await hasPendingPurgeRecords()).toBe(false);
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    expect(await hasPendingPurgeRecords()).toBe(true);
    __testing.resetMemoryQueue();
    expect(await hasPendingPurgeRecords()).toBe(true);
    await drainPurgeQueue();
    expect(await hasPendingPurgeRecords()).toBe(false);
  });

  it.skipIf((process.getuid?.() ?? 0) === 0)(
    '追加目录读不出来 → fail-closed 判为有待清',
    async () => {
      const pendingDir = path.join(userData, __testing.pendingDirName);
      await fsp.mkdir(pendingDir, { recursive: true });
      await fsp.writeFile(path.join(pendingDir, 'x.json'), '{"version":1,"entries":[]}', 'utf8');
      await fsp.chmod(pendingDir, 0o000);
      try {
        expect(await hasPendingPurgeRecords()).toBe(true);
      } finally {
        await fsp.chmod(pendingDir, 0o700);
      }
    },
  );
});

describe('跨进程锁', () => {
  function lockFile(): string {
    return path.join(userData, __testing.lockFileName);
  }

  it('临界区结束后不留锁文件', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    expect(fs.existsSync(lockFile())).toBe(false);
    await drainPurgeQueue();
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('崩溃残留的陈旧锁会被接管,记录照常落盘', async () => {
    const root = await makeOwnerCache('owner-1');
    await fsp.writeFile(lockFile(), '99999', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lockFile(), old, old);

    await enqueuePurge(root);

    __testing.resetMemoryQueue();
    expect((await __testing.readQueue()).map((e) => e.root)).toEqual([root]);
    expect(fs.existsSync(lockFile())).toBe(false);
  });

  it('锁被别人持有时改成追加落盘:不丢记录,且不覆盖正本里别人的条目', async () => {
    const mine = await makeOwnerCache('owner-1');
    const theirs = path.join(userData, 'owners', 'owner-2', 'device-link-mirror-cache');
    await fsp.mkdir(theirs, { recursive: true });
    await fsp.writeFile(
      queueFile(),
      JSON.stringify({ version: 1, entries: [{ root: theirs, since: 1, attempts: 1 }] }),
      'utf8',
    );
    await fsp.writeFile(lockFile(), '99999', 'utf8');

    try {
      await enqueuePurge(mine);

      const persisted = JSON.parse(await fsp.readFile(queueFile(), 'utf8')) as {
        entries: Array<{ root: string }>;
      };
      expect(persisted.entries.map((e) => e.root)).toEqual([theirs]);
      const pendingDir = path.join(userData, __testing.pendingDirName);
      expect(fs.readdirSync(pendingDir).filter((n) => n.endsWith('.json')).length).toBe(1);

      __testing.resetMemoryQueue();
      expect((await __testing.readQueue()).map((e) => e.root).sort()).toEqual(
        [mine, theirs].sort(),
      );
    } finally {
      await fsp.rm(lockFile(), { force: true });
    }
  }, 20_000);

  it('拿到锁的 drain 把追加条目折进正本并删掉追加文件', async () => {
    const root = await makeOwnerCache('owner-1');
    await fsp.writeFile(lockFile(), '99999', 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lockFile(), old, old);
    await fsp.rm(lockFile(), { force: true });
    const pendingDir = path.join(userData, __testing.pendingDirName);
    await fsp.mkdir(pendingDir, { recursive: true });
    await fsp.writeFile(
      path.join(pendingDir, 'abc.json'),
      JSON.stringify({ version: 1, entries: [{ root, since: 1, attempts: 1 }] }),
      'utf8',
    );
    __testing.resetMemoryQueue();

    const result = await drainPurgeQueue();

    expect(result.purged).toBe(1);
    expect(fs.existsSync(root)).toBe(false);
    expect(fs.readdirSync(pendingDir).filter((n) => n.endsWith('.json'))).toEqual([]);
  });
});

describe('条目数超上限', () => {
  it('超过上限的**不同 root** 溢写到追加目录,一个都不丢', async () => {
    const roots: string[] = [];
    for (let i = 0; i < 40; i += 1) {
      roots.push(await makeOwnerCache(`owner-${i}`));
    }
    await fsp.writeFile(queueFile(), JSON.stringify({
      version: 1,
      entries: roots.slice(0, 31).map((root) => ({ root, since: 1, attempts: 1 })),
    }), 'utf8');
    for (const root of roots.slice(31)) await enqueuePurge(root);
    expect(JSON.parse(await fsp.readFile(queueFile(), 'utf8')).entries).toHaveLength(32);
    const pendingDir = path.join(userData, __testing.pendingDirName);
    const overflowRoots = new Set<string>();
    for (const name of fs.readdirSync(pendingDir).filter((name) => name.endsWith('.json'))) {
      const pending = JSON.parse(await fsp.readFile(path.join(pendingDir, name), 'utf8')) as {
        entries: Array<{ root: string }>;
      };
      for (const entry of pending.entries) overflowRoots.add(entry.root);
    }
    expect([...overflowRoots].sort()).toEqual(roots.slice(32).sort());

    __testing.resetMemoryQueue();
    const persisted = await __testing.readQueue();
    expect(persisted.map((e) => e.root).sort()).toEqual([...roots].sort());

    const result = await drainPurgeQueue();
    expect(result.purged).toBe(40);
    for (const root of roots) expect(fs.existsSync(root)).toBe(false);
  }, 30_000);

  it('折叠时保留 barriers 并集(同一 root 的多条文件级记录)', async () => {
    const root = await makeOwnerCache('owner-1');
    const many = Array.from({ length: 40 }, (_, i) => path.join(root, 'messages', `m${i}.json`));
    for (const [i, file] of many.entries()) {
      await enqueuePurge(root, [file], [`sess-${i}`]);
    }
    const collapsed = __testing.compactEntries(await __testing.readQueue());
    const forRoot = collapsed.filter((e) => path.resolve(e.root) === path.resolve(root));
    expect(forRoot).toHaveLength(1);
    expect(forRoot[0]?.paths).toBeUndefined();
    expect(forRoot[0]?.barriers?.length ?? 0).toBeGreaterThan(0);
    expect(forRoot[0]?.barriers).toContain('sess-0');
  }, 30_000);
});

describe('补删与缓存写入的互斥', () => {
  it('补删期间持有镜像缓存的跨进程锁', async () => {
    const root = await makeOwnerCache('owner-1');
    const lock = path.join(`${root}.control`, 'lock');
    const target = path.join(root, 'messages', 'a.json');

    let lockHeldDuringDelete = false;
    const originalRm = fsp.rm;
    const spy = vi.spyOn(fsp, 'rm').mockImplementation((async (t: unknown, ...rest: unknown[]) => {
      if (typeof t === 'string' && t === target) lockHeldDuringDelete = fs.existsSync(lock);
      return (originalRm as (...args: unknown[]) => Promise<unknown>)(t, ...rest);
    }) as unknown as typeof fsp.rm);
    try {
      await enqueuePurge(root, [target], ['sess-key']);
      expect(await drainPurgeQueue()).toEqual({ purged: 1, pending: 0 });
    } finally {
      spy.mockRestore();
    }

    expect(lockHeldDuringDelete).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe('溢写失败', () => {
  it('追加目录不可写 → enqueuePurge 抛错(不静默提交被截断的正本)', async () => {
    const roots: string[] = [];
    for (let i = 0; i < 33; i += 1) roots.push(await makeOwnerCache(`owner-${i}`));
    for (const root of roots.slice(0, 32)) await enqueuePurge(root);
    await fsp.writeFile(path.join(userData, __testing.pendingDirName), 'not a dir', 'utf8');

    await expect(enqueuePurge(roots[32])).rejects.toThrow();
    expect(__testing.memoryQueueSize()).toBeGreaterThan(0);
  }, 30_000);
});

describe('锁的所有权', () => {
  function lockPath(): string {
    return path.join(userData, __testing.lockFileName);
  }

  it('owner 进程还活着 → 陈旧 mtime 也不接管(降级走追加)', async () => {
    const root = await makeOwnerCache('owner-1');
    await fsp.writeFile(lockPath(), JSON.stringify({ pid: process.ppid, startedAt: 1 }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lockPath(), old, old);

    try {
      await enqueuePurge(root);

      const owner = JSON.parse(await fsp.readFile(lockPath(), 'utf8')) as { pid: number };
      expect(owner.pid).toBe(process.ppid);
      __testing.resetMemoryQueue();
      expect((await __testing.readQueue()).map((e) => e.root)).toEqual([root]);
    } finally {
      await fsp.rm(lockPath(), { force: true });
    }
  }, 20_000);

  it.skipIf((process.getuid?.() ?? 0) === 0)(
    '锁文件读不出来(EACCES)→ 不接管,记录改走追加落盘',
    async () => {
      const root = await makeOwnerCache('owner-1');
      await fsp.writeFile(lockPath(), JSON.stringify({ pid: process.ppid, startedAt: 1 }), 'utf8');
      const old = new Date(Date.now() - 60_000);
      await fsp.utimes(lockPath(), old, old);
      await fsp.chmod(lockPath(), 0o000);

      try {
        await enqueuePurge(root);
        expect(fs.existsSync(lockPath())).toBe(true);
        __testing.resetMemoryQueue();
        expect((await __testing.readQueue()).map((e) => e.root)).toEqual([root]);
      } finally {
        await fsp.chmod(lockPath(), 0o600).catch(() => undefined);
        await fsp.rm(lockPath(), { force: true });
      }
    },
    20_000,
  );

  it('owner 进程已经不在 → 接管陈旧锁', async () => {
    const root = await makeOwnerCache('owner-1');
    await fsp.writeFile(lockPath(), JSON.stringify({ pid: 2_147_483_600, startedAt: 1 }), 'utf8');
    const old = new Date(Date.now() - 60_000);
    await fsp.utimes(lockPath(), old, old);

    await enqueuePurge(root);

    expect(fs.existsSync(lockPath())).toBe(false);
    const persisted = JSON.parse(await fsp.readFile(queueFile(), 'utf8')) as {
      entries: Array<{ root: string }>;
    };
    expect(persisted.entries.map((e) => e.root)).toEqual([root]);
  });

  it('锁已被别人接管时不替他删(释放前先认 pid)', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    await fsp.writeFile(lockPath(), JSON.stringify({ pid: process.ppid, startedAt: 1 }), 'utf8');
    try {
      await enqueuePurge(root);
      expect(fs.existsSync(lockPath())).toBe(true);
    } finally {
      await fsp.rm(lockPath(), { force: true });
    }
  }, 20_000);
});

describe('队列文件原子落位', () => {
  it('写入后不留 .tmp 残留,文件始终是可解析 JSON', async () => {
    const rootA = await makeOwnerCache('owner-1');
    const rootB = await makeOwnerCache('owner-2');
    await enqueuePurge(rootA);
    await enqueuePurge(rootB);

    expect(fs.readdirSync(userData).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    const parsed = JSON.parse(await fsp.readFile(queueFile(), 'utf8')) as {
      entries: Array<{ root: string }>;
    };
    expect(parsed.entries.map((e) => e.root).sort()).toEqual([rootA, rootB].sort());
  });

  it.skipIf((process.getuid?.() ?? 0) === 0)(
    '落位失败时旧队列内容保持完整(不会被截断成半个文件)',
    async () => {
      const rootA = await makeOwnerCache('owner-1');
      await enqueuePurge(rootA);
      const before = await fsp.readFile(queueFile(), 'utf8');

      const rootB = await makeOwnerCache('owner-2');
      await fsp.chmod(userData, 0o500);
      try {
        await expect(enqueuePurge(rootB)).rejects.toThrow();
        expect(await fsp.readFile(queueFile(), 'utf8')).toBe(before);
        expect(JSON.parse(before)).toBeTruthy();
        expect(__testing.memoryQueueSize()).toBeGreaterThan(0);
      } finally {
        await fsp.chmod(userData, 0o700);
      }
    },
  );
});

describe('Windows 落位退路', () => {
  it('正本缺失时从 .bak 读回待清记录', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    await fsp.rename(queueFile(), `${queueFile()}.bak`);
    __testing.resetMemoryQueue();

    const entries = await __testing.readQueue();
    expect(entries.map((e) => e.root)).toEqual([root]);

    const result = await drainPurgeQueue();
    expect(result.purged).toBe(1);
    expect(fs.existsSync(root)).toBe(false);
  });

  it('正本是半个文件时回退 .bak,而不是被当成空队列', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    await fsp.copyFile(queueFile(), `${queueFile()}.bak`);
    await fsp.writeFile(queueFile(), '{"version":1,"entries":[{"root":"', 'utf8');
    __testing.resetMemoryQueue();

    expect((await __testing.readQueue()).map((e) => e.root)).toEqual([root]);
  });

  it('队列清空时 .bak 一起删掉(否则已清条目会被复活)', async () => {
    const root = await makeOwnerCache('owner-1');
    await enqueuePurge(root);
    await fsp.copyFile(queueFile(), `${queueFile()}.bak`);

    await drainPurgeQueue();
    __testing.resetMemoryQueue();

    expect(fs.existsSync(queueFile())).toBe(false);
    expect(fs.existsSync(`${queueFile()}.bak`)).toBe(false);
    expect(await __testing.readQueue()).toEqual([]);
  });

  it('落位成功后不留 .bak(留着会让下次读取回退到过期清单)', async () => {
    const rootA = await makeOwnerCache('owner-1');
    const rootB = await makeOwnerCache('owner-2');
    await enqueuePurge(rootA);
    await fsp.copyFile(queueFile(), `${queueFile()}.bak`);
    await enqueuePurge(rootB);

    expect(fs.existsSync(`${queueFile()}.bak`)).toBe(false);
  });
});

describe('落盘失败', () => {
  it('队列文件写不下去时 enqueuePurge 抛错,但条目留在内存里仍会被 drain 重试', async () => {
    const root = await makeOwnerCache('owner-1');
    const originalWriteFile = fsp.writeFile;
    const spy = vi.spyOn(fsp, 'writeFile').mockImplementation((async (
      target: unknown,
      ...rest: unknown[]
    ) => {
      if (
        typeof target === 'string' &&
        target.startsWith(`${queueFile()}.`) &&
        target.endsWith('.tmp')
      ) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return (originalWriteFile as (...args: unknown[]) => Promise<void>)(target, ...rest);
    }) as unknown as typeof fsp.writeFile);
    try {
      await expect(enqueuePurge(root)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(__testing.memoryQueueSize()).toBe(1);

    const result = await drainPurgeQueue();
    expect(result.purged).toBe(1);
    expect(fs.existsSync(root)).toBe(false);
    expect(__testing.memoryQueueSize()).toBe(0);
  });
});

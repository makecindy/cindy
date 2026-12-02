/** Explicit project operations register directories. Sessions only update usage of an existing entry. */

import { stat } from 'node:fs/promises';

import { and, desc, eq, isNotNull, isNull, ne, or, sql } from 'drizzle-orm';

import type { DbClient } from '../client/DbClient.js';
import { drizzleForWrite } from '../client/drizzleProxy.js';
import { getDbClient } from '../client/current';
import { recentWorkdirs, sessions } from '../schema';
import { createLogger } from '../../logger';
import { getManagedWorktreeBasePath } from '../../../shared/managedWorktreePaths';
import { normalizeWorkingDirForGrouping } from '../../../shared/workingDir';
import { emitProjectCatalogChanged } from '../../projectCatalogEvents';

const log = createLogger('recentWorkdirs');

/**
 * 归一化 recent_workdirs 存储形态。Windows drive / UNC 的大小写仅用于比较身份，
 * 不改写展示 casing；运行时命名事务负责合并同一比较身份的遗留变体。
 *
 * 规则(与 projectGrouping.normalizeWorkingDir 同步但**不**做 worktree-strip
 *  —— 这里要保留用户实际选过的目录原样, worktree 折叠是 sidebar 显示语义):
 *  - trim
 *  - 反斜杠 → 正斜杠 (Windows 的 E:\foo\bar 与 E:/foo/bar 当同一条)
 *  - 去除末尾 `/`,但保留单一根(`/` 或 `D:/`)
 *  - 拒绝 scheduler ephemeral worktree（当前 `/.cindy-worktrees/` 与历史
 *    `/.xdt-worktrees/` 段）—— 这些是
 *    runner 自己临时建的目录,不是用户选过的项目目录,不该出现在"最近"下拉里。
 *    防御性兜底:scheduler 走 DesktopSessionStorage.create() 直接 drizzle,
 *    不经过 sessions:create IPC,本来就不会触发 upsertRecentWorkdir;这里加
 *    一层是防止未来某个新链路误传 worktree 路径进来(也保护 0035 清理过后
 *    再次被脏数据反复污染)。
 *
 * 空 / 非字符串 / worktree 路径 → 返回 null,调用方应据此跳过 upsert。
 */
export function normalizeRecentWorkdirPath(
  raw: string | null | undefined,
  localPlatform: NodeJS.Platform = process.platform,
): string | null {
  // Kept in the public helper signature for callers/tests that inject a platform;
  // platform now affects comparison identity only, never persisted path spelling.
  void localPlatform;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let s = trimmed.replace(/\\/g, '/');
  while (s.length > 1 && s.endsWith('/')) {
    if (/^[A-Za-z]:\/$/.test(s)) break; // 盘符根 `D:/`
    s = s.slice(0, -1);
  }
  if (getManagedWorktreeBasePath(s) != null) return null;
  return s;
}

function isCaseInsensitiveWindowsPath(path: string, localPlatform: NodeJS.Platform): boolean {
  return localPlatform === 'win32' && (/^[A-Za-z]:\//.test(path) || path.startsWith('//'));
}

// A task may update recency only for an existing catalog entry. UPDATE also
// prevents a concurrent project removal from being undone by a pending touch.
export async function touchRecentWorkdir(raw: string | null | undefined, at = Date.now(),
  platform: NodeJS.Platform = process.platform, client: DbClient = getDbClient(), preSend?: () => void): Promise<boolean> {
  const dir = normalizeRecentWorkdirPath(raw, platform);
  if (!dir) return false;
  try {
    const rows = await drizzleForWrite(client, preSend).update(recentWorkdirs)
      .set({ lastUsedAt: sql`MAX(${recentWorkdirs.lastUsedAt}, ${at})` })
      .where(isCaseInsensitiveWindowsPath(dir, platform)
        ? sql`lower(${recentWorkdirs.path}) = lower(${dir})` : eq(recentWorkdirs.path, dir))
      .returning({ path: recentWorkdirs.path });
    if (rows.length) emitProjectCatalogChanged();
    return rows.length > 0;
  } catch (error) {
    log.warn('Could not update project usage', { error: String(error) });
    return false;
  }
}

/**
 * upsert: 把一个工作目录的 lastUsedAt 刷成 now (或指定 ms)。已存在则取较新时间戳;
 * 不存在则插入。fire-and-forget: 失败仅日志,不影响调用方。
 *
 * path 写入前会被 normalizeRecentWorkdirPath 处理；Windows 大小写身份由命名事务去重。
 */
export async function upsertRecentWorkdir(
  path: string | null | undefined,
  atMs: number = Date.now(),
  localPlatform: NodeJS.Platform = process.platform,
  client?: DbClient,
  preSend?: () => void,
): Promise<boolean> {
  const normalized = normalizeRecentWorkdirPath(path, localPlatform);
  if (!normalized) return false;
  try {
    const targetClient = client ?? getDbClient();
    if (isCaseInsensitiveWindowsPath(normalized, localPlatform)) {
      // Windows drive / UNC 的合并与遗留变体清理必须同成同败；命名 tx 在 worker
      // 与 in-proc 共用一条事务实现，MAX 也避免旧调用回退较新的 lastUsedAt。
      const input = {
        path: normalized,
        lastUsedAt: atMs,
      };
      if (preSend) await targetClient.tx('recentWorkdirs.mergeWindowsIdentity', input, undefined, preSend);
      else await targetClient.tx('recentWorkdirs.mergeWindowsIdentity', input);
      emitProjectCatalogChanged();
      return true;
    }

    const db = drizzleForWrite(targetClient, preSend);
    await db
      .insert(recentWorkdirs)
      .values({ path: normalized, lastUsedAt: atMs })
      .onConflictDoUpdate({
        target: recentWorkdirs.path,
        set: { lastUsedAt: sql`MAX(${recentWorkdirs.lastUsedAt}, ${atMs})` },
      });
    emitProjectCatalogChanged();
    return true;
  } catch (err) {
    log.warn('[localDb] upsertRecentWorkdir failed', {
      path: normalized,
      error: err instanceof Error ? err.message : String(err),
      // drizzle 把底层错误包一层后 message 只剩 "Failed to run the query '<sql>'",
      // 根因全在 cause 里。不带上就只能对着一条无因果的 SQL 反向猜。
      cause: err instanceof Error && err.cause instanceof Error ? err.cause.message : undefined,
    });
    return false;
  }
}

/**
 * 目录存在性探测。表内 path 已是 posix 归一形态,Node fs 在 Windows 上同样
 * 接受正斜杠;必须确认是目录 —— 路径被普通文件顶替时 access 也会成功,会让
 * 选择器把不可用条目当正常项目。stat 跟随符号链接(指向目录的 symlink 算存在);
 * 任何 fs 错误(不存在 / 无权限 / 网络盘断连)都按"不存在"处理 —— 这个字段
 * 只驱动 UI 置灰提示,fail-closed 到 false 无害。
 */
async function dirExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

function recentWorkdirProjectIdentity(path: string, localPlatform: NodeJS.Platform): string | null {
  const grouped = normalizeWorkingDirForGrouping(path);
  if (!grouped) return null;
  return isCaseInsensitiveWindowsPath(grouped, localPlatform) ? grouped.toLowerCase() : grouped;
}

/** Shared persistent project listing, including directories without tasks. */
export async function listRecentWorkdirs(client: DbClient = getDbClient()) {
  const db = client.drizzle;
  const rows = await db.select().from(recentWorkdirs).orderBy(desc(recentWorkdirs.lastUsedAt));
  const sessionRows = await db
    .selectDistinct({
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      agentKind: sessions.agentKind,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.workspaceKind, 'project'),
        isNull(sessions.remoteHostId),
        isNotNull(sessions.workingDir),
        or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
      ),
    );
  const knownKindsByPath = new Map<string, Set<string>>();
  for (const session of sessionRows) {
    if (!session.workingDir) continue;
    const identity = recentWorkdirProjectIdentity(
      session.projectDir ?? session.workingDir,
      process.platform,
    );
    if (!identity) continue;
    const kinds = knownKindsByPath.get(identity) ?? new Set<string>();
    kinds.add(session.agentKind ?? 'cc');
    knownKindsByPath.set(identity, kinds);
  }
  // 存在性探测与条目数解耦；项目只有显式移除才会退出这份持久目录。
  const exists = await Promise.all(rows.map((r) => dirExists(r.path)));
  // 返回 ISO 字符串避免序列化数字时区岐义 —— 跟 sessions IPC 输出风格一致。
  return rows.map((r, i) => {
    const identity = recentWorkdirProjectIdentity(r.path, process.platform);
    return {
      path: r.path,
      lastUsedAt: new Date(r.lastUsedAt).toISOString(),
      exists: exists[i],
      knownAgentKinds: Array.from((identity && knownKindsByPath.get(identity)) ?? []).sort(),
    };
  });
}

/**
 * 路径是否原样存在于最近项目列表。用于给「添加目录」发可写授权：只认存储形态的精确匹配，
 * 不做大小写 / 软链接放宽，非存储形态的写法一律当不在列表里。
 */
export async function hasRecentWorkdir(
  rawPath: string,
  client: DbClient = getDbClient(),
): Promise<boolean> {
  const normalized = normalizeRecentWorkdirPath(rawPath);
  if (!normalized || normalized !== rawPath) return false;
  const rows = await client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs)
    .where(
      isCaseInsensitiveWindowsPath(normalized, process.platform)
        ? sql`lower(${recentWorkdirs.path}) = lower(${normalized})`
        : eq(recentWorkdirs.path, normalized),
    )
    .limit(1);
  return rows.length > 0;
}

/** 可注入平台的删除核心，供跨平台 CI 明确覆盖 Windows drive / UNC identity。 */
export async function removeRecentWorkdir(
  rawPath: string,
  localPlatform: NodeJS.Platform = process.platform,
  preSend?: () => void,
): Promise<{ deleted: boolean; normalizedPath: string }> {
  const normalized = normalizeRecentWorkdirPath(rawPath, localPlatform);
  if (!normalized) return { deleted: false, normalizedPath: rawPath };
  const client = getDbClient();
  if (isCaseInsensitiveWindowsPath(normalized, localPlatform)) {
    const input = { path: normalized };
    const result = preSend
      ? await client.tx('recentWorkdirs.removeWindowsIdentity', input, undefined, preSend)
      : await client.tx('recentWorkdirs.removeWindowsIdentity', input);
    return { deleted: result.changes > 0, normalizedPath: normalized };
  }
  const db = drizzleForWrite(client, preSend);
  // 必须显式 .run():worker 代理的 DbClient 对隐式 await 的 DML 走 executeAll,
  // 会丢弃 RunResult(见 drizzleProxy.test.ts),导致真删了也报 deleted:false。
  const result = (await db
    .delete(recentWorkdirs)
    .where(eq(recentWorkdirs.path, normalized))
    .run()) as { changes?: number } | undefined;
  return { deleted: (result?.changes ?? 0) > 0, normalizedPath: normalized };
}

/** Registered project paths without filesystem probes or task-history enrichment. */
export async function listRegisteredProjectPaths(
  client: Pick<DbClient, 'drizzle'> = getDbClient(),
): Promise<string[]> {
  const rows = await client.drizzle
    .select({ path: recentWorkdirs.path })
    .from(recentWorkdirs)
    .orderBy(desc(recentWorkdirs.lastUsedAt));
  return rows.map((row) => row.path);
}

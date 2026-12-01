/**
 * 远程会话列表镜像冷缓存的跨进程共享上限与纯投影逻辑。
 *
 * Main（`mirrorCacheStore.ts` / `ipc.ts`）与 Renderer（`refreshRemoteSessions.ts`）共用同一份
 * 常量、活跃度排序口径与字段白名单，消除「生产端发 1200 条 → IPC 预检裁 500 条撞穿 512KB →
 * 整台设备被丢弃 → store 的 100/40/15 缩容从未生效」的口径分裂。
 *
 * 本模块必须保持 renderer-safe：不引入 Node / Electron / IO 依赖。
 */
import { getSessionListActivityAt } from '@cindy/maker-shared/session-activity';
import { parseOrcaRemoteLead } from './orcaRemoteWorker.js';
import { parseSessionCreatedBy } from './sessionOrigin.js';

/** 会话列表快照的上限:首屏只需要一两屏内容。 */
export const MAX_CACHED_DEVICES = 8;
export const MAX_CACHED_SESSIONS_PER_DEVICE = 100;
export const MAX_SESSION_LIST_BYTES = 512 * 1024;
/** 体积超限时逐级缩小每设备会话数(仿手机端 SHRINK_STEPS);最小档仍超则放弃写入。 */
export const SESSION_LIST_SHRINK_STEPS = [MAX_CACHED_SESSIONS_PER_DEVICE, 40, 15] as const;
/** 长文本字段(标题 / 预览 / 路径)统一截断:列表行只显示一行。 */
export const MAX_CACHED_TEXT_CHARS = 240;

/**
 * `orcaRemoteLead` / `createdBySession` 的解析前长度上限:
 * 两者结构化字段均有短长度上界,合法 JSON 与字段值远小于 8KB;先在 O(1) 卡长度,
 * 避免对不可信输入做大字符串 `JSON.parse` 或 `sanitizeSourceName` 的 `Array.from` 分配。
 */
const MAX_COERCED_JSON_STRING_CHARS = 8 * 1024;

const CREATED_BY_TEXT_KEYS = [
  'sessionId',
  'title',
  'deviceId',
  'deviceName',
  'botId',
  'botName',
] as const;

function isBoundedCreatedByInput(raw: unknown): boolean {
  if (typeof raw === 'string') return raw.length <= MAX_COERCED_JSON_STRING_CHARS;
  if (!isRecord(raw)) return false;
  for (const key of CREATED_BY_TEXT_KEYS) {
    const value = raw[key];
    if (typeof value === 'string' && value.length > MAX_COERCED_JSON_STRING_CHARS) {
      return false;
    }
  }
  return true;
}

/**
 * 会话列表瘦身:只留列表渲染(标题 / 预览 / 时间 / 图标)、分组(projectDir / workingDir / workspaceKind)
 * 与跳转(id)需要的字段白名单,长文本截断。
 * 刻意丢弃 live-only 字段(deviceLinkConnectionStatus / attached / 运行态)与大字段
 * (_count / extraDirs / token 统计):前者会画出假在线,后者列表行不消费。
 */
const SESSION_FIELD_WHITELIST = [
  'id',
  'userId',
  'title',
  'workingDir',
  'projectDir',
  'remoteHostId',
  'workspaceKind',
  'worktreePath',
  'model',
  'effort',
  'permissionMode',
  'fastMode',
  'status',
  'agentKind',
  'providerId',
  'agentDeviceId',
  'source',
  'orcaRole',
  'parentSessionId',
  'pinnedAt',
  'snoozedUntil',
  'snoozedAt',
  'archivedAt',
  'preview',
  'userSendAt',
  'lastActivityAt',
  'createdAt',
  'updatedAt',
] as const;

const TRUNCATED_TEXT_FIELDS = new Set<string>([
  'title',
  'preview',
  'workingDir',
  'worktreePath',
  'model',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseActivityTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

export function truncateCachedText(value: string): string {
  return value.length > MAX_CACHED_TEXT_CHARS ? value.slice(0, MAX_CACHED_TEXT_CHARS) : value;
}

export function sessionListActivityTime(
  session:
    | {
        lastActivityAt?: unknown;
        userSendAt?: unknown;
        updatedAt?: unknown;
        createdAt?: unknown;
      }
    | undefined,
): number {
  if (!session) return 0;
  return (
    parseActivityTime(
      getSessionListActivityAt({
        lastActivityAt: session.lastActivityAt,
        userSendAt: session.userSendAt,
        updatedAt: session.updatedAt,
      }),
    ) || parseActivityTime(session.createdAt)
  );
}

export function coerceCachedSession(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  if (typeof input.id !== 'string' || !input.id) return null;
  const status = input.status;
  if (status !== 'active' && status !== 'archived') return null;
  const out: Record<string, unknown> = {};
  for (const key of SESSION_FIELD_WHITELIST) {
    const value = input[key];
    if (value === undefined) continue;
    // Legacy rows use workingDir as their project identity during offline alias lookup.
    const identityPath = key === 'workingDir' && input.projectDir == null;
    out[key] =
      typeof value === 'string' && !identityPath && TRUNCATED_TEXT_FIELDS.has(key)
        ? truncateCachedText(value)
        : value;
  }
  const companion = input.companion;
  if (isRecord(companion) && typeof companion.id === 'string' && typeof companion.role === 'string') {
    out.companion = {
      id: companion.id,
      role: companion.role,
      ...(typeof companion.taskProjectDir === 'string'
        ? { taskProjectDir: companion.taskProjectDir }
        : {}),
      ...(typeof companion.channel === 'string' ? { channel: companion.channel } : {}),
      ...(typeof companion.routineId === 'string' ? { routineId: companion.routineId } : {}),
    };
  }
  if (
    (typeof input.orcaRemoteLead === 'string'
      && input.orcaRemoteLead.length <= MAX_COERCED_JSON_STRING_CHARS)
    || isRecord(input.orcaRemoteLead)
  ) {
    const orcaRemoteLead = parseOrcaRemoteLead(input.orcaRemoteLead);
    if (orcaRemoteLead) out.orcaRemoteLead = orcaRemoteLead;
  }
  if (isBoundedCreatedByInput(input.createdBySession)) {
    const createdBySession = parseSessionCreatedBy(input.createdBySession);
    if (createdBySession) out.createdBySession = createdBySession;
  }
  return out;
}

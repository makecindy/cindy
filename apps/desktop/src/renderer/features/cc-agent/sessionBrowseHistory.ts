/**
 * sessionBrowseHistory —— 任务与伙伴浏览栈(浏览器式后退/前进)的纯逻辑。
 *
 * 为什么需要:会话与伙伴一多,用户从一个对话切去处理更急的任务或伙伴后,
 * 回不到刚才那个。这里按访问顺序记下打开过的普通任务与伙伴聊天,左上按钮簇
 * (ChromeActions)、触控板手势与 ⌘[ / ⌘] 都能沿栈后退与前进,前进侧与浏览器
 * 同义:走到中间后打开新目标会截断前进侧。
 *
 * 入栈路由:
 * - 普通任务视图 `/cc-agent/<sessionId>`（存 `<sessionId>`）
 * - 伙伴私聊 / 远程伙伴 / 伙伴群聊（经 `companionChatTarget` 归一为 `/bots/...`）
 *
 * 草稿(new)、自动任务、文件树、Orca 工作流、设置、伙伴列表/创建页都不进栈 ——
 * 站在这些栈外页面时,后退先回到最近看过的任务或伙伴。
 */

import { companionChatTarget } from '@/features/bots/companionChatTarget';

/** 超过这个数量的最旧记录被丢弃,避免长期使用后无限增长。 */
const MAX_ENTRIES = 50;

const SESSION_VIEW_PATH = /^\/cc-agent\/([^/]+)$/;
/** `/cc-agent/<静态段>` 不是任务 id(路由另有对应页面,见 router.tsx)。 */
const NON_SESSION_SEGMENTS = new Set(['new', 'new-dialogue', 'scheduled', 'boot']);
const LOCAL_BOT_TARGET_RE = /^\/bots\/([^/?#]+)$/;
const GROUP_TARGET_RE = /^\/bots\/groups\/([^/?#]+)(?:\?conversationKind=direct)?$/;

/** 当前路径是一个普通任务视图时返回其 sessionId,否则 null。 */
export function sessionIdFromPathname(pathname: string): string | null {
  const match = SESSION_VIEW_PATH.exec(pathname);
  if (!match || NON_SESSION_SEGMENTS.has(match[1])) return null;
  return match[1];
}

/**
 * 当前路由属于可入栈的对话视图(普通任务或伙伴聊天)时返回其规范化键,否则 null。
 *
 * - 普通任务保持裸 `<sessionId>`（不以 `/` 开头）
 * - 伙伴聊天由 `companionChatTarget` 归一为 `/bots/...`（本地伙伴的 `/bots/:id`
 *   与 `/bots/:id/session/:sid` 共用同一键,避免重定向占两格、打开设置抽屉不重复入栈）
 */
export function browseTargetFromLocation(pathname: string, search = ''): string | null {
  return sessionIdFromPathname(pathname) ?? companionChatTarget(pathname, search);
}

/** 浏览栈条目是本地伙伴(`/bots/<botId>`)时返回解码后的 botId,否则 null。 */
export function localBotIdFromBrowseTarget(target: string): string | null {
  if (companionChatTarget(target) !== target) return null;
  const match = LOCAL_BOT_TARGET_RE.exec(target);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

/** 浏览栈条目是伙伴群聊/直聊(`/bots/groups/<groupId>...`)时返回解码后的 groupId,否则 null。 */
export function botGroupIdFromBrowseTarget(target: string): string | null {
  const match = GROUP_TARGET_RE.exec(target);
  if (!match) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}

export interface SessionBrowseSnapshot {
  ids: readonly string[];
  index: number;
}

export interface SessionBrowseHistory {
  /** 打开了一个任务:同类去重,截断前进侧后入栈。 */
  record(sessionId: string): void;
  /** 沿栈走一步;到边界返回 null(调用方据此置灰/不消费快捷键)。 */
  step(direction: -1 | 1): string | null;
  /** 任务已删 / 打不开:把它从栈里摘掉(可能多处),游标落在原来的位置附近。 */
  forget(sessionId: string): void;
  /** 账号(数据所有者)已切换:整栈清空,不把上一个账号的任务带进新账号。 */
  bindOwner(ownerKey: string): void;
  snapshot(): SessionBrowseSnapshot;
  subscribe(listener: () => void): () => void;
}

export function createSessionBrowseHistory(maxEntries = MAX_ENTRIES): SessionBrowseHistory {
  let state: SessionBrowseSnapshot = { ids: [], index: -1 };
  let ownerKey = '';
  const listeners = new Set<() => void>();
  const commit = (next: SessionBrowseSnapshot) => {
    state = next;
    for (const listener of listeners) listener();
  };

  return {
    record(sessionId) {
      // 同一任务的重复导航(标题刷新、同 id 深链)不该占一格,否则后退按一下没反应。
      if (state.ids[state.index] === sessionId) return;
      const ids = [...state.ids.slice(0, state.index + 1), sessionId];
      if (ids.length > maxEntries) ids.splice(0, ids.length - maxEntries);
      commit({ ids, index: ids.length - 1 });
    },
    step(direction) {
      const next = state.index + direction;
      if (next < 0 || next >= state.ids.length) return null;
      commit({ ids: state.ids, index: next });
      return state.ids[next];
    },
    forget(sessionId) {
      if (!state.ids.includes(sessionId)) return;
      // 游标前保留的条数就是新游标;越界时钳到末尾,空栈回到 -1。
      const keptBefore = state.ids.slice(0, Math.max(0, state.index)).filter((id) => id !== sessionId).length;
      const ids = state.ids.filter((id) => id !== sessionId);
      commit({ ids, index: ids.length === 0 ? -1 : Math.min(keptBefore, ids.length - 1) });
    },
    bindOwner(nextOwnerKey) {
      if (nextOwnerKey === ownerKey) return;
      ownerKey = nextOwnerKey;
      if (state.ids.length === 0) return;
      commit({ ids: [], index: -1 });
    },
    snapshot: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 生产环境唯一的栈:同一窗口内所有消费方(按钮/快捷键)共享。 */
export const sessionBrowseHistory = createSessionBrowseHistory();

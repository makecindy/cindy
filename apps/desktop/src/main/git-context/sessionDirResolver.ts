import type { WorkerProjectInfo } from '../../shared/orca-worker-project';
/**
 * sessionDirResolver — 推断「一个对话当前实际在哪个 git 工作目录干活」。
 *
 * 为什么:session.working_dir 是建会话时的静态快照,常常是被多个对话共用的主
 * checkout;而真正的代码工作往往在各自独立的 worktree 里。用 working_dir 的实时
 * HEAD 当「这个对话的分支」会全错(主 checkout 停在哪个分支,所有共用它的对话就
 * 都显示哪个分支)。这里改从 agent 的 tool-call 遥测推断真实工作目录,再读那个
 * 目录的确定性 HEAD。
 *
 * 信号(按 agent):
 *   - Codex exec:每条命令 content.input.cwd = agent 当前 shell 目录,直接可信
 *     (实测:agent `cd` 进 worktree 后,后续每条命令的 cwd 都跟着变)。
 *   - Claude Code:Bash 的字面量开头 cd 或 Edit/Write/MultiEdit/NotebookEdit 的
 *     input.file_path 绝对路径,取其所在目录(Read 不算——读文件 ≠ 在此工作)。
 *
 * 取「最近一条产出候选目录的 tool-use」(= 对话此刻在哪),用 readGitHead 校验:
 *   - 是 git 目录 → 采用,source='telemetry'(可信);
 *   - 该目录已不存在(worktree 删了)→ **不往回翻**(避免翻出更早的主 checkout
 *     冒充),直接落到 fallback,让 PR 分支兜底。
 * 会话当前选择的 linked worktree / app 托管 worktree 优先于旧工具记录；普通项目
 * 目录仍可从遥测推断 agent 后续进入的 worktree。
 *
 * 纯函数 extractDirCandidate 不碰 IO,便于单测;IO 编排走注入依赖 / live 包装。
 */

import path from 'node:path';

import { and, desc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current';
import { messages, sessions } from '../localDb/schema';
import { createLogger } from '../logger.js';
import { detectCwd } from '../worktree/WorktreeManager.js';
import type { DetectCwdResp } from '../worktree/types.js';
import { mayBeInsideLinkedWorktree, readGitHead, type GitHeadInfo } from './headReader.js';

const log = createLogger('git-context/session-dir');

/** 算「在此工作」的编辑类工具(Read / 普通 Bash 等不算)。 */
const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

/**
 * 把 Claude Code SDK 在 Windows 上常用的 POSIX 盘符路径(如 `/e/AIWork/...`)
 * 转成原生 Win32 路径(`E:\AIWork\...`)。非 win32 是 no-op。
 *
 * 为什么需要:`path.isAbsolute('/e/AIWork/...')` 在 win32 上为 true,但
 * `readGitHead`/`path.resolve` 会把它当"当前盘符的根路径"解析成 `<盘>:\e\AIWork`,
 * 于是 cc 的 Edit/Write 遥测目录探测落空、徽标退回 workingDir/PR 兜底(Codex
 * review P2)。这里在喂给 readGitHead 前先归一。逻辑镜像 bootstrap-electron.ts 的
 * `posixToWin32`(那个是 main 入口文件里的非导出私有函数,不便直接 import);
 * platform 参数显式可注入,便于在非 win32 机器上单测 win32 分支。
 */
export function posixDriveToWin32(p: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32' || !p) return p;
  const m = /^\/([a-zA-Z])\/(.*)$/.exec(p);
  if (m) return `${m[1].toUpperCase()}:\\${m[2].replace(/\//g, '\\')}`;
  return p;
}

/** 倒序扫描的 tool-use 上限——只为找到最近一条带候选目录的;200 足够穿过连续的 Read。 */
const SCAN_LIMIT = 200;
/** 侧栏/composer 回溯 linked worktree 时最多翻这么多条 tool-use,避免「用过但超出 200 条窗口」丢标。 */
const MAX_LINKED_WORKTREE_SCAN = 2000;
const messageRowid = sql<number>`"messages"."rowid"`;

/** 解析结果:目录 + 其 HEAD + 来源(决定徽标对分支的信任度)。 */
export interface SessionGitDirResult {
  workdir: string | null;
  head: GitHeadInfo | null;
  source: 'telemetry' | 'worktree' | 'workingDir' | 'remote' | null;
}

/**
 * A shell command's literal leading `cd <abs> &&` directory. Variables,
 * substitutions, relative paths and later directory switches are not signals.
 */
export function extractLeadingCdDir(
  command: string,
  pathPlatform: NodeJS.Platform = process.platform,
): string | null {
  const match = /^\s*cd\s+(?:--\s+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s;&|]+))\s*&&/.exec(command);
  const dir = match?.[1] ?? match?.[2] ?? match?.[3];
  const remaining = match ? command.slice(match[0].length) : '';
  const hasLaterDirectorySwitch = /(?:^|[\s;&|()'"])(?:cd|pushd|popd)(?=[\s;&|()'"]|$)/.test(remaining);
  // eslint-disable-next-line no-control-regex -- Reject control bytes in shell-derived directories.
  if (dir && !hasLaterDirectorySwitch && !/[\x00-\x1f$`\\*?{}]/.test(dir) && path.isAbsolute(dir)) {
    return posixDriveToWin32(dir, pathPlatform);
  }
  return null;
}

/**
 * 从一条 tool-use 消息 content(已是 JSON 文本)解析候选工作目录:
 *   - input.cwd 是绝对路径(Codex exec)→ 直接用;
 *   - toolName ∈ 编辑类 且 input.file_path 是绝对路径 → 取 path.dirname;
 *   - 其它(Read / 无字面量 cd 的 Bash / 脏 JSON / 相对路径)→ null。
 * 纯函数,不碰 IO。
 */
export function extractDirCandidate(
  content: string,
  pathPlatform: NodeJS.Platform = process.platform,
): string | null {
  let obj: unknown;
  try {
    obj = JSON.parse(content);
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const input = (obj as { input?: unknown }).input;
  if (!input || typeof input !== 'object') return null;

  const toolName = (obj as { toolName?: unknown }).toolName;
  if (typeof toolName !== 'string') return null;

  // Codex exec:input.cwd = agent 当前 shell 目录。**只认 toolName==='exec'**——
  // 避免未来某个 input 里恰好带 cwd 字段的工具(语义未必是"工作目录")被误当成
  // 会话工作目录、绕过 cc 编辑路径分支(Greptile review P2)。translator 确认所有
  // 命令执行事件都发 toolName 'exec',其它工具(mcp/file_change/...)不带 cwd。
  if (toolName === 'exec') {
    const cwd = (input as { cwd?: unknown }).cwd;
    if (typeof cwd === 'string' && cwd.trim() !== '' && path.isAbsolute(cwd)) {
      return posixDriveToWin32(cwd, pathPlatform);
    }
  }

  // Claude's Bash tool does not report cwd. A literal leading `cd ... &&`
  // identifies where this command ran; ordinary Bash/Read remain non-signals.
  // Do not evaluate variables, substitutions or relative paths. If another
  // directory switch appears later, the leading directory is not a reliable
  // signal; leave the actual directory to other telemetry or explicit selection.
  if (toolName === 'Bash' && typeof (input as { command?: unknown }).command === 'string') {
    const dir = extractLeadingCdDir((input as { command: string }).command, pathPlatform);
    if (dir) return dir;
  }

  // cc 编辑类:先归一 POSIX 盘符路径(Windows 上 cc 常发 `/e/...`)再取 dirname。
  if (EDIT_TOOL_NAMES.has(toolName)) {
    const fp = (input as { file_path?: unknown }).file_path;
    if (typeof fp === 'string' && path.isAbsolute(fp)) {
      return path.dirname(posixDriveToWin32(fp, pathPlatform));
    }
  }
  return null;
}

/** 注入依赖(单测不碰真实 DB / fs)。 */
export interface ResolveSessionGitDirDeps {
  /** 该 session 可见的 tool-use 消息 content,createdAt 降序(已过滤 rewind/clear)。 */
  recentToolUseContents: (sessionId: string) => Promise<string[]>;
  /** 读目录 HEAD(= readGitHead);非 git 目录 / 不存在返回 null。 */
  probeGitDir: (dir: string) => Promise<GitHeadInfo | null>;
  /** Whether the session's selected directory belongs to a linked worktree. */
  isLinkedWorktree?: (dir: string) => Promise<boolean>;
}

export interface FindLiveLinkedWorktreeDeps {
  /** Account boundary: the canonical worktree root must still be readable by this owner. */
  authorizeDir?: (dir: string) => Promise<boolean>;
  recentToolUseContents: (sessionId: string) => Promise<string[]>;
  /** 若 dir 在 linked worktree 内,返回该 worktree 的 repo root(`rev-parse --show-toplevel`)。 */
  resolveLinkedWorktreeRoot: (dir: string) => Promise<string | null>;
  probeGitDir: (dir: string) => Promise<GitHeadInfo | null>;
  /** 取消后不再遍历后面的候选目录。 */
  signal?: AbortSignal;
}

/** 按 recency 去重收集 tool-use 目录。纯函数,便于单测。 */
export function collectUniqueTelemetryDirs(
  contents: string[],
  pathPlatform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const content of contents) {
    const candidate = extractDirCandidate(content, pathPlatform);
    if (!candidate) continue;
    let resolved: string;
    try {
      resolved = path.resolve(candidate);
    } catch {
      continue;
    }
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return dirs;
}

/** A directory a task worked in, and whether it edited files there. */
export interface TouchedDir {
  dir: string;
  /** A file-edit tool targeted this directory; command cwd alone only proves reading. */
  edited: boolean;
  /** Earliest tool-use time seen for this directory, when the row carried one. */
  firstSeenAt: number | null;
}

const PI_EDIT_TOOL_NAMES = new Set(['edit', 'write']);

/**
 * Every directory a task worked in, newest first: command cwd / leading `cd`
 * (Codex `exec`, Claude `Bash`, Pi `bash`), and file-edit targets (Claude
 * Edit/Write, Codex `file_change`, Pi `edit`/`write`). Review uses this to find
 * all repositories a deliverable spans; unlike the sidebar resolver it keeps
 * older directories, and it records whether the task edited there, because a
 * checkout the task only read must not be reviewed as its work.
 */
export function collectTouchedDirs(
  rows: ReadonlyArray<{ content: string; createdAt?: number }>,
  pathPlatform: NodeJS.Platform = process.platform,
): TouchedDir[] {
  const byDir = new Map<string, TouchedDir>();
  const add = (candidate: string | null, edited: boolean, createdAt: number | undefined) => {
    if (!candidate) return;
    let resolved: string;
    try {
      resolved = path.resolve(candidate);
    } catch {
      return;
    }
    const at = typeof createdAt === 'number' && Number.isFinite(createdAt) ? createdAt : null;
    const existing = byDir.get(resolved);
    if (!existing) {
      byDir.set(resolved, { dir: resolved, edited, firstSeenAt: at });
      return;
    }
    existing.edited ||= edited;
    if (at !== null && (existing.firstSeenAt === null || at < existing.firstSeenAt)) {
      existing.firstSeenAt = at;
    }
  };
  for (const row of rows) {
    const touch = extractTouch(row.content, pathPlatform);
    add(touch.commandDir, false, row.createdAt);
    for (const filePath of touch.editedFiles) add(path.dirname(filePath), true, row.createdAt);
  }
  return [...byDir.values()];
}

function extractTouch(
  content: string,
  pathPlatform: NodeJS.Platform,
): { commandDir: string | null; editedFiles: string[] } {
  let obj: unknown;
  try {
    obj = JSON.parse(content);
  } catch {
    return { commandDir: null, editedFiles: [] };
  }
  if (!obj || typeof obj !== 'object') return { commandDir: null, editedFiles: [] };
  const toolName = (obj as { toolName?: unknown }).toolName;
  const input = (obj as { input?: unknown }).input as Record<string, unknown> | null | undefined;
  if (typeof toolName !== 'string' || !input || typeof input !== 'object') {
    return { commandDir: null, editedFiles: [] };
  }
  const absolute = (value: unknown): string | null =>
    typeof value === 'string' && path.isAbsolute(value) ? posixDriveToWin32(value, pathPlatform) : null;

  if (EDIT_TOOL_NAMES.has(toolName)) {
    const filePath = absolute(input.file_path);
    return { commandDir: null, editedFiles: filePath ? [filePath] : [] };
  }
  if (PI_EDIT_TOOL_NAMES.has(toolName)) {
    // Pi stores edit/write targets in `path`; relative paths stay in the task directory.
    const filePath = absolute(input.path);
    return { commandDir: null, editedFiles: filePath ? [filePath] : [] };
  }
  if (toolName === 'file_change') {
    const changes = Array.isArray(input.changes) ? input.changes : [];
    return {
      commandDir: null,
      editedFiles: changes.flatMap((change) => {
        const filePath = absolute((change as { path?: unknown } | null)?.path);
        return filePath ? [filePath] : [];
      }),
    };
  }
  // Pi's lowercase `bash` has the same command shape as Claude's `Bash`.
  if (toolName === 'bash') {
    return {
      commandDir: typeof input.command === 'string' ? extractLeadingCdDir(input.command, pathPlatform) : null,
      editedFiles: [],
    };
  }
  return { commandDir: extractDirCandidate(content, pathPlatform), editedFiles: [] };
}

async function queryTouchedDirTelemetryRows(
  sessionId: string,
): Promise<Array<{ content: string; createdAt: number }>> {
  const rows: Array<{ content: string; createdAt: number }> = [];
  let before: { createdAt: number; rowid: number } | undefined;
  while (rows.length < MAX_LINKED_WORKTREE_SCAN) {
    const page = await queryRecentToolUseContentRows(sessionId, { limit: SCAN_LIMIT, before });
    if (page.length === 0) break;
    for (const row of page) rows.push({ content: row.content, createdAt: row.createdAt });
    const last = page[page.length - 1];
    before = { createdAt: last.createdAt, rowid: last.rowid };
    if (page.length < SCAN_LIMIT) break;
  }
  return rows;
}

/** Live wrapper for {@link collectTouchedDirs}. Never throws: no telemetry is an empty list. */
export async function listSessionTouchedDirsLive(sessionId: string): Promise<TouchedDir[]> {
  try {
    return collectTouchedDirs(await queryTouchedDirTelemetryRows(sessionId));
  } catch (err) {
    log.warn('query touched dirs failed (no telemetry)', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

/**
 * 侧栏 worktree 徽标专用:在遥测目录里找**仍然活着的 linked worktree**。
 * 与 resolveSessionGitDir 不同——后者只看最近一次 git 目录、删了不往回翻(防主仓冒充)。
 * 这里要的是「任务里用过、现在还在」:跳过主 checkout,继续看更早的候选,直到目录没了。
 */
export async function findLiveLinkedWorktree(
  sessionId: string,
  deps: FindLiveLinkedWorktreeDeps,
): Promise<{ workdir: string; branch: string | null } | null> {
  const contents = await deps.recentToolUseContents(sessionId);
  for (const dir of collectUniqueTelemetryDirs(contents)) {
    deps.signal?.throwIfAborted();
    const root = await deps.resolveLinkedWorktreeRoot(dir);
    if (!root) continue;
    // The resolver may canonicalize a nested candidate to its repository root; that root is what
    // the caller will receive, so it must pass the same boundary before anything is returned.
    if (!(await authorized(deps.authorizeDir, root))) continue;
    const head = await deps.probeGitDir(root);
    return {
      workdir: root,
      branch: head?.kind === 'branch' ? head.branch : null,
    };
  }
  return null;
}

/** Resolve the current worktree binding before historical tool-use telemetry. */
export async function resolveSessionGitDir(
  input: {
    sessionId: string;
    fallbackWorktreePath: string | null;
    fallbackWorkingDir: string | null;
    /** Worker inheritance follows the Agent's latest tool directory. */
    preferSelectedWorktree?: boolean;
  },
  deps: ResolveSessionGitDirDeps,
): Promise<SessionGitDirResult> {
  // 1) 遥测:最近一条能产出候选目录的 tool-use(跳过 Read/Bash/脏 JSON 等无候选的)。
  const contents = await deps.recentToolUseContents(input.sessionId);
  let candidate: string | null = null;
  for (const content of contents) {
    const cand = extractDirCandidate(content);
    if (cand) {
      candidate = cand;
      break;
    }
  }
  const preferSelectedWorktree = input.preferSelectedWorktree !== false;
  // A persisted worktree path can outlive its checkout. readGitHead alone may
  // resolve an ancestor repository, so verify the linked worktree first.
  const liveWorktreePath = input.fallbackWorktreePath &&
    (!deps.isLinkedWorktree || await deps.isLinkedWorktree(input.fallbackWorktreePath).catch(() => false))
    ? input.fallbackWorktreePath : null;
  // The selected linked worktree is authoritative when tool history has no
  // directory or still points to another checkout. Matching telemetry already
  // provides a trusted branch, so it does not need another worktree probe.
  if (preferSelectedWorktree && input.fallbackWorkingDir &&
      (!candidate || path.resolve(candidate) !== path.resolve(input.fallbackWorkingDir)) && deps.isLinkedWorktree &&
      await deps.isLinkedWorktree(input.fallbackWorkingDir).catch(() => false)) {
    const head = await deps.probeGitDir(input.fallbackWorkingDir);
    if (head !== null) {
      return { workdir: path.resolve(input.fallbackWorkingDir), head, source: 'worktree' };
    }
  }

  // An app-managed worktree is likewise a live binding, not a telemetry fallback.
  if (preferSelectedWorktree && liveWorktreePath) {
    const head = await deps.probeGitDir(liveWorktreePath);
    if (head !== null) {
      return { workdir: path.resolve(liveWorktreePath), head, source: 'worktree' };
    }
  }

  if (candidate) {
    const head = await deps.probeGitDir(candidate);
    if (head !== null) {
      return { workdir: path.resolve(candidate), head, source: 'telemetry' };
    }
    // 最近的工作目录已不存在(worktree 删了)→ 不往回翻更早候选,落 fallback。
  }

  if (!preferSelectedWorktree && liveWorktreePath) {
    const head = await deps.probeGitDir(liveWorktreePath);
    if (head !== null) return { workdir: path.resolve(liveWorktreePath), head, source: 'worktree' };
  }

  // Ordinary project directory: tool-use can still identify a checkout entered via cd.
  if (input.fallbackWorkingDir) {
    const head = await deps.probeGitDir(input.fallbackWorkingDir);
    if (head !== null) {
      return { workdir: path.resolve(input.fallbackWorkingDir), head, source: 'workingDir' };
    }
  }

  return { workdir: null, head: null, source: null };
}

/** 查该 session 可见的 tool-use 消息 content,createdAt+rowid 降序、bounded(可见性同 prRefsStore)。 */
export async function queryRecentToolUseContentRows(
  sessionId: string,
  opts?: { limit?: number; before?: { createdAt: number; rowid: number } },
): Promise<Array<{ content: string; createdAt: number; rowid: number }>> {
  const db = getDbClient().drizzle;
  const [sessionRow] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const clearedAt = sessionRow?.clearedAt ?? null;
  const limit = opts?.limit ?? SCAN_LIMIT;

  const conds = [
    eq(messages.sessionId, sessionId),
    eq(messages.role, 'tool_use'),
    isNull(messages.rewindAt),
  ];
  if (clearedAt !== null) conds.push(gt(messages.createdAt, clearedAt));
  if (opts?.before) {
    const { createdAt, rowid } = opts.before;
    conds.push(
      or(
        lt(messages.createdAt, createdAt),
        and(eq(messages.createdAt, createdAt), lt(messageRowid, rowid)),
      )!,
    );
  }

  return db
    .select({
      content: messages.content,
      createdAt: messages.createdAt,
      rowid: messageRowid,
    })
    .from(messages)
    .where(and(...conds))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(limit);
}

export async function queryRecentToolUseContents(sessionId: string): Promise<string[]> {
  const rows = await queryRecentToolUseContentRows(sessionId, { limit: SCAN_LIMIT });
  return rows.map((r) => r.content);
}

async function queryLinkedWorktreeTelemetryContents(
  sessionId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  const contents: string[] = [];
  let before: { createdAt: number; rowid: number } | undefined;
  while (contents.length < MAX_LINKED_WORKTREE_SCAN) {
    signal?.throwIfAborted();
    const page = await queryRecentToolUseContentRows(sessionId, {
      limit: SCAN_LIMIT,
      before,
    });
    if (page.length === 0) break;
    for (const row of page) contents.push(row.content);
    const last = page[page.length - 1];
    before = { createdAt: last.createdAt, rowid: last.rowid };
    if (page.length < SCAN_LIMIT) break;
  }
  return contents;
}

/**
 * Live wrapper used by remote probes: return only the newest telemetry-derived
 * directory, without touching the local filesystem. The path is meaningful on
 * the SSH host (or on the controlled device), so the caller must probe it there.
 */
export async function getSessionGitTelemetryCandidateLive(
  sessionId: string,
  pathPlatform: NodeJS.Platform = process.platform,
): Promise<string | null> {
  try {
    const contents = await queryRecentToolUseContents(sessionId);
    for (const content of contents) {
      const candidate = extractDirCandidate(content, pathPlatform);
      if (candidate) return candidate;
    }
  } catch (err) {
    log.warn('query remote git telemetry failed (no telemetry)', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return null;
}

/**
 * live 包装:用真实 DB + readGitHead 解析。DB 未就绪 / 查询失败时视为「无遥测」,
 * 静默落到 worktree / working_dir 兜底(永不抛错)。
 */
/**
 * How a Host read channel constrains the live wrappers: an unauthorized candidate is refused
 * before any filesystem probe, and the detection itself never repairs global trust.
 */
export interface LiveGitProbeOptions {
  /** Host read channels: refuse paths outside the owner's authorized roots before probing. */
  authorizeDir?: (dir: string) => Promise<boolean>;
  /** Host read channels: read-only directory detection sharing the request budget. */
  detect?: (dir: string) => Promise<DetectCwdResp>;
  /** Host read channels: a cancelled request stops probing further candidates. */
  signal?: AbortSignal;
  /** Host read channels: only deliver HEADs whose Git directory stays inside the account roots. */
  authorizeGitDir?: (gitDir: string) => Promise<boolean>;
}

async function authorized(
  authorizeDir: ((dir: string) => Promise<boolean>) | undefined,
  dir: string,
): Promise<boolean> {
  if (!authorizeDir) return true;
  try {
    return await authorizeDir(dir);
  } catch {
    return false;
  }
}

export async function resolveSessionGitDirLive(input: {
  sessionId: string;
  fallbackWorktreePath: string | null;
  fallbackWorkingDir: string | null;
  preferSelectedWorktree?: boolean;
}, options?: LiveGitProbeOptions): Promise<SessionGitDirResult> {
  const detect = options?.detect ?? detectCwd;
  const signal = options?.signal;
  const probe = async (dir: string) => {
    if (signal?.aborted) return null;
    if (!(await authorized(options?.authorizeDir, dir))) return null;
    return readGitHead(dir, { authorizeGitDir: options?.authorizeGitDir });
  };
  return resolveSessionGitDir(input, {
    recentToolUseContents: async (sid) => {
      try {
        return await queryRecentToolUseContents(sid);
      } catch (err) {
        log.warn('query recent tool-use failed (no telemetry)', {
          sessionId: sid,
          err: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    },
    // Tool-use candidates are caller-influenced text; only probe what this owner may read.
    probeGitDir: probe,
    isLinkedWorktree: async (dir) => {
      if (signal?.aborted) return false;
      try {
        if (!(await mayBeInsideLinkedWorktree(dir))) return false;
        const result = await detect(dir);
        return result.isGitRepo && result.isInsideWorktree;
      } catch {
        return false;
      }
    },
  });
}

/** 本机 Desktop 侧栏 worktree 徽标:遥测里仍活着的 linked worktree。永不抛错。 */
export async function findLiveLinkedWorktreeLive(
  sessionId: string,
  options?: LiveGitProbeOptions,
): Promise<{ workdir: string; branch: string | null } | null> {
  const detect = options?.detect ?? detectCwd;
  const signal = options?.signal;
  try {
    return await findLiveLinkedWorktree(sessionId, {
      authorizeDir: options?.authorizeDir,
      recentToolUseContents: async (sid) => {
        try {
          return await queryLinkedWorktreeTelemetryContents(sid, signal);
        } catch (error) {
          if (signal?.aborted) throw error;
          return [];
        }
      },
      resolveLinkedWorktreeRoot: async (dir) => {
        if (signal?.aborted) return null;
        try {
          if (!(await authorized(options?.authorizeDir, dir))) return null;
          if (!(await mayBeInsideLinkedWorktree(dir))) return null;
          const detected = await detect(dir);
          if (!detected.isInsideWorktree) return null;
          return detected.repoRoot ?? path.resolve(dir);
        } catch {
          return null;
        }
      },
      probeGitDir: async (dir) => {
        if (signal?.aborted) return null;
        if (!(await authorized(options?.authorizeDir, dir))) return null;
        return readGitHead(dir, { authorizeGitDir: options?.authorizeGitDir });
      },
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    log.warn('find live linked worktree failed', {
      sessionId,
      err: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Canonical identities for inheritance; directory preserves the caller's spelling. */
export interface WorkerProjectProbe extends WorkerProjectInfo {
  commonDir: string | null;
  checkoutRoot: string | null;
  realDirectory: string | null;
}

/** PR2 can reuse this same-repository gate without changing MCP defaults in PR1. */
export async function resolveWorkerInheritedDirectory(
  lead: { id: string; workingDir: string | null; worktreePath?: string | null },
  deps: {
    infer: typeof resolveSessionGitDirLive;
    probe: (dir: string) => Promise<WorkerProjectProbe>;
  },
): Promise<WorkerProjectProbe> {
  const recorded = await deps.probe(lead.workingDir ?? '');
  let inferred: SessionGitDirResult;
  try {
    inferred = await deps.infer({
      sessionId: lead.id,
      fallbackWorkingDir: lead.workingDir,
      fallbackWorktreePath: lead.worktreePath ?? null,
      preferSelectedWorktree: false,
    });
  } catch {
    return recorded;
  }
  if (
    inferred.source !== 'telemetry' ||
    !inferred.workdir ||
    inferred.workdir === recorded.directory ||
    !recorded.commonDir ||
    !recorded.checkoutRoot
  )
    return recorded;
  const samePath = (a: string, b: string) =>
    process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  const candidate = await deps.probe(inferred.workdir);
  if (
    !candidate.exists ||
    !candidate.commonDir ||
    !candidate.checkoutRoot ||
    !samePath(candidate.commonDir, recorded.commonDir) ||
    samePath(candidate.checkoutRoot, recorded.checkoutRoot)
  )
    return recorded;

  // Editing src/file.ts is evidence for its checkout, not a request to start in src.
  const checkout = { ...candidate, directory: candidate.checkoutRoot, realDirectory: candidate.checkoutRoot };
  if (!recorded.realDirectory) return checkout;
  const relative = path.relative(recorded.checkoutRoot, recorded.realDirectory);
  if (
    !relative ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    return checkout;
  const corresponding = await deps.probe(path.join(candidate.checkoutRoot, relative));
  // Keep a monorepo subproject when present, without crossing into a nested repository.
  return corresponding.exists &&
    corresponding.checkoutRoot &&
    corresponding.commonDir &&
    samePath(corresponding.checkoutRoot, candidate.checkoutRoot) &&
    samePath(corresponding.commonDir, candidate.commonDir)
    ? corresponding
    : checkout;
}

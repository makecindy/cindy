/**
 * 托管与个人全局 Skill 在执行环境里的目录视图与实时解析(控制端，只用于 Codex)。
 *
 * 任务在这台电脑、模型在另一台时，对方的 Codex 经执行环境在这台电脑上找项目 Skill：`<影子目录>/.agents/skills`
 * 与 `<影子目录>/.codex/skills` 先 `fs/getMetadata`，是目录才 `fs/canonicalize` 与 `fs/walk`，再按清单读各个
 * SKILL.md(Codex ext/skills/src/host_roots.rs；仓库 Skill 只经执行环境读，不读对方自己的磁盘)。这台电脑带过去的
 * 托管 Skill 与个人全局 Skill 只有逐个 Skill 目录的路径映射(`<影子目录>/.agents/skills/<名字>` → 这台的 Skill 目录)，
 * 上级目录映射到项目里的 `.agents/skills` / `.codex/skills`：项目里没有这个目录时 Codex 判为不存在，有的话 walk
 * 也只列出项目自己的 Skill，托管 Skill 与任务所在电脑的全局 Skill 一个都看不到(#13718)。
 *
 * 这里在 Skill 根目录(`<影子目录>/.agents/skills`、`<影子目录>/.codex/skills`)及其命名空间中间目录补齐：项目里
 * 没有这个目录时按空目录回答，walk 的结果里加上本任务托管 Skill 与个人全局 Skill 的目录与文件。个人全局 Skill
 * 直接复用启动同步时已通过配额、安全路径、停用过滤与凭证/受邀者规则的 `files` 清单，不再重扫磁盘；托管 Skill
 * 沿用 `listManagedSkillFiles`。同名冲突时，个人全局 Skill 让位于实时项目 Skill 并通知上层撤销个人别名（含
 * `fs/*`、`process/start`、`previousMirrorRoots` 与跨系统大小写重定向），确保发现、读写、命令与显式斜杠解析
 * 使用同一来源；托管 Skill 保持与路径映射一致。项目共用 .claude/skills 时也沿用该虚拟根。
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import yaml from 'js-yaml';

import { isShareCredentialPath } from '../credentials';
import { guestInstructionAsset } from '../host/guestIsolation';
import { listManagedSkillFiles } from '../managedSkillDigest';
import { REMOTE_AGENT_SYNC_FILE_BYTES } from '../wire';

export interface ManagedSkillOverlay {
  /** Skill 目录在对方电脑上的路径(影子目录下，对方的路径写法)。 */
  agentDir: string;
  /** 该 Skill 对应的全部有效虚拟目录前缀(含 `previousMirrorRoots` 历史路径)，用于统一实时让位判定。 */
  aliasDirs?: readonly string[];
  /** 所属 Skill 根目录在对方电脑上的路径(如 `<影子目录>/.agents/skills`)；缺省时取 `agentDir` 的直接父目录。 */
  rootDir?: string;
  /** 这台电脑上的 Skill 目录。 */
  localDir: string;
  /** 对应项目里同路径的本地目录(仅个人全局 Skill)：用于读取/写入/命令前实时检测项目同名目录。 */
  projectDir?: string;
  /** 对应项目里的 Skill 根目录(如 `<workingDir>/.agents/skills`)：用于跨系统大小写不敏感目录碰撞检测。 */
  projectRootDir?: string;
  /**
   * true 或省略：Cindy 托管 Skill（保持与路径映射一致，同名时覆盖项目条目，且要求根下存在 SKILL.md）；
   * false：任务电脑的个人全局 Skill（同名时以实时项目 Skill 为准）。
   */
  managed?: boolean;
  /**
   * 启动同步时已通过配额、安全路径、停用过滤与凭证/受邀者规则的相对文件清单(相对于 `agentDir`)。
   * 提供时直接按该清单构造 walk 条目与显式斜杠解析，不再重扫本机磁盘。
   */
  files?: readonly string[];
  /**
   * 启动同步时从已放行的 `personal.files` 解析的入口元数据（仅名称与入口文件名，不含默认提示）：
   * 同账号非全权档命中受限目录（如 `~/.codex/skills/*`）时，查询阶段不读取未授权磁盘文件、也不提前暴露
   * defaultPrompt，仅返回路径交由后续 `turn/start` 经 exec-server 闸门补弹确认卡。
   */
  syncedMeta?: { name: string; entryFile: string };
  /** 供应商分享的受邀者任务：无预同步清单时，扫描磁盘也跳过凭证类文件。 */
  skipCredentials?: boolean;
}

/** 被实时项目目录遮蔽的个人全局 Skill；跨系统大小写不同时带上项目真实目录用于定向旧虚拟路径。 */
export interface ShadowedPersonalOverlay {
  agentDir: string;
  redirectProjectDir?: string;
}

/** 要补齐结果的一条请求(按对方路径记，回包投影成对方路径后处理)。 */
export type ManagedSkillOverlayRequest =
  | { method: 'fs/getMetadata' | 'fs/canonicalize'; uri: string; path: string; linkTarget?: string }
  | { method: 'fs/walk'; uri: string; path: string; options: WalkOptions; overlays: ManagedSkillOverlay[] };

export interface ApplyManagedSkillOverlayOptions {
  /** 实时发现项目里已存在同名目录的个人全局 Skill，上层据此先撤销个人别名（必要时重定向到项目真实大小写）再回包。 */
  onPersonalShadowed?(shadowed: ShadowedPersonalOverlay[]): void;
  /** 实时确认项目同名目录已不存在的个人全局 Skill，上层据此恢复个人别名，避免同会话内永久失效。 */
  onPersonalRestored?(agentDirs: string[]): void;
}

export interface ResolvedLiveCodexSkill {
  name: string;
  path: string;
  defaultPrompt?: string;
}

export interface ResolveLiveCodexSkillResult {
  skill: ResolvedLiveCodexSkill | null;
  /** 扫描是否完整覆盖（未因预算耗尽或信号取消中断）；命中权限/凭证拒绝时仍为 true，防止盲回退。 */
  complete: boolean;
}

export interface ResolveLiveCodexSkillOptions {
  guest?: boolean;
  signal?: AbortSignal;
  /** 复用现有执行器权限闸门（如 `executor.check({ kind: 'read', path }).ok`），同时校验入口与策略文件的路径与真实目标。 */
  authorizeRead?(localPath: string): boolean;
  onPersonalShadowed?(shadowed: ShadowedPersonalOverlay[]): void;
  onPersonalRestored?(agentDirs: string[]): void;
}

interface WalkOptions {
  maxDepth: number;
  maxEntries: number;
  pruneHiddenDirectories: boolean;
}

const NOT_FOUND = -32004;
const MAX_LIVE_SKILL_DEPTH = 6;
const MAX_LIVE_SKILL_DIRS = 256;
const MAX_LIVE_SKILL_STATS = 512;
const MAX_LIVE_SKILL_READS = 128;
const MAX_LIVE_OVERLAY_READS = 128;
const MAX_SKILL_METADATA_BYTES = REMOTE_AGENT_SYNC_FILE_BYTES;
const LIVE_PROJECT_SKILL_ROOTS = ['.agents/skills', '.codex/skills'] as const;

/** 对方路径统一成 `/` 分隔、盘符前带 `/` 的写法(与 file URI 的 pathname 一致)，去掉结尾分隔符。 */
function toUriPath(agentPath: string): string {
  const slashed = agentPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(slashed) ? `/${slashed}` : slashed;
}

function uriPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    const url = new URL(uri);
    if (url.host) return null;
    return decodeURIComponent(url.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function toUri(pathname: string): string {
  const url = new URL('file:///');
  // pathname 的设置不转义 `%`：`50%41.md` 会被对方解成 `50A.md`。
  url.pathname = pathname.replace(/%/g, '%25');
  return url.href;
}

function isWindowsUriPath(pathname: string): boolean {
  return /^\/[A-Za-z]:(?:\/|$)/.test(pathname);
}

function normalizeUriPathForCompare(pathname: string): string {
  return isWindowsUriPath(pathname) ? pathname.toLowerCase() : pathname;
}

function sameUriPath(left: string, right: string): boolean {
  return normalizeUriPathForCompare(left) === normalizeUriPathForCompare(right);
}

function isStrictlyInside(target: string, dir: string): boolean {
  return normalizeUriPathForCompare(target).startsWith(`${normalizeUriPathForCompare(dir)}/`);
}

function overlayRootUriPath(overlay: ManagedSkillOverlay): string {
  if (overlay.rootDir) return toUriPath(overlay.rootDir);
  const dir = toUriPath(overlay.agentDir);
  return dir.slice(0, dir.lastIndexOf('/'));
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

function collectAllStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value.length > 0) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectAllStrings(item, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const entryValue of Object.values(value as Record<string, unknown>)) {
    collectAllStrings(entryValue, out);
  }
}

function stringMentionsOverlayDir(raw: string, dirUriPath: string): boolean {
  const caseInsensitive = isWindowsUriPath(dirUriPath);
  if (raw.startsWith('file://')) {
    const parsed = uriPath(raw);
    return parsed !== null && (sameUriPath(parsed, dirUriPath) || isStrictlyInside(parsed, dirUriPath));
  }
  const needle = dirUriPath.replace(/^\/([A-Za-z]:)/, '$1');
  const normalized = raw.replace(/\\/g, '/');
  const haystack = caseInsensitive ? normalized.toLowerCase() : normalized;
  const target = caseInsensitive ? needle.toLowerCase() : needle;
  let fromIndex = 0;
  for (;;) {
    const index = haystack.indexOf(target, fromIndex);
    if (index < 0) return false;
    const before = index > 0 ? normalized[index - 1] : undefined;
    const after = normalized[index + target.length];
    const beforeOk = before === undefined || !/[A-Za-z0-9._/-]/.test(before);
    const afterOk = after === undefined || !/[A-Za-z0-9._-]/.test(after);
    if (beforeOk && afterOk) return true;
    fromIndex = index + 1;
  }
}

/**
 * 解析项目里实际存在的同名目录路径。当运行端为 Windows 虚拟路径而控制端为区分大小写的 POSIX 时，
 * 逐级大小写不敏感查找并返回项目实际拼写路径（如 `Foo`），用于把旧的小写虚拟 URI 定向到真实项目目录。
 */
function resolveShadowingProjectDir(
  overlay: ManagedSkillOverlay,
  pathExists: (localPath: string) => boolean,
): string | null {
  if (!overlay.projectDir) return null;
  if (pathExists(overlay.projectDir)) return overlay.projectDir;
  if (!isWindowsUriPath(toUriPath(overlay.agentDir)) || !overlay.projectRootDir) return null;
  const rel = path.relative(overlay.projectRootDir, overlay.projectDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  let current = overlay.projectRootDir;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    let entries: string[];
    try {
      entries = fs.readdirSync(current);
    } catch {
      return null;
    }
    const matched = entries.find((name) => name.toLowerCase() === segment.toLowerCase());
    if (!matched) return null;
    current = path.join(current, matched);
  }
  return pathExists(current) ? current : null;
}

function buildShadowedEntry(overlay: ManagedSkillOverlay, actualProjectDir: string | null): ShadowedPersonalOverlay {
  return actualProjectDir && overlay.projectDir && actualProjectDir !== overlay.projectDir
    ? { agentDir: overlay.agentDir, redirectProjectDir: actualProjectDir }
    : { agentDir: overlay.agentDir };
}

/**
 * 转发 `fs/*` 与 `process/start` 请求前，检查参数（URI、路径、命令 argv、历史 `previousMirrorRoots`）是否
 * 指向某个个人全局 Skill：若项目里现已存在同名目录则返回应立刻让位的条目（跨系统大小写不同时带回项目
 * 真实目录），若项目同名目录已不存在则返回可恢复个人别名的 `agentDir`，避免同会话内永久失效。
 */
export function findPersonalOverlayTransitions(
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
  pathExists: (localPath: string) => boolean,
): { shadowed: ShadowedPersonalOverlay[]; restored: string[] } {
  const personal = overlays.filter((overlay) => overlay.managed === false && overlay.projectDir);
  if (!personal.length) return { shadowed: [], restored: [] };
  const strings: string[] = [];
  collectAllStrings(params, strings);
  if (!strings.length) return { shadowed: [], restored: [] };
  const shadowed: ShadowedPersonalOverlay[] = [];
  const restored: string[] = [];
  for (const overlay of personal) {
    const candidateDirs = [overlay.agentDir, ...(overlay.aliasDirs ?? [])].map(toUriPath);
    const mentioned = strings.some((text) => candidateDirs.some((dir) => stringMentionsOverlayDir(text, dir)));
    if (!mentioned) continue;
    const actualProjectDir = resolveShadowingProjectDir(overlay, pathExists);
    if (actualProjectDir) shadowed.push(buildShadowedEntry(overlay, actualProjectDir));
    else restored.push(overlay.agentDir);
  }
  return { shadowed, restored };
}

export function findShadowedPersonalOverlayDirs(
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
  pathExists: (localPath: string) => boolean,
): ShadowedPersonalOverlay[] {
  return findPersonalOverlayTransitions(params, overlays, pathExists).shadowed;
}

/**
 * 这条请求要不要补齐：路径正是某个托管或个人全局 Skill 所在的根目录或其命名空间中间目录
 * (Skill 目录本身及其内部由路径映射读真实文件)。
 */
export function managedSkillOverlayRequest(
  method: unknown,
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
): ManagedSkillOverlayRequest | null {
  if (!overlays.length || (method !== 'fs/getMetadata' && method !== 'fs/canonicalize' && method !== 'fs/walk')) return null;
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  const uri = record.path;
  if (typeof uri !== 'string') return null;
  const target = uriPath(uri);
  if (!target) return null;
  const below = overlays.filter((overlay) => {
    const dir = toUriPath(overlay.agentDir);
    const root = overlayRootUriPath(overlay);
    return sameUriPath(root, target) || (isStrictlyInside(target, root) && isStrictlyInside(dir, target));
  });
  if (!below.length) return null;
  if (method !== 'fs/walk') {
    const suffix = '/.agents/skills';
    const linkTarget = method === 'fs/canonicalize' && record.sandbox == null && target.toLowerCase().endsWith(suffix)
      ? target.slice(0, -suffix.length) + '/.claude/skills'
      : undefined;
    return { method, uri, path: target, linkTarget };
  }
  const options = record.options && typeof record.options === 'object' ? record.options as Record<string, unknown> : {};
  return {
    method,
    uri,
    path: target,
    overlays: below,
    options: {
      maxDepth: nonNegativeInteger(options.maxDepth, Number.MAX_SAFE_INTEGER),
      maxEntries: nonNegativeInteger(options.maxEntries, Number.MAX_SAFE_INTEGER),
      pruneHiddenDirectories: options.pruneHiddenDirectories === true,
    },
  };
}

/** walk 会不会列出这一项：所在层数不超过上限，且(要求时)不在隐藏目录里面。 */
function walkReaches(relative: string[], options: WalkOptions): boolean {
  if (relative.length - 1 > options.maxDepth) return false;
  return !options.pruneHiddenDirectories || relative.slice(0, -1).every((part) => !part.startsWith('.'));
}

async function resolveOverlayFiles(overlay: ManagedSkillOverlay): Promise<readonly string[] | null> {
  if (overlay.files !== undefined) {
    const hasSkillEntry = overlay.managed === false
      ? overlay.files.some((file) => /(?:^|\/)SKILL\.md$/i.test(file))
      : overlay.files.includes('SKILL.md');
    return hasSkillEntry ? overlay.files : null;
  }
  const rawFiles = await listManagedSkillFiles(overlay.localDir);
  if (!rawFiles) return null;
  const files = overlay.skipCredentials
    ? (await Promise.all(rawFiles.map(async (file) => {
        if (isShareCredentialPath(file.local)) return null;
        try {
          if (isShareCredentialPath(await fsp.realpath(file.local))) return null;
        } catch {
          return null;
        }
        return file;
      }))).filter((file): file is NonNullable<typeof file> => file !== null)
    : rawFiles;
  const hasSkillEntry = overlay.managed === false
    ? files.some((file) => /(?:^|\/)SKILL\.md$/i.test(file.relative))
    : files.some((file) => file.relative === 'SKILL.md');
  // 读不全的 Skill 不列(与带过去时一致：要么整个，要么没有)。
  if (!hasSkillEntry) return null;
  return files.map((file) => file.relative);
}

async function overlayWalkEntries(
  request: Extract<ManagedSkillOverlayRequest, { method: 'fs/walk' }>,
  overlays: readonly ManagedSkillOverlay[],
  nativeKeys: ReadonlySet<string>,
  remainingBudget: number,
): Promise<{ entries: Array<{ path: string; kind: 'directory' | 'file' }>; truncated: boolean }> {
  const entries: Array<{ path: string; kind: 'directory' | 'file' }> = [];
  const seen = new Set<string>();
  const add = (pathname: string, kind: 'directory' | 'file'): boolean => {
    const key = normalizeUriPathForCompare(pathname);
    if (seen.has(key) || nativeKeys.has(key)) return true;
    const relative = pathname.slice(request.path.length + 1).split('/');
    if (!walkReaches(relative, request.options)) return true;
    if (entries.length >= remainingBudget) return false;
    seen.add(key);
    entries.push({ path: pathname, kind });
    return true;
  };
  for (const overlay of overlays) {
    const files = await resolveOverlayFiles(overlay);
    if (!files) continue;
    const dir = toUriPath(overlay.agentDir);
    const relativeDir = dir.slice(request.path.length + 1);
    const dirSegments = relativeDir ? relativeDir.split('/') : [];
    for (let index = 1; index <= dirSegments.length; index += 1) {
      if (!add(`${request.path}/${dirSegments.slice(0, index).join('/')}`, 'directory')) {
        return { entries, truncated: true };
      }
    }
    for (const file of files) {
      const segments = file.split('/');
      for (let index = 1; index < segments.length; index += 1) {
        if (!add(`${dir}/${segments.slice(0, index).join('/')}`, 'directory')) {
          return { entries, truncated: true };
        }
      }
      if (!add(`${dir}/${file}`, 'file')) {
        return { entries, truncated: true };
      }
    }
  }
  return { entries, truncated: false };
}

/**
 * 补齐一条回包(已投影成对方的路径)：上级目录在项目里不存在时按目录回答；walk 的结果里合入托管与个人全局
 * Skill 的清单(个人全局 Skill 遇同名项目目录时以项目为准并通知上层撤销个人别名，托管 Skill 保持与路径映射一致)。
 * 其余错误原样返回。
 */
export async function applyManagedSkillOverlay(
  request: ManagedSkillOverlayRequest,
  reply: Record<string, unknown>,
  options?: ApplyManagedSkillOverlayOptions,
): Promise<Record<string, unknown>> {
  const error = reply.error && typeof reply.error === 'object' ? reply.error as Record<string, unknown> : null;
  if (error && error.code !== NOT_FOUND) return reply;
  const rest = { ...reply };
  delete rest.error;
  if (request.method !== 'fs/walk') {
    if (!error) {
      // A hosted skill root is a virtual union. Keep its logical name when the
      // project shares the Claude directory so Codex scans the existing mount.
      // The scan still reaches the native exec-server through its usual gate.
      const result = reply.result as { path?: unknown } | undefined;
      return request.linkTarget && typeof result?.path === 'string'
        && (() => { const resolved = uriPath(result.path); return resolved !== null && sameUriPath(resolved, request.linkTarget); })()
        ? { ...reply, result: { ...result, path: request.uri } }
        : reply;
    }
    return {
      ...rest,
      result: request.method === 'fs/getMetadata'
        ? { isDirectory: true, isFile: false, isSymlink: false, size: 0, createdAtMs: 0, modifiedAtMs: 0 }
        : { path: request.uri },
    };
  }
  const result = !error && reply.result && typeof reply.result === 'object' ? reply.result as Record<string, unknown> : null;
  if (!error && !result) return reply;
  const entryPath = (entry: unknown): string | null => {
    const value = entry && typeof entry === 'object' ? (entry as { path?: unknown }).path : undefined;
    return typeof value === 'string' ? uriPath(value) : null;
  };
  const managedOverlayDirs = request.overlays
    .filter((overlay) => overlay.managed !== false)
    .map((overlay) => toUriPath(overlay.agentDir));
  const native = (Array.isArray(result?.entries) ? result.entries as unknown[] : []).filter((entry) => {
    const pathname = entryPath(entry);
    return !pathname || !managedOverlayDirs.some((dir) => sameUriPath(pathname, dir) || isStrictlyInside(pathname, dir));
  });
  const nativePathList = native.map(entryPath).filter((pathname): pathname is string => pathname !== null);
  const nativeKeys = new Set(nativePathList.map(normalizeUriPathForCompare));
  // 个人全局 Skill 不覆盖实时项目里已存在的同名目录；发现被覆盖时同步通知上层撤销个人别名并保留项目大小写重定向，
  // 项目同名目录已删除或改名时通知上层恢复个人别名，确保同会话内无需重连即可恢复。
  const effectiveOverlays: ManagedSkillOverlay[] = [];
  const shadowedPersonal: ShadowedPersonalOverlay[] = [];
  const restoredPersonal: string[] = [];
  for (const overlay of request.overlays) {
    if (overlay.managed !== false) {
      effectiveOverlays.push(overlay);
      continue;
    }
    const dir = toUriPath(overlay.agentDir);
    const actualProjectDir = resolveShadowingProjectDir(overlay, fs.existsSync);
    if (actualProjectDir || nativePathList.some((pathname) => sameUriPath(pathname, dir) || isStrictlyInside(pathname, dir))) {
      shadowedPersonal.push(buildShadowedEntry(overlay, actualProjectDir));
    } else {
      effectiveOverlays.push(overlay);
      restoredPersonal.push(overlay.agentDir);
    }
  }
  if (shadowedPersonal.length) options?.onPersonalShadowed?.(shadowedPersonal);
  if (restoredPersonal.length) options?.onPersonalRestored?.(restoredPersonal);
  if (native.length > request.options.maxEntries) {
    return {
      ...rest,
      result: {
        ...(result ?? {}),
        entries: native.slice(0, request.options.maxEntries),
        errors: Array.isArray(result?.errors) ? result.errors : [],
        truncated: true,
      },
    };
  }
  const overlayResult = await overlayWalkEntries(
    request,
    effectiveOverlays,
    nativeKeys,
    request.options.maxEntries - native.length,
  );
  const added = overlayResult.entries.map((entry) => ({ path: toUri(entry.path), kind: entry.kind }));
  const entries = [...native, ...added];
  const truncated = result?.truncated === true || overlayResult.truncated;
  return { ...rest, result: { ...(result ?? {}), entries, errors: Array.isArray(result?.errors) ? result.errors : [], truncated } };
}

function isTooBroadLiveDir(realDir: string): boolean {
  if (path.dirname(realDir) === realDir) return true;
  const resolvedHome = path.resolve(os.homedir());
  const relative = path.relative(realDir, resolvedHome);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function directSkillEntryName(dir: string): Promise<string | null> {
  for (const name of ['SKILL.md', 'skill.md']) {
    try {
      if ((await fsp.stat(path.join(dir, name))).isFile()) return name;
    } catch {
      // 不存在则尝试下一个写法。
    }
  }
  return null;
}

function joinAgentPath(base: string, ...segments: string[]): string {
  const trimmed = base.replace(/[\\/]+$/, '');
  const sep = /^[A-Za-z]:|^\\\\/.test(trimmed) && trimmed.includes('\\') ? '\\' : '/';
  return [trimmed, ...segments.flatMap((part) => part.split(/[\\/]+/).filter(Boolean))].join(sep);
}

function parseSkillNameFromMarkdown(text: string, fallbackDirName: string): string {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (match) {
    try {
      const parsed = yaml.load(match[1]);
      if (parsed && typeof parsed === 'object' && typeof (parsed as { name?: unknown }).name === 'string') {
        const trimmed = (parsed as { name: string }).name.trim();
        if (trimmed) return trimmed;
      }
    } catch {
      // frontmatter 无法解析时退回目录名。
    }
  }
  return fallbackDirName;
}

function parseDefaultPromptFromYaml(rawYaml: string): string | undefined {
  try {
    const parsed = yaml.load(rawYaml);
    const iface = parsed && typeof parsed === 'object' ? (parsed as { interface?: unknown }).interface : undefined;
    if (iface && typeof iface === 'object') {
      const prompt = (iface as { default_prompt?: unknown; defaultPrompt?: unknown }).default_prompt
        ?? (iface as { default_prompt?: unknown; defaultPrompt?: unknown }).defaultPrompt;
      if (typeof prompt === 'string' && prompt.trim()) return prompt.trim();
    }
  } catch {
    // 非法 YAML 不提取 defaultPrompt。
  }
  return undefined;
}

/** 从已放行的同步文件内容中提取 Skill 名称与入口文件名（纯内存解析，不触盘，不提前暴露策略正文）。 */
export function parseSyncedSkillMeta(
  entryFile: string,
  skillMdUtf8: string,
  fallbackDirName: string,
): { name: string; entryFile: string } {
  const name = parseSkillNameFromMarkdown(skillMdUtf8, fallbackDirName);
  return { name, entryFile };
}

/** 校验并读取单个 Skill 元数据文件（入口或策略）：同时过过宽目录、凭证路径（含 realpath）与执行器权限上限。 */
async function readAuthorizedSkillFile(
  file: string,
  options: { guest: boolean; authorizeRead?: (localPath: string) => boolean },
): Promise<Buffer | null> {
  try {
    const stat = await fsp.stat(file);
    if (!stat.isFile() || stat.size > MAX_SKILL_METADATA_BYTES) return null;
    const realFile = await fsp.realpath(file);
    if (isTooBroadLiveDir(path.dirname(realFile))) return null;
    if (options.guest && (isShareCredentialPath(file) || isShareCredentialPath(realFile))) return null;
    if (options.authorizeRead && (!options.authorizeRead(file) || !options.authorizeRead(realFile))) return null;
    const data = await fsp.readFile(realFile);
    return data.length <= MAX_SKILL_METADATA_BYTES ? data : null;
  } catch {
    return null;
  }
}

type MatchDirOutcome =
  | { kind: 'matched'; skill: ResolvedLiveCodexSkill }
  | { kind: 'blocked' }
  | { kind: 'miss' };

async function matchLiveSkillDir(
  requestedName: string,
  localDir: string,
  entryName: string,
  agentSkillDir: string,
  options: { guest: boolean; authorizeRead?: (localPath: string) => boolean; signal?: AbortSignal },
): Promise<MatchDirOutcome> {
  if (options.signal?.aborted) return { kind: 'miss' };
  const entryFile = path.join(localDir, entryName);
  const raw = await readAuthorizedSkillFile(entryFile, options);
  if (!raw || options.signal?.aborted) return { kind: 'miss' };
  if (options.guest && guestInstructionAsset({ path: entryName, data: raw.toString('base64') }).length === 0) {
    const blockedName = parseSkillNameFromMarkdown(raw.toString('utf8'), path.basename(localDir));
    return blockedName.toLowerCase() === requestedName.toLowerCase() ? { kind: 'blocked' } : { kind: 'miss' };
  }
  const skillName = parseSkillNameFromMarkdown(raw.toString('utf8'), path.basename(localDir));
  if (skillName.toLowerCase() !== requestedName.toLowerCase()) return { kind: 'miss' };

  // 若存在 `agents/openai.yaml`，同样必须经过真实路径凭证检查与 ExecutorGate 授权；任一不通过则权威拒绝（fail-closed，不回退快照）。
  const policyFile = path.join(localDir, 'agents', 'openai.yaml');
  let hasPolicy = false;
  try {
    await fsp.lstat(policyFile);
    hasPolicy = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return { kind: 'blocked' };
  }
  let defaultPrompt: string | undefined;
  if (hasPolicy) {
    const policyRaw = await readAuthorizedSkillFile(policyFile, options);
    if (!policyRaw || options.signal?.aborted) return { kind: 'blocked' };
    defaultPrompt = parseDefaultPromptFromYaml(policyRaw.toString('utf8'));
  }
  return {
    kind: 'matched',
    skill: {
      name: skillName,
      path: joinAgentPath(agentSkillDir, entryName),
      ...(defaultPrompt ? { defaultPrompt } : {}),
    },
  };
}

/**
 * 面向远端 Codex 显式 `/skill` 的实时解析（控制端）：直接读取任务电脑上的实时项目 Skill 目录与当前有效
 * 个人全局 / 托管 Skill overlay，避免运行中项目新增或改名 Skill 后仍命中启动快照里的旧路径或旧 defaultPrompt。
 * 所有入口与策略文件均受 `authorizeRead`（ExecutorGate）与真实路径凭证规则约束，且受取消信号与独立扫描上限保护；
 * 若扫描因上限或取消中断而未覆盖全部候选，返回 `complete: false` 避免将预算耗尽误判为权威“无匹配”。
 */
export async function resolveLiveCodexSkill(
  name: string,
  workingDir: string,
  shadowDir: string,
  overlays: readonly ManagedSkillOverlay[],
  options?: ResolveLiveCodexSkillOptions,
): Promise<ResolveLiveCodexSkillResult> {
  const requested = name.trim();
  const signal = options?.signal;
  if (!requested) return { skill: null, complete: true };
  if (signal?.aborted) return { skill: null, complete: false };
  const readOptions = { guest: options?.guest === true, authorizeRead: options?.authorizeRead, signal };
  const managedOverlayDirs = overlays
    .filter((overlay) => overlay.managed !== false)
    .map((overlay) => toUriPath(overlay.agentDir));
  const shadowUriBase = toUriPath(shadowDir);
  const personalOverlayRelMap = overlays
    .filter((overlay) => overlay.managed === false)
    .map((overlay) => {
      const dirUri = toUriPath(overlay.agentDir);
      const relativeDir = dirUri.toLowerCase().startsWith(`${shadowUriBase.toLowerCase()}/`)
        ? dirUri.slice(shadowUriBase.length + 1)
        : '';
      return { overlay, relLower: relativeDir.toLowerCase() };
    });

  const shadowedMap = new Map<string, ShadowedPersonalOverlay>();
  const recordProjectCollision = (relativeDir: string, actualLocalDir: string) => {
    const projLower = relativeDir.toLowerCase();
    for (const item of personalOverlayRelMap) {
      if (!item.relLower) continue;
      if (item.relLower === projLower || projLower.startsWith(`${item.relLower}/`) || item.relLower.startsWith(`${projLower}/`)) {
        const redirect = item.relLower === projLower ? actualLocalDir : resolveShadowingProjectDir(item.overlay, fs.existsSync);
        shadowedMap.set(item.overlay.agentDir, buildShadowedEntry(item.overlay, redirect));
      }
    }
  };
  const flushShadowed = () => {
    if (shadowedMap.size) options?.onPersonalShadowed?.([...shadowedMap.values()]);
  };

  let dirsVisited = 0;
  let statsUsed = 0;
  let projectReadsUsed = 0;
  let projectExhausted = false;

  // 1. 流式扫描实时项目 Skill（受目录数、stat 数、读取数与 signal 限制，命中或权限明确拒绝后立即返回）。
  const scanAndMatchProjectRoot = async (
    rootRelative: string,
    localDir: string,
    within: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<MatchDirOutcome> => {
    if (signal?.aborted) return { kind: 'miss' };
    if (depth > MAX_LIVE_SKILL_DEPTH) return { kind: 'miss' };
    if (dirsVisited >= MAX_LIVE_SKILL_DIRS) {
      projectExhausted = true;
      return { kind: 'miss' };
    }
    dirsVisited += 1;
    let realDir: string;
    try {
      realDir = await fsp.realpath(localDir);
    } catch {
      return { kind: 'miss' };
    }
    if (signal?.aborted || ancestors.has(realDir) || isTooBroadLiveDir(realDir)) return { kind: 'miss' };
    const inside = new Set(ancestors).add(realDir);
    if (within) {
      const entryName = await directSkillEntryName(localDir);
      if (entryName) {
        const relativeDir = `${rootRelative}/${within}`;
        recordProjectCollision(relativeDir, localDir);
        const agentDir = joinAgentPath(shadowDir, relativeDir);
        const uri = toUriPath(agentDir);
        if (!managedOverlayDirs.some((dir) => sameUriPath(uri, dir) || isStrictlyInside(uri, dir))) {
          if (projectReadsUsed >= MAX_LIVE_SKILL_READS) {
            projectExhausted = true;
            return { kind: 'miss' };
          }
          projectReadsUsed += 1;
          return matchLiveSkillDir(requested, localDir, entryName, agentDir, readOptions);
        }
        return { kind: 'miss' };
      }
    }
    let items: fs.Dirent[];
    try {
      items = await fsp.readdir(localDir, { withFileTypes: true });
    } catch {
      return { kind: 'miss' };
    }
    for (const item of items) {
      if (signal?.aborted) return { kind: 'miss' };
      if (dirsVisited >= MAX_LIVE_SKILL_DIRS || statsUsed >= MAX_LIVE_SKILL_STATS) {
        projectExhausted = true;
        return { kind: 'miss' };
      }
      if (item.name === '.git' || item.name === 'node_modules' || item.name.startsWith('.')) continue;
      const childLocal = path.join(localDir, item.name);
      statsUsed += 1;
      let stat: fs.Stats;
      try {
        stat = await fsp.stat(childLocal);
      } catch {
        continue;
      }
      if (!stat.isDirectory()) continue;
      const outcome = await scanAndMatchProjectRoot(
        rootRelative,
        childLocal,
        within ? `${within}/${item.name}` : item.name,
        depth + 1,
        inside,
      );
      if (outcome.kind !== 'miss') return outcome;
    }
    return { kind: 'miss' };
  };

  for (const rootRelative of LIVE_PROJECT_SKILL_ROOTS) {
    if (signal?.aborted) return { skill: null, complete: false };
    const outcome = await scanAndMatchProjectRoot(
      rootRelative,
      path.join(workingDir, ...rootRelative.split('/')),
      '',
      0,
      new Set(),
    );
    if (outcome.kind === 'matched') {
      flushShadowed();
      return { skill: outcome.skill, complete: !projectExhausted };
    }
    if (outcome.kind === 'blocked') {
      flushShadowed();
      return { skill: null, complete: !projectExhausted };
    }
  }

  // 检查剩余个人 overlay 是否有跨系统大小写或空目录碰撞，并立刻通知撤销；项目目录已移除的则恢复个人别名。
  const activePersonal: ManagedSkillOverlay[] = [];
  const restoredPersonal: string[] = [];
  for (const item of personalOverlayRelMap) {
    if (signal?.aborted) return { skill: null, complete: false };
    if (shadowedMap.has(item.overlay.agentDir)) continue;
    const actualProjectDir = resolveShadowingProjectDir(item.overlay, fs.existsSync);
    if (actualProjectDir) {
      shadowedMap.set(item.overlay.agentDir, buildShadowedEntry(item.overlay, actualProjectDir));
    } else {
      activePersonal.push(item.overlay);
      restoredPersonal.push(item.overlay.agentDir);
    }
  }
  flushShadowed();
  if (restoredPersonal.length) options?.onPersonalRestored?.(restoredPersonal);

  // 2. 个人全局与托管 Skill 使用独立额度，即使项目包含 128+ Skill 仍能正常解析全局/托管 Skill。
  let overlayReadsUsed = 0;
  let overlayExhausted = false;
  for (const overlay of activePersonal) {
    if (signal?.aborted) return { skill: null, complete: false };
    if (overlayReadsUsed >= MAX_LIVE_OVERLAY_READS) {
      overlayExhausted = true;
      break;
    }
    const entryFile = overlay.files
      ? overlay.files.find((file) => /^skill\.md$/i.test(file))
      : await directSkillEntryName(overlay.localDir);
    if (!entryFile) continue;
    // 同账号非全权档命中受限目录（如 ~/.codex/skills/*）：查询阶段不触盘读取未授权文件、也不提前带出 defaultPrompt，
    // 若与已同步元数据按名字匹配，仅返回虚拟路径交由后续 turn/start 经 exec-server 闸门补弹确认卡。
    const entryLocal = path.join(overlay.localDir, entryFile);
    if (!readOptions.guest && readOptions.authorizeRead && !readOptions.authorizeRead(entryLocal)) {
      if (overlay.syncedMeta && overlay.syncedMeta.name.toLowerCase() === requested.toLowerCase()) {
        return {
          skill: {
            name: overlay.syncedMeta.name,
            path: joinAgentPath(overlay.agentDir, overlay.syncedMeta.entryFile),
          },
          complete: !projectExhausted,
        };
      }
      continue;
    }
    overlayReadsUsed += 1;
    const outcome = await matchLiveSkillDir(requested, overlay.localDir, entryFile, overlay.agentDir, readOptions);
    if (outcome.kind === 'matched') return { skill: outcome.skill, complete: !projectExhausted };
    if (outcome.kind === 'blocked') return { skill: null, complete: !projectExhausted };
  }

  // 3. 托管 Skill（命中即返回；若项目扫描未完，带 complete: false 让运行端先校验同步目录里更高优先级的项目候选）。
  for (const overlay of overlays) {
    if (overlay.managed === false) continue;
    if (signal?.aborted) return { skill: null, complete: false };
    if (overlayReadsUsed >= MAX_LIVE_OVERLAY_READS) {
      overlayExhausted = true;
      break;
    }
    overlayReadsUsed += 1;
    const outcome = await matchLiveSkillDir(requested, overlay.localDir, 'SKILL.md', overlay.agentDir, readOptions);
    if (outcome.kind === 'matched') return { skill: outcome.skill, complete: !projectExhausted };
    if (outcome.kind === 'blocked') return { skill: null, complete: !projectExhausted };
  }

  return { skill: null, complete: !signal?.aborted && !projectExhausted && !overlayExhausted };
}

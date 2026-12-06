/**
 * Multibox（`git multibox`）托管 worktree 后端。
 *
 * Multibox 是 `git worktree` 的替代品：参数与 `git worktree add/remove` 相同，产物仍是
 * 普通 git worktree，但会从当前 checkout 克隆引擎缓存（Unity `Library/`、Rust `target/`
 * 等，同盘 ReFS/APFS 上用 reflink），省掉新工作区的重新导入与重新编译。
 *
 * 选择规则（零负优化路由）：
 *   1. 仓库根必须有 `.multibox.toml`，且未显式关闭（`enabled = false` 一律走原生 git worktree）。
 *   2. 若 `.multibox.toml` 仅有裸 `enabled = true`（无显式 `[carry]`/`[engines]`/`[finish]` 等配置），
 *      快速本地检测（纯 fs，无额外 git 子进程）确认仓库存在实际收益才启用：
 *      - `.worktreeinclude` / `.xdtworktreeinclude` 含有效条目，或
 *      - 本地存在可克隆的引擎缓存（Unity `ProjectSettings/ProjectVersion.txt` + `Library/`、
 *        Rust `Cargo.toml` + 已构建 `target/`、TypeScript `tsconfig*.json` + `*.tsbuildinfo`），或
 *      - 大型仓库索引（`.git/index` ≥ 10 MiB，避免全量 git checkout 解压开销）。
 *      无缓存的小仓库（仅裸 `enabled = true`）走 Cindy 原生分段检出，避免 0 收益前台等待。
 *   3. 本机能运行 `git multibox --version`（进程级 TTL 缓存，避免每次操作多 spawn 一次）。
 *
 * 按「是否启用」选，不按「是否失败」选：Multibox 报错时原样返回错误，不自动改用 `git worktree`
 * 重试（`-b` 建的分支可能已存在，重试只会制造更多错误）。
 *
 * 与原生流程的差异：
 *   - 不能带 `--no-checkout`：带上后 multibox 直接退回普通 `git worktree add`，一份缓存
 *     都不复制。因此 Multibox 一次给出完整目录，跳过 Cindy 的分段检出与后台全量 checkout。
 *   - 删除默认不带 `--wait`：multibox 在退出前会先把原目录原子 rename 到 `.multibox-trash-*`
 *     并注销 Git worktree 记录，因此返回时原路径已不存在（`lstat` 为 `ENOENT`）；真正的大目录
 *     unlink 交给后台 `__purge` 低优限流执行，避免前台满并发删文件阻塞回收队列或打满 APFS 锁。
 *     仅当调用方需要同步收回磁盘块时才显式传 `{ wait: true }`。
 *   - 安全语义与 `git worktree remove` 一致：不带 `-f` 时拒绝删除有改动的工作区，
 *     另外编辑器打开着该工作区时也会拒绝。
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';

import { gitExec } from './gitExec';
import { createLogger } from '../logger';

const log = createLogger('WorktreeMultibox');

export const MULTIBOX_CONFIG_FILE = '.multibox.toml';

/** `git multibox --version` 探测上限；只为防止异常卡住，正常几十毫秒返回。 */
const MULTIBOX_PROBE_TIMEOUT_MS = 10_000;

/** 探测成功缓存 5 分钟；失败缓存 1 分钟，方便用户在运行时安装或升级后尽快生效。 */
const MULTIBOX_PROBE_OK_TTL_MS = 5 * 60_000;
const MULTIBOX_PROBE_FAIL_TTL_MS = 60_000;

/** `.git/index` 达到该大小（约 ~100k+ 跟踪文件）时，即使暂无引擎缓存也值得走 Multibox APFS 克隆。 */
const LARGE_REPO_INDEX_BYTES = 10 * 1024 * 1024;

/** 深度 1 子目录引擎探测时跳过明显非项目目录，保证探测毫秒级完成。 */
const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.cindy-worktrees',
  '.xdt-worktrees',
  '.claude',
  '.sivi',
  '.agents',
  '.codex',
  '.next',
  '.nuxt',
  '.cache',
  '.turbo',
  '.venv',
  'venv',
  'node_modules',
  'Library',
  'Temp',
  'Logs',
  'Build',
  'Builds',
  'target',
  'dist',
  'out',
  'build',
  'vendor',
  'Pods',
  '__pycache__',
]);

export interface ParsedMultiboxConfig {
  /** Top-level `enabled` (defaults to true, matching multibox-core Config::default). */
  enabled: boolean;
  /** True when `.multibox.toml` declares explicit sections or non-`enabled` keys. */
  hasExplicitConfig: boolean;
  /** Engines explicitly disabled under `[engines]` (e.g. `unity = false`). */
  disabledEngines: ReadonlySet<string>;
}

/**
 * Strip a TOML `#` comment outside single/double-quoted strings.
 */
function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

/**
 * Lightweight parser for `.multibox.toml` aligned with `multibox-core/src/config.rs`.
 * Invalid or unrecognized lines fail open (never crash worktree creation).
 */
export function parseMultiboxConfig(text: string): ParsedMultiboxConfig {
  let enabled = true;
  let hasExplicitConfig = false;
  const disabledEngines = new Set<string>();
  let currentSection = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    // Table header: [carry], [engines], [finish], [[...]]
    const sectionMatch = /^\[{1,2}\s*([^\]]+?)\s*\]{1,2}$/.exec(line);
    if (sectionMatch) {
      currentSection = sectionMatch[1].trim().toLowerCase();
      hasExplicitConfig = true;
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim().replace(/^['"]|['"]$/g, '').toLowerCase();
    const val = line.slice(eqIdx + 1).trim();

    if (currentSection === '') {
      if (key === 'enabled') {
        if (val === 'false') enabled = false;
        else if (val === 'true') enabled = true;
      } else if (key.length > 0) {
        hasExplicitConfig = true;
      }
    } else {
      hasExplicitConfig = true;
      if (currentSection === 'engines') {
        if (val === 'false') disabledEngines.add(key);
        else if (val === 'true') disabledEngines.delete(key);
      }
    }
  }

  return { enabled, hasExplicitConfig, disabledEngines };
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(dirPath: string): Promise<boolean> {
  try {
    return (await fs.stat(dirPath)).isDirectory();
  } catch {
    return false;
  }
}

async function hasNonEmptyIncludeFile(baseRepo: string): Promise<boolean> {
  for (const name of ['.worktreeinclude', '.xdtworktreeinclude']) {
    try {
      const content = await fs.readFile(path.join(baseRepo, name), 'utf8');
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (trimmed && !trimmed.startsWith('#')) return true;
      }
    } catch {
      // missing or unreadable
    }
  }
  return false;
}

async function hasUnityCacheAt(dir: string): Promise<boolean> {
  if (!(await isFile(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt')))) {
    return false;
  }
  return isDirectory(path.join(dir, 'Library'));
}

async function hasCargoCacheAt(dir: string): Promise<boolean> {
  if (!(await isFile(path.join(dir, 'Cargo.toml')))) return false;
  const targetDir = path.join(dir, 'target');
  if (!(await isDirectory(targetDir))) return false;
  if (
    (await isFile(path.join(targetDir, 'CACHEDIR.TAG')))
    || (await isFile(path.join(targetDir, '.rustc_info.json')))
    || (await isDirectory(path.join(targetDir, 'debug', 'deps')))
    || (await isDirectory(path.join(targetDir, 'release', 'deps')))
  ) {
    return true;
  }
  return false;
}

async function hasTypeScriptBuildInfoAt(dir: string): Promise<boolean> {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return false;
  }
  let hasTsConfig = false;
  let hasBuildInfo = false;
  for (const name of names) {
    if (name.startsWith('tsconfig') && name.endsWith('.json')) hasTsConfig = true;
    if (name.endsWith('.tsbuildinfo')) hasBuildInfo = true;
    if (hasTsConfig && hasBuildInfo) return true;
  }
  return false;
}

async function isLargeGitIndex(baseRepo: string): Promise<boolean> {
  try {
    const stat = await fs.stat(path.join(baseRepo, '.git', 'index'));
    return stat.isFile() && stat.size >= LARGE_REPO_INDEX_BYTES;
  } catch {
    return false;
  }
}

/**
 * Fast, pure-filesystem check (<2ms) for whether a repository with a bare
 * `enabled = true` `.multibox.toml` will actually benefit from Multibox
 * (engine caches on disk, `.worktreeinclude` entries, or a large Git index).
 * Small zero-cache repos skip Multibox so Cindy's sub-second staged checkout
 * is never regressed.
 */
export async function hasMultiboxBenefit(
  baseRepo: string,
  config: Pick<ParsedMultiboxConfig, 'disabledEngines'>,
): Promise<boolean> {
  if (await hasNonEmptyIncludeFile(baseRepo)) return true;
  if (await isLargeGitIndex(baseRepo)) return true;

  const checkUnity = !config.disabledEngines.has('unity');
  const checkCargo = !config.disabledEngines.has('cargo');
  const checkTs = !config.disabledEngines.has('typescript');

  const checkDir = async (dir: string): Promise<boolean> => {
    if (checkUnity && (await hasUnityCacheAt(dir))) return true;
    if (checkCargo && (await hasCargoCacheAt(dir))) return true;
    if (checkTs && (await hasTypeScriptBuildInfoAt(dir))) return true;
    return false;
  };

  if (await checkDir(baseRepo)) return true;

  // Check depth-1 subdirectories (e.g. `Client/` for Unity, `backend/` for Cargo).
  try {
    const entries = await fs.readdir(baseRepo, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      if (await checkDir(path.join(baseRepo, entry.name))) return true;
    }
  } catch {
    // ignore unreadable repo root
  }

  return false;
}

// ── Binary availability probe (with process-level TTL cache) ───────────────

export interface MultiboxProbeResult {
  available: boolean;
  version: string | null;
}

interface ProbeCacheEntry extends MultiboxProbeResult {
  checkedAt: number;
}

let probeCache: ProbeCacheEntry | null = null;
let probeCacheEnabledOverride: boolean | null = null;

function isProbeCacheEnabled(): boolean {
  if (probeCacheEnabledOverride !== null) return probeCacheEnabledOverride;
  // Bypass cross-test cache pollution in Vitest suites that re-mock gitExec per test.
  return process.env.VITEST !== 'true';
}

/** Clear the cached `git multibox --version` probe result (e.g. after auto-update). */
export function invalidateMultiboxProbeCache(): void {
  probeCache = null;
}

/** Test-only toggle for explicitly testing probe TTL caching under Vitest. */
export function setMultiboxProbeCacheEnabledForTests(enabled: boolean | null): void {
  probeCacheEnabledOverride = enabled;
  probeCache = null;
}

export function parseMultiboxVersionOutput(stdout: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(stdout);
  return match ? match[1] : null;
}

/**
 * Probe whether `git multibox` is installed and return its semantic version if parseable.
 * Results are cached in-process (5 min on success, 1 min on failure).
 */
export async function probeMultiboxVersion(
  cwd?: string,
  options?: { forceRefresh?: boolean },
): Promise<MultiboxProbeResult> {
  const useCache = isProbeCacheEnabled() && !options?.forceRefresh;
  if (useCache && probeCache) {
    const ttl = probeCache.available ? MULTIBOX_PROBE_OK_TTL_MS : MULTIBOX_PROBE_FAIL_TTL_MS;
    if (Date.now() - probeCache.checkedAt < ttl) {
      return { available: probeCache.available, version: probeCache.version };
    }
  }

  try {
    const { stdout } = await gitExec(['multibox', '--version'], cwd, {
      timeoutMs: MULTIBOX_PROBE_TIMEOUT_MS,
      repairSafeDirectory: false,
      spawnEnoentDiagnosticLevel: 'silent',
    });
    const result: MultiboxProbeResult = {
      available: true,
      version: parseMultiboxVersionOutput(stdout),
    };
    if (isProbeCacheEnabled()) {
      probeCache = { ...result, checkedAt: Date.now() };
    }
    return result;
  } catch (err) {
    log.info(
      `[multibox] git multibox is unavailable; using git worktree:`,
      err instanceof Error ? err.message : String(err),
    );
    const result: MultiboxProbeResult = { available: false, version: null };
    if (isProbeCacheEnabled()) {
      probeCache = { ...result, checkedAt: Date.now() };
    }
    return result;
  }
}

export interface ShouldUseMultiboxOptions {
  /**
   * Operation intent. Currently `create`, `restore`, and `remove` share the same
   * zero-regression routing so small bare-`enabled = true` repos never pay
   * Multibox spawn overhead on either creation or removal.
   */
  purpose?: 'create' | 'restore' | 'remove';
}

/**
 * 仓库根有有效 `.multibox.toml`（未设 `enabled = false` 且有显式配置或本地缓存/大仓收益）
 * 且本机装了 `git multibox` 时返回 true。
 */
export async function shouldUseMultibox(
  baseRepo: string,
  options?: ShouldUseMultiboxOptions,
): Promise<boolean> {
  const configPath = path.join(baseRepo, MULTIBOX_CONFIG_FILE);
  let text: string;
  try {
    const stat = await fs.stat(configPath);
    if (!stat.isFile()) return false;
    text = await fs.readFile(configPath, 'utf8');
  } catch {
    return false;
  }

  const config = parseMultiboxConfig(text);
  if (!config.enabled) {
    log.info(`[multibox] ${MULTIBOX_CONFIG_FILE} has enabled=false for ${baseRepo}; using git worktree`);
    return false;
  }

  if (!config.hasExplicitConfig && !(await hasMultiboxBenefit(baseRepo, config))) {
    const purpose = options?.purpose ? ` (purpose=${options.purpose})` : '';
    log.info(
      `[multibox] skipping for ${baseRepo}${purpose}: bare enabled=true with no local caches or large index; using git worktree`,
    );
    return false;
  }

  const probe = await probeMultiboxVersion(baseRepo);
  return probe.available;
}

/**
 * `git multibox` 执行环境变量：通过 `GIT_CONFIG_*` 禁掉 `core.fsmonitor`。
 *
 * `git-multibox` 内部会再拉起 `git diff-tree` 等子进程，它们会继承环境变量而
 * 不一定会收到外层额外的 CLI 参数。主仓开了 `core.fsmonitor = true` 且
 * `git fsmonitor--daemon` 死锁时，这些子进程读 index 会永久卡在 IPC `read()`。
 * 在已有 `GIT_CONFIG_COUNT` 后追加条目，避免覆盖调用方其它配置。
 */
export function buildMultiboxGitEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const existing = Number.parseInt(baseEnv.GIT_CONFIG_COUNT ?? '', 10);
  const start = Number.isSafeInteger(existing) && existing > 0 ? existing : 0;
  return {
    GIT_CONFIG_COUNT: String(start + 1),
    [`GIT_CONFIG_KEY_${start}`]: 'core.fsmonitor',
    [`GIT_CONFIG_VALUE_${start}`]: 'false',
  };
}

/**
 * `git multibox add` 参数。与 buildWorktreeAddArgs 保持同一分支边界（`--no-track`），
 * 但去掉 `--no-checkout`（见文件头）；`--json` 让结果可解析。
 */
export function buildMultiboxAddArgs(
  branch: string,
  worktreePath: string,
  sourceBranch: string,
): string[] {
  return [
    '-c',
    'core.longpaths=true',
    'multibox',
    'add',
    '--json',
    '--no-track',
    '-b',
    branch,
    worktreePath,
    sourceBranch,
  ];
}

/** 恢复时在已有分支上重建目录：`git multibox add <path> <branch>`。 */
export function buildMultiboxRestoreArgs(worktreePath: string, branch: string, options: { detach?: boolean } = {}): string[] {
  return ['-c', 'core.longpaths=true', 'multibox', 'add', '--json', ...(options.detach ? ['--detach'] : []), worktreePath, branch];
}

/** Only the CLI's automatically carried local config may be extra to a saved file tree. */
export async function isCarriedMultiboxConfig(baseRepo: string, worktreePath: string, relative: string): Promise<boolean> {
  if (relative !== MULTIBOX_CONFIG_FILE) return false;
  try {
    const source = path.join(baseRepo, relative);
    const target = path.join(worktreePath, relative);
    const [sourceStat, targetStat] = await Promise.all([fs.lstat(source), fs.lstat(target)]);
    if (!sourceStat.isFile() || !targetStat.isFile()) return false;
    const [sourceBytes, targetBytes] = await Promise.all([fs.readFile(source), fs.readFile(target)]);
    return sourceBytes.equals(targetBytes);
  } catch { return false; }
}

/** Called only immediately after a fresh Multibox add, before any task can own the directory. */
export async function deferCarriedMultiboxConfig(baseRepo: string, worktreePath: string, snapshot: string): Promise<void> {
  let listed: string;
  try {
    // Legacy stash-form snapshots keep untracked files in the third parent.
    listed = (await gitExec(['ls-tree', '-r', '--name-only', '-z', `${snapshot}^3`, '--', MULTIBOX_CONFIG_FILE], baseRepo)).stdout;
  } catch { return; } // No untracked parent: retain the config and the ordinary apply/error path.
  if (!listed.split('\0').includes(MULTIBOX_CONFIG_FILE)) return;
  if (!(await isCarriedMultiboxConfig(baseRepo, worktreePath, MULTIBOX_CONFIG_FILE))) {
    throw new Error('Multibox configuration changed before snapshot restoration; preserving it');
  }
  // This byte-identical generated copy is reproducible from base. The user's saved
  // version takes its place during stash apply; the snapshot is retained on failure.
  await fs.unlink(path.join(worktreePath, MULTIBOX_CONFIG_FILE));
}

export interface MultiboxRemoveArgsOptions {
  force?: boolean;
  /**
   * Wait synchronously for `.multibox-trash-*` deletion before returning.
   * Defaults to `false` so `git multibox remove` detaches `<worktree>` atomically
   * and lets the detached `__purge` worker drain files at low CPU/disk priority.
   */
  wait?: boolean;
}

/**
 * `git multibox remove [--wait] [-f] <path>`：默认原子移出原目录并由后台 `__purge`
 * 低优清理，返回时原路径已不存在且 Git worktree 记录已清除。
 */
export function buildMultiboxRemoveArgs(
  worktreePath: string,
  opts: MultiboxRemoveArgsOptions = {},
): string[] {
  return [
    '-c',
    'core.longpaths=true',
    'multibox',
    'remove',
    ...(opts.wait ? ['--wait'] : []),
    ...(opts.force ? ['-f'] : []),
    worktreePath,
  ];
}

// ── Progress parsing & structured result ───────────────────────────────────

export type MultiboxProgressUpdate = WorktreeProvisioningProgress;

/**
 * Parse a single stderr line from `git multibox add` into a structured progress update.
 * Renderer formats all user-facing strings via i18n from these structured fields.
 * Examples emitted by `git-multibox`:
 *   - `multibox: cloning 1097082 files ...`
 *   - `multibox: 35.6%  390744/1097082 files  29.7/95.9 GiB  51s`
 *   - `multibox: 100.0%  1097082/1097082 files  95.9/95.9 GiB  in 58.2s`
 *   - `multibox: checking out ...`
 *   - `multibox: refreshing index ...`
 */
export function parseMultiboxProgressLine(rawLine: string): MultiboxProgressUpdate | null {
  const line = rawLine.trim();
  if (!line.toLowerCase().startsWith('multibox:')) return null;
  const body = line.slice('multibox:'.length).trim();
  if (!body) return null;

  const pctMatch = /^(\d+(?:\.\d+)?)%\s+(\d+)\/(\d+)\s+files(?:\s+([0-9.]+\/[0-9.]+\s+\S+))?/.exec(body);
  if (pctMatch) {
    const rawPct = Number(pctMatch[1]);
    const percent = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, Math.round(rawPct))) : undefined;
    const filesDone = Number(pctMatch[2]);
    const filesTotal = Number(pctMatch[3]);
    const bytesText = pctMatch[4]?.trim().slice(0, 48) || undefined;
    return {
      phase: percent === 100 ? 'checkout' : 'cloning',
      ...(percent !== undefined ? { percent } : {}),
      filesDone,
      filesTotal,
      ...(bytesText ? { bytesText } : {}),
    };
  }

  const cloningMatch = /^cloning\s+(\d+)\s+files/i.exec(body);
  if (cloningMatch) {
    return {
      phase: 'cloning',
      filesTotal: Number(cloningMatch[1]),
    };
  }

  if (/^checking out|^checked out/i.test(body)) {
    return { phase: 'checkout' };
  }

  if (/^refreshing index/i.test(body)) {
    return { phase: 'refreshing' };
  }

  return null;
}

interface RawMultiboxAddSummary {
  method?: unknown;
  filesystem?: unknown;
  seconds?: unknown;
  tracked?: { files?: unknown };
  cached?: { files?: unknown };
  environment?: unknown;
  warnings?: unknown;
}

export interface MultiboxAddSummary {
  method?: string;
  filesystem?: string;
  seconds?: number;
  trackedFiles?: number;
  cachedFiles?: number;
  environment: Record<string, string>;
  warnings: string[];
}

const MAX_MULTIBOX_WARNINGS = 10;
const MAX_MULTIBOX_WARNING_LENGTH = 500;

/**
 * Trim, deduplicate, and bound Multibox CLI warnings so they can be safely persisted
 * on `WorktreeMeta` and surfaced in UI toasts or MCP tool receipts.
 */
export function normalizeMultiboxWarnings(warnings: readonly unknown[]): string[] | undefined {
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const item of warnings) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const bounded =
      trimmed.length > MAX_MULTIBOX_WARNING_LENGTH
        ? `${trimmed.slice(0, MAX_MULTIBOX_WARNING_LENGTH - 1)}…`
        : trimmed;
    if (seen.has(bounded)) continue;
    seen.add(bounded);
    normalized.push(bounded);
    if (normalized.length >= MAX_MULTIBOX_WARNINGS) break;
  }
  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Parse the JSON summary emitted by `git multibox add --json`.
 * Returns null if stdout has no valid JSON summary line (never throws).
 */
export function parseMultiboxAddResult(stdout: string): MultiboxAddSummary | null {
  const line = stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .reverse()
    .find((s) => s.startsWith('{'));
  if (!line) return null;

  try {
    const raw = JSON.parse(line) as RawMultiboxAddSummary;
    const environment: Record<string, string> = {};
    if (raw.environment && typeof raw.environment === 'object' && !Array.isArray(raw.environment)) {
      for (const [k, v] of Object.entries(raw.environment as Record<string, unknown>)) {
        if (typeof k === 'string' && k.length > 0 && typeof v === 'string' && v.length > 0) {
          environment[k] = v;
        }
      }
    }
    const warnings = Array.isArray(raw.warnings)
      ? (normalizeMultiboxWarnings(raw.warnings) ?? [])
      : [];
    return {
      ...(typeof raw.method === 'string' ? { method: raw.method } : {}),
      ...(typeof raw.filesystem === 'string' ? { filesystem: raw.filesystem } : {}),
      ...(typeof raw.seconds === 'number' && Number.isFinite(raw.seconds) ? { seconds: raw.seconds } : {}),
      ...(typeof raw.tracked?.files === 'number' ? { trackedFiles: raw.tracked.files } : {}),
      ...(typeof raw.cached?.files === 'number' ? { cachedFiles: raw.cached.files } : {}),
      environment,
      warnings,
    };
  } catch {
    return null;
  }
}

/**
 * 记录 `--json` 结果：克隆方式、耗时、缓存数量、需要设置的环境变量名与警告。
 * 只用于诊断，解析失败不影响创建结果。
 */
export function logMultiboxAddResult(
  worktreePath: string,
  stdout: string,
  parsed?: MultiboxAddSummary | null,
): void {
  const summary = parsed !== undefined ? parsed : parseMultiboxAddResult(stdout);
  if (!summary) {
    const hasJsonLine = stdout.split(/\r?\n/).some((s) => s.trim().startsWith('{'));
    log.info(
      `[multibox] add completed for ${worktreePath} (${hasJsonLine ? 'unparseable JSON summary' : 'no JSON summary'})`,
    );
    return;
  }
  log.info(`[multibox] add completed for ${worktreePath}`, {
    method: summary.method,
    filesystem: summary.filesystem,
    seconds: summary.seconds,
    trackedFiles: summary.trackedFiles,
    cachedFiles: summary.cachedFiles,
    environment: Object.keys(summary.environment),
  });
  if (summary.warnings.length > 0) {
    log.warn(`[multibox] add warnings for ${worktreePath}:`, summary.warnings.slice(0, 10));
  }
}

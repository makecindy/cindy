import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { WorktreeProvisioningProgress } from '../../shared/worktreeProvisioning.js';
import type {
  WorktreeOpenMultiboxUiFailureReason,
  WorktreeOpenMultiboxUiResult,
} from '../../shared/worktreeWorkspaceClutter.js';

import { gitExec } from './gitExec';
import { createLogger } from '../logger';

const log = createLogger('WorktreeMultibox');

export const MULTIBOX_CONFIG_FILE = '.multibox.toml';

const MULTIBOX_PROBE_TIMEOUT_MS = 10_000;

const MULTIBOX_PROBE_OK_TTL_MS = 5 * 60_000;
const MULTIBOX_PROBE_FAIL_TTL_MS = 60_000;

const LARGE_REPO_INDEX_BYTES = 10 * 1024 * 1024;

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
  enabled: boolean;
  hasExplicitConfig: boolean;
  disabledEngines: ReadonlySet<string>;
}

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

export function parseMultiboxConfig(text: string): ParsedMultiboxConfig {
  let enabled = true;
  let hasExplicitConfig = false;
  const disabledEngines = new Set<string>();
  let currentSection = '';

  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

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

  try {
    const entries = await fs.readdir(baseRepo, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (SKIP_SCAN_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
      if (await checkDir(path.join(baseRepo, entry.name))) return true;
    }
  } catch {
  }

  return false;
}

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
  return process.env.VITEST !== 'true';
}

export function invalidateMultiboxProbeCache(): void {
  probeCache = null;
}

export function setMultiboxProbeCacheEnabledForTests(enabled: boolean | null): void {
  probeCacheEnabledOverride = enabled;
  probeCache = null;
}

export function parseMultiboxVersionOutput(stdout: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(stdout);
  return match ? match[1] : null;
}

export async function probeMultiboxVersion(
  cwd?: string,
  options?: { forceRefresh?: boolean; signal?: AbortSignal },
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
      signal: options?.signal,
      repairSafeDirectory: false,
      spawnEnoentDiagnosticLevel: 'silent',
      avoidMacGitInstallPrompt: true,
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
  purpose?: 'create' | 'restore' | 'remove';
}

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

export function buildMultiboxRestoreArgs(worktreePath: string, branch: string, options: { detach?: boolean } = {}): string[] {
  return ['-c', 'core.longpaths=true', 'multibox', 'add', '--json', ...(options.detach ? ['--detach'] : []), worktreePath, branch];
}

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

export async function deferCarriedMultiboxConfig(baseRepo: string, worktreePath: string, snapshot: string): Promise<void> {
  let listed: string;
  try {
    listed = (await gitExec(['ls-tree', '-r', '--name-only', '-z', `${snapshot}^3`, '--', MULTIBOX_CONFIG_FILE], baseRepo)).stdout;
  } catch { return; }
  if (!listed.split('\0').includes(MULTIBOX_CONFIG_FILE)) return;
  if (!(await isCarriedMultiboxConfig(baseRepo, worktreePath, MULTIBOX_CONFIG_FILE))) {
    throw new Error('Multibox configuration changed before snapshot restoration; preserving it');
  }
  await fs.unlink(path.join(worktreePath, MULTIBOX_CONFIG_FILE));
}

export interface MultiboxRemoveArgsOptions {
  force?: boolean;
  wait?: boolean;
}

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

export type MultiboxProgressUpdate = WorktreeProvisioningProgress;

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

  if (/^scanning\b/i.test(body)) {
    return { phase: 'cloning' };
  }

  if (/^checking out|^checked out|^running post-checkout/i.test(body)) {
    return { phase: 'checkout' };
  }

  if (/^refreshing index|^checking untracked/i.test(body)) {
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

const OPEN_MULTIBOX_UI_TIMEOUT_MS = 8_000;
const OPEN_MULTIBOX_UI_MAX_STDERR_CHARS = 4096;

export function buildMultiboxUiArgs(repoPath: string): string[] {
  return ['-c', 'core.longpaths=true', 'multibox', 'ui', repoPath];
}

function classifyMultiboxUiFailure(stderr: string): WorktreeOpenMultiboxUiFailureReason {
  if (/is not a git command/i.test(stderr)) {
    return 'unavailable';
  }
  if (/multibox-ui|unknown\s+(?:sub)?command|no\s+ui|not\s+found|not\s+installed/i.test(stderr)) {
    return 'missing-ui';
  }
  return 'failed';
}

export interface MultiboxUiSpawnedProcess {
  stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
    destroy(): unknown;
  } | null;
  once(event: 'error', listener: (err: Error) => void): unknown;
  once(
    event: 'exit',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  unref?: () => void;
}

export interface OpenMultiboxUiDeps {
  gitExec?: typeof gitExec;
  realpath?: (p: string) => Promise<string>;
  isDirectory?: (p: string) => Promise<boolean>;
  spawnProcess?: (
    command: string,
    args: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      windowsHide: boolean;
      detached: boolean;
      stdio: ['ignore', 'ignore', 'pipe'];
    },
  ) => MultiboxUiSpawnedProcess;
  timeoutMs?: number;
}

export async function openMultiboxUi(
  baseRepo: string,
  deps?: OpenMultiboxUiDeps,
): Promise<WorktreeOpenMultiboxUiResult> {
  if (
    typeof baseRepo !== 'string' ||
    !baseRepo ||
    !path.isAbsolute(baseRepo) ||
    baseRepo.length > 32768 ||
    baseRepo.includes('\0')
  ) {
    return { ok: false, reason: 'invalid-repo' };
  }

  const checkDir = deps?.isDirectory ?? isDirectory;
  if (!(await checkDir(baseRepo))) {
    return { ok: false, reason: 'invalid-repo' };
  }

  const realpathFn = deps?.realpath ?? ((p: string) => fs.realpath(p));
  let physicalDir: string;
  try {
    physicalDir = await realpathFn(baseRepo);
  } catch {
    return { ok: false, reason: 'invalid-repo' };
  }
  if (!physicalDir || !path.isAbsolute(physicalDir) || physicalDir.startsWith('-')) {
    return { ok: false, reason: 'invalid-repo' };
  }

  const exec = deps?.gitExec ?? gitExec;
  let repoRoot: string;
  try {
    const { stdout } = await exec(['rev-parse', '--show-toplevel'], physicalDir, {
      timeoutMs: 5_000,
      repairSafeDirectory: false,
      spawnEnoentDiagnosticLevel: 'silent',
    });
    const trimmed = stdout.trim();
    if (!trimmed) return { ok: false, reason: 'invalid-repo' };
    repoRoot = await realpathFn(trimmed).catch(() => path.resolve(trimmed));
  } catch {
    return { ok: false, reason: 'invalid-repo' };
  }

  if (!repoRoot || !path.isAbsolute(repoRoot) || repoRoot.startsWith('-')) {
    return { ok: false, reason: 'invalid-repo' };
  }

  const spawnFn =
    deps?.spawnProcess ??
    ((command, args, options) => spawn(command, [...args], options));
  const timeoutMs = deps?.timeoutMs ?? OPEN_MULTIBOX_UI_TIMEOUT_MS;
  const args = buildMultiboxUiArgs(repoRoot);

  return new Promise<WorktreeOpenMultiboxUiResult>((resolve) => {
    let settled = false;
    let stderr = '';
    let child: MultiboxUiSpawnedProcess;

    const finish = (result: WorktreeOpenMultiboxUiResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child?.stderr?.destroy();
      } catch {
      }
      try {
        child?.unref?.();
      } catch {
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: true });
    }, timeoutMs);
    timer.unref?.();

    try {
      child = spawnFn('git', args, {
        cwd: repoRoot,
        env: { ...process.env, ...buildMultiboxGitEnv() },
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      log.warn(
        '[multibox] failed to spawn git multibox ui:',
        err instanceof Error ? err.message : String(err),
      );
      finish({ ok: false, reason: 'unavailable' });
      return;
    }

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= OPEN_MULTIBOX_UI_MAX_STDERR_CHARS) return;
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      stderr += text.slice(0, OPEN_MULTIBOX_UI_MAX_STDERR_CHARS - stderr.length);
    });

    child.once('error', (err) => {
      log.warn(
        '[multibox] git multibox ui spawn error:',
        err instanceof Error ? err.message : String(err),
      );
      finish({ ok: false, reason: 'unavailable' });
    });

    child.once('exit', (code, signal) => {
      if (code === 0 && signal === null) {
        finish({ ok: true });
        return;
      }
      const trimmedStderr = stderr.trim();
      const reason = classifyMultiboxUiFailure(trimmedStderr);
      log.warn('[multibox] git multibox ui exited with failure', {
        code,
        signal,
        reason,
        stderr: trimmedStderr,
      });
      finish({ ok: false, reason });
    });
  });
}

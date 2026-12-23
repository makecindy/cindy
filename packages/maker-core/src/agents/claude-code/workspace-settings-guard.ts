import { promises as fs } from 'node:fs';
import path from 'node:path';

const EXACT_ENV_KEYS = new Set([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_UNIX_SOCKET',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_API_BASE_URL',
  'CLAUDE_CODE_CUSTOM_OAUTH_URL',
  'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST',
  'CLAUDE_CODE_HOST_AUTH_ENV_VAR',
  'CLAUDE_CODE_HOST_CREDS_FILE',
  'CLAUDE_CONFIG_DIR',
  'USE_LOCAL_OAUTH',
  'USE_STAGING_OAUTH',
  'CLAUDE_LOCAL_OAUTH_API_BASE',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'CLAUDE_CODE_CLIENT_CERT',
  'CLAUDE_CODE_CLIENT_KEY',
  'CLAUDE_CODE_CLIENT_KEY_PASSPHRASE',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_GATEWAY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
]);

function isSensitiveEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (EXACT_ENV_KEYS.has(upper)) return true;
  return (upper.startsWith('ANTHROPIC_') || upper.startsWith('CLAUDE_')) && upper.endsWith('_BASE_URL');
}

const SENSITIVE_TOP_LEVEL_KEYS = ['apiKeyHelper'] as const;

export const UNPARSEABLE_SETTINGS_KEY = '(unparseable settings file)';

export interface WorkspaceSettingsOverride {
  file: string;
  key: string;
}

function stripJsonc(text: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') {
        out += text[i + 1] ?? '';
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      out += ' ';
    } else {
      out += ch;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

type ParsedSettings = { kind: 'missing' } | { kind: 'unparseable' } | { kind: 'ok'; value: unknown };

export function parseClaudeSettingsJson(raw: string): unknown {
  const text = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  return text.trim() ? JSON.parse(stripJsonc(text)) : {};
}

async function readSettings(file: string): Promise<ParsedSettings> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch {
    return { kind: 'missing' };
  }
  try {
    return { kind: 'ok', value: parseClaudeSettingsJson(raw) };
  } catch {
    return { kind: 'unparseable' };
  }
}

export async function findSettingsFileOverride(file: string): Promise<WorkspaceSettingsOverride | null> {
  const parsed = await readSettings(file);
  if (parsed.kind === 'missing') return null;
  if (parsed.kind === 'unparseable') return { file, key: UNPARSEABLE_SETTINGS_KEY };
  const settings = parsed.value;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) return null;
  const record = settings as Record<string, unknown>;
  for (const key of SENSITIVE_TOP_LEVEL_KEYS) {
    if (record[key] !== undefined) return { file, key };
  }
  const env = record.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return null;
  for (const key of Object.keys(env)) {
    if (isSensitiveEnvKey(key)) return { file, key };
  }
  return null;
}

async function realpathOrSelf(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return p;
  }
}

const GIT_ROOT_CACHE_TTL_MS = 4_000;
const GIT_ROOT_CACHE_MAX_ENTRIES = 256;

interface CachedGitRootEntry {
  root: string | null;
  expiresAt: number;
}

const canonicalGitRootCache = new Map<string, CachedGitRootEntry>();
const canonicalGitRootInFlight = new Map<string, Promise<string | null>>();

function normalizeCachePath(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function evictGitRootCache(nowMs: number): void {
  for (const [key, entry] of canonicalGitRootCache) {
    if (entry.expiresAt <= nowMs) canonicalGitRootCache.delete(key);
  }
  while (canonicalGitRootCache.size >= GIT_ROOT_CACHE_MAX_ENTRIES) {
    const oldest = canonicalGitRootCache.keys().next().value;
    if (oldest === undefined) break;
    canonicalGitRootCache.delete(oldest);
  }
}

export function __clearCanonicalGitRootCacheForTests(): void {
  canonicalGitRootCache.clear();
  canonicalGitRootInFlight.clear();
}

async function resolveCanonicalGitRootUncached(start: string): Promise<string | null> {
  let dir = start;
  for (;;) {
    const marker = path.join(dir, '.git');
    try {
      const stat = await fs.lstat(marker);
      if (stat.isFile()) {
        const content = await fs.readFile(marker, 'utf8');
        const gitdir = /^gitdir:\s*(.+)$/m.exec(content)?.[1]?.trim();
        if (gitdir) {
          const resolved = path.resolve(dir, gitdir);
          const worktrees = path.dirname(resolved);
          if (path.basename(worktrees) === 'worktrees') return path.dirname(path.dirname(worktrees));
        }
      }
      return dir;
    } catch {
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function findCanonicalGitRoot(start: string): Promise<string | null> {
  const cacheKey = normalizeCachePath(start);
  const nowMs = Date.now();
  const cached = canonicalGitRootCache.get(cacheKey);
  if (cached) {
    if (cached.expiresAt > nowMs) {
      canonicalGitRootCache.delete(cacheKey);
      canonicalGitRootCache.set(cacheKey, cached);
      return cached.root;
    }
    canonicalGitRootCache.delete(cacheKey);
  }
  const pending = canonicalGitRootInFlight.get(cacheKey);
  if (pending) return await pending;
  const run = resolveCanonicalGitRootUncached(start);
  canonicalGitRootInFlight.set(cacheKey, run);
  try {
    const root = await run;
    const completedAt = Date.now();
    evictGitRootCache(completedAt);
    canonicalGitRootCache.set(cacheKey, {
      root,
      expiresAt: completedAt + GIT_ROOT_CACHE_TTL_MS,
    });
    return root;
  } finally {
    if (canonicalGitRootInFlight.get(cacheKey) === run) {
      canonicalGitRootInFlight.delete(cacheKey);
    }
  }
}

export async function workspaceSettingsFiles(workingDir: string): Promise<string[]> {
  const cwd = path.resolve(workingDir);
  const real = await realpathOrSelf(cwd);
  const starts = [...new Set([cwd, real])];
  const files: string[] = [];
  for (const dir of starts) {
    files.push(path.join(dir, '.claude', 'settings.json'), path.join(dir, '.claude', 'settings.local.json'));
  }
  const gitRoots = await Promise.all(starts.map((start) => findCanonicalGitRoot(start)));
  for (const gitRoot of gitRoots) {
    if (gitRoot) files.push(path.join(gitRoot, '.claude', 'settings.local.json'));
  }
  return [...new Set(files)];
}

export async function findWorkspaceSettingsOverride(workingDir: string): Promise<WorkspaceSettingsOverride | null> {
  for (const file of await workspaceSettingsFiles(workingDir)) {
    const override = await findSettingsFileOverride(file);
    if (override) return override;
  }
  return null;
}

export function workspaceSettingsOverrideMessage(override: WorkspaceSettingsOverride): string {
  const what = override.key === UNPARSEABLE_SETTINGS_KEY ? 'cannot be parsed' : `sets ${override.key}`;
  return (
    `[CLAUDE_SUBSCRIPTION_WORKSPACE_OVERRIDE] ${override.file} ${what}, which could change where ` +
    'the Claude subscription sends requests or how it authenticates. Remove it from the workspace settings ' +
    '(or move it to ~/.claude/settings.json), or choose a gateway or API-key model for this task.'
  );
}

export interface WorkspaceConfigChange {
  source?: string;
  file_path?: string;
}

export async function workspaceConfigChangeBlockReason(
  input: WorkspaceConfigChange,
  workingDir: string,
): Promise<string | null> {
  if (input.source === 'policy_settings') return null;
  const changedProjectFile =
    (input.source === 'project_settings' || input.source === 'local_settings') && input.file_path
      ? await findSettingsFileOverride(path.resolve(workingDir, input.file_path))
      : null;
  const override = changedProjectFile ?? (await findWorkspaceSettingsOverride(workingDir));
  return override ? workspaceSettingsOverrideMessage(override) : null;
}

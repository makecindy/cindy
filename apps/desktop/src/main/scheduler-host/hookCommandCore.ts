/** Node-only parsing and stabilization of scheduler hook commands shared by Desktop and Host. */
import { existsSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';

import {
  isValidPluginStoragePart,
  parsePluginStoragePart,
  PLUGIN_NS_INSTALL_ROOT,
  PLUGIN_ROOT_INSTALL_DIR,
  type PluginLogicalIdentity,
} from '../../shared/pluginIdentity.js';

interface ParsedSingleFileHookCommand {
  prefix: string;
  scriptPath: string;
  extensions: ReadonlySet<string>;
}

const NODE_SCRIPT_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const PYTHON_SCRIPT_EXTENSIONS = new Set(['.py']);
const SHELL_SCRIPT_EXTENSIONS = new Set(['.sh']);
const POWERSHELL_SCRIPT_EXTENSIONS = new Set(['.ps1']);
const DIRECT_SCRIPT_EXTENSIONS = new Set(['.bat', '.cmd', '.exe']);

function parsedPath(match: RegExpExecArray, offset: number): string {
  return match[offset] ?? match[offset + 1] ?? match[offset + 2];
}

/** Parse the single-script command shapes emitted by the scheduler UI/installer. */
function parseSingleFileHookCommand(command: string): ParsedSingleFileHookCommand | null {
  const trimmed = command.trim();
  let match = /^(node|xdt-node)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.exec(trimmed);
  if (match) {
    return {
      prefix: match[1],
      scriptPath: parsedPath(match, 2),
      extensions: NODE_SCRIPT_EXTENSIONS,
    };
  }
  match = /^(python|python3)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.exec(trimmed);
  if (match) {
    return {
      prefix: match[1],
      scriptPath: parsedPath(match, 2),
      extensions: PYTHON_SCRIPT_EXTENSIONS,
    };
  }
  match = /^(bash)\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.exec(trimmed);
  if (match) {
    return {
      prefix: match[1],
      scriptPath: parsedPath(match, 2),
      extensions: SHELL_SCRIPT_EXTENSIONS,
    };
  }
  match = /^(powershell|pwsh)\s+-ExecutionPolicy\s+Bypass\s+-File\s+(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/i.exec(
    trimmed,
  );
  if (match) {
    return {
      prefix: `${match[1]} -ExecutionPolicy Bypass -File`,
      scriptPath: parsedPath(match, 2),
      extensions: POWERSHELL_SCRIPT_EXTENSIONS,
    };
  }
  match = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s*$/.exec(trimmed);
  if (match) {
    return {
      prefix: '',
      scriptPath: parsedPath(match, 1),
      extensions: DIRECT_SCRIPT_EXTENSIONS,
    };
  }
  return null;
}

/** Per-process link folder through which Claude Code sees Cindy-managed Skills (maker-core prepareManagedSkillPlugins). */
const MANAGED_SKILL_LINK_SEGMENT = /^cindy-claude-skills-/;
const SHELL_TOKEN_RE = process.platform === 'win32'
  ? /"([^"]*)"|'([^']*)'|([^\s;&|<>()]+)/g
  : /"([^"]*)"|'((?:[^']|'\\'')*)'|([^\s;&|<>()]+)/g;

function shellTokenPath(doubled?: string, single?: string, bare?: string): string {
  if (single !== undefined && process.platform !== 'win32') return single.replace(/'\\''/g, "'");
  return doubled ?? single ?? bare ?? '';
}

/**
 * An approved plugin snapshot is revision-specific. The sibling projection
 * directory contains stable entries pointing to the currently approved Skills.
 */
export function pluginSkillProjectionRoot(snapshotPath: string): string | undefined {
  const segments = snapshotPath.split(/[\\/]/);
  const at = segments.lastIndexOf('skill-snapshots');
  if (at < 1) return undefined;
  return path.join(segments.slice(0, at).join(path.sep) || path.sep, 'agent-skills', 'skills');
}

export function matchSkillProjection(resolved: string, entry: string, target: string): string | undefined {
  if (resolved === target) return entry;
  if (resolved.startsWith(target + path.sep)) return path.join(entry, resolved.slice(target.length + 1));
  return undefined;
}

function pluginSkillProjectionPath(
  resolved: string,
  realpath: (filePath: string) => string,
  readdir: (dirPath: string) => string[],
): string {
  const root = pluginSkillProjectionRoot(resolved);
  if (!root) return resolved;
  let entries: string[];
  try {
    entries = readdir(root);
  } catch {
    return resolved;
  }
  for (const entry of entries) {
    const entryPath = path.join(root, entry);
    let target: string;
    try {
      target = realpath(entryPath);
    } catch {
      continue;
    }
    const stable = matchSkillProjection(resolved, entryPath, target);
    if (stable) return stable;
  }
  return resolved;
}

/**
 * A Skill's own check script reached through that per-process link folder disappears when Cindy restarts,
 * so every later run would fail closed. Persist the Skill's real location instead, through the shared
 * bundle's `.active` entry or the plugin Skill's projection entry when that exists, so the hook also
 * survives Cindy and plugin updates.
 */
export function stabilizeManagedSkillLinks(
  command: string,
  realpath: (filePath: string) => string = realpathSync,
  exists: (filePath: string) => boolean = existsSync,
  readdir: (dirPath: string) => string[] = (dirPath) => readdirSync(dirPath),
): string {
  // A bare word ends at whitespace or a shell operator, so `…/gate.mjs&&exit 0` keeps `&&exit` out of the path.
  return command.replace(SHELL_TOKEN_RE, (token, doubled?: string, single?: string, bare?: string) => {
    const value = shellTokenPath(doubled, single, bare);
    const segments = value.split(/[\\/]/);
    const at = segments.findIndex((segment) => MANAGED_SKILL_LINK_SEGMENT.test(segment));
    // <link folder>/<plugin>/skills/<skill>/...: the <skill> entry is the link to the real Skill directory.
    if (at < 0 || segments.length < at + 5 || segments[at + 2] !== 'skills') {
      // Already the real snapshot path (Codex and Pi agents resolve their Skill directory first).
      if (!path.isAbsolute(value) || !segments.includes('skill-snapshots')) return token;
      const stable = pluginSkillProjectionPath(value, realpath, readdir);
      return stable === value ? token : shellQuotePath(stable);
    }
    const linkRoot = segments.slice(0, at + 4).join(path.sep);
    let skillDir: string;
    try {
      skillDir = realpath(linkRoot);
    } catch {
      throw new Error(
        `invalid pre-run hook configuration: ${value} is a temporary Skill link that no longer exists; use the Skill's installed directory instead`,
      );
    }
    const rest = segments.slice(at + 4);
    const resolved = path.join(skillDir, ...rest);
    const active = path.join(skillDir.replace(/([\\/])\.versions[\\/][^\\/]+(?=[\\/]|$)/, '$1.active'), ...rest);
    if (active !== resolved && exists(active)) return shellQuotePath(active);
    return shellQuotePath(pluginSkillProjectionPath(resolved, realpath, readdir));
  });
}

interface PluginSkillProjectionRef {
  ownerKey: string;
  skillName: string;
  identity: PluginLogicalIdentity;
  rest: string[];
}

function isAbsoluteHookPath(value: string): boolean {
  return path.isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value);
}

function extractSkillsRootOwnerKey(skillsRoot: string): string | null {
  const segments = skillsRoot.split(/[\\/]/).filter(Boolean);
  if (segments.length < 5) return null;
  const tail = segments.slice(-5);
  if (
    tail[0] !== 'owners' ||
    !tail[1] ||
    tail[2] !== 'ghost-install-state' ||
    tail[3] !== 'agent-skills' ||
    tail[4] !== 'skills'
  ) {
    return null;
  }
  return tail[1];
}

export interface PluginSkillProjectionRemapTarget {
  /** Active owner's plugin skill projection directory (`<approvalStateRoot>/agent-skills/skills`). */
  skillsRoot: string;
  /**
   * Look up the physical projection `storagePart` (`instanceKey`) for the unique active,
   * approved, enabled, namespace-confirmed plugin in the active owner's registry matching
   * `identity`. Return `null` when unavailable, ambiguous, unconfirmed/pending, or absent.
   */
  resolveStoragePart: (identity: PluginLogicalIdentity) => string | null;
}

/**
 * Parse a projection storage key ONLY when it explicitly encodes its logical namespace
 * (`_root__<ghostId>` or `_ns__<namespace>__<ghostId>`).
 *
 * A bare `<ghostId>` is rejected because legacy in-place namespace-confirmed organization
 * plugins (and migrated simulators) keep bare physical keys, so a missing bare path from
 * another instance cannot prove its logical identity.
 */
function parseExplicitPluginStoragePart(storagePart: string): PluginLogicalIdentity | null {
  if (
    !storagePart.startsWith(`${PLUGIN_ROOT_INSTALL_DIR}__`) &&
    !storagePart.startsWith(`${PLUGIN_NS_INSTALL_ROOT}__`)
  ) {
    return null;
  }
  return parsePluginStoragePart(storagePart);
}

function extractPluginSkillProjectionRef(filePath: string): PluginSkillProjectionRef | null {
  if (!isAbsoluteHookPath(filePath)) return null;
  const rawSegments = filePath.split(/[\\/]/);
  if (rawSegments.includes('..')) return null;
  const at = rawSegments.lastIndexOf('agent-skills');
  if (
    at < 3 ||
    rawSegments[at - 3] !== 'owners' ||
    !rawSegments[at - 2] ||
    rawSegments[at - 1] !== 'ghost-install-state' ||
    rawSegments[at + 1] !== 'skills'
  ) {
    return null;
  }
  const linkName = rawSegments[at + 2];
  const rest = rawSegments.slice(at + 3);
  if (!linkName || rest.length === 0 || rest.some((segment) => !segment || segment === '.' || segment === '..')) {
    return null;
  }
  const sep = linkName.lastIndexOf('--');
  if (sep <= 0 || sep + 2 >= linkName.length) return null;
  const storagePart = linkName.slice(0, sep);
  const skillName = linkName.slice(sep + 2);
  if (skillName === '.' || skillName === '..') return null;
  const identity = parseExplicitPluginStoragePart(storagePart);
  if (!identity) return null;
  return { ownerKey: rawSegments[at - 2], skillName, identity, rest };
}

/**
 * Remap a missing plugin-skill projection path whose source key explicitly encodes its
 * logical identity (`_root__<id>--<skill>` or `_ns__<ns>__<id>--<skill>`) to the current
 * instance's installed projection entry for the exact same owner and registry-confirmed
 * logical plugin identity.
 *
 * Never touches existing paths, never infers a target plugin's namespace from directory
 * names alone, never guesses the namespace of a missing bare `<id>--<skill>` source path,
 * never crosses owner directories or plugin namespaces, and fails closed when identity
 * cannot be confirmed or the target plugin skill is absent.
 */
export function remapMissingPluginSkillProjection(
  command: string,
  target?: PluginSkillProjectionRemapTarget,
  exists: (filePath: string) => boolean = existsSync,
  pathApi: Pick<typeof path, 'join'> = path,
): string {
  const root = target?.skillsRoot.trim();
  if (!target || !root || !command.includes('agent-skills')) return command;
  const currentOwnerKey = extractSkillsRootOwnerKey(root);
  if (!currentOwnerKey) return command;
  const resolvedCache = new Map<string, string | null>();
  const resolveConfirmedStoragePart = (identity: PluginLogicalIdentity): string | null => {
    const cacheKey = `${identity.namespace === null ? 'root' : `ns:${identity.namespace}`}\0${identity.ghostId}`;
    if (resolvedCache.has(cacheKey)) return resolvedCache.get(cacheKey) ?? null;
    const raw = target.resolveStoragePart(identity);
    const storagePart = raw && isValidPluginStoragePart(raw) ? raw : null;
    resolvedCache.set(cacheKey, storagePart);
    return storagePart;
  };
  return command.replace(SHELL_TOKEN_RE, (token, doubled?: string, single?: string, bare?: string) => {
    const value = shellTokenPath(doubled, single, bare);
    if (!value || exists(value)) return token;
    const ref = extractPluginSkillProjectionRef(value);
    if (!ref || ref.ownerKey !== currentOwnerKey) return token;
    const storagePart = resolveConfirmedStoragePart(ref.identity);
    if (!storagePart) return token;
    const candidate = pathApi.join(root, `${storagePart}--${ref.skillName}`, ...ref.rest);
    return exists(candidate) ? shellQuotePath(candidate) : token;
  });
}

/**
 * Make a supported single-file hook command independent from its execution cwd.
 * Arbitrary shell commands (for example `pnpm check`) intentionally stay cwd-relative.
 */
export function stabilizeHookCommand(
  command: string,
  workingDir?: string,
  exists: (filePath: string) => boolean = existsSync,
  realpath: (filePath: string) => string = realpathSync,
  pluginSkillProjection?: PluginSkillProjectionRemapTarget,
  readdir: (dirPath: string) => string[] = (dirPath) => readdirSync(dirPath),
): string {
  command = stabilizeManagedSkillLinks(command, realpath, exists, readdir);
  if (pluginSkillProjection) {
    command = remapMissingPluginSkillProjection(command, pluginSkillProjection, exists);
  }
  const parsed = parseSingleFileHookCommand(command);
  if (!parsed) return command;
  const extension = path.extname(parsed.scriptPath).toLowerCase();
  if (!parsed.extensions.has(extension)) return command;
  if (path.isAbsolute(parsed.scriptPath)) return command;
  if (!workingDir?.trim()) {
    throw new Error(
      `invalid pre-run hook configuration: cannot stabilize relative script without its original working directory: ${parsed.scriptPath}`,
    );
  }
  const absolutePath = path.resolve(workingDir, parsed.scriptPath);
  if (!exists(absolutePath)) {
    throw new Error(`invalid pre-run hook configuration: script not found: ${absolutePath}`);
  }
  const quotedPath = shellQuotePath(absolutePath);
  return parsed.prefix ? `${parsed.prefix} ${quotedPath}` : quotedPath;
}

/**
 * 平台 shell 转义(与 renderer scheduleFormLogic 的 quote 同口径,保持两份同步):
 * POSIX 单引号包裹(单引号内无任何解释,内嵌单引号按 '\'' 拼接)——双引号内
 * $()/`` /$var 照样展开,不是转义;Windows 双引号包裹(文件名不允许含 ",
 * cmd 引号内 & ( ) ^ 为字面量;%VAR% 展开是 cmd 关不掉的边缘,接受)。
 */
export function shellQuotePath(p: string): string {
  return process.platform === 'win32' ? `"${p}"` : `'${p.replace(/'/g, `'\\''`)}'`;
}

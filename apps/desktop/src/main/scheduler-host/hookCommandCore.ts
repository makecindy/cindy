import { existsSync, realpathSync, readdirSync } from 'node:fs';
import path from 'node:path';

import {
  isValidPluginStoragePart,
  parsePluginStoragePart,
  PLUGIN_NS_INSTALL_ROOT,
  PLUGIN_ROOT_INSTALL_DIR,
  type PluginLogicalIdentity,
} from '../../shared/pluginIdentity.js';
import { parseCindyNodeScriptPath } from './pre-run-hook-protocol.js';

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
const POSIX_LITERAL_COMMAND = /^[ \t]*(?:[\p{L}\p{M}\p{N}./_@+-]+|'[^'\r\n]+'|"[^"$`\\\r\n]+")[ \t]*$/u;

function parsedPath(match: RegExpExecArray, offset: number): string {
  return match[offset] ?? match[offset + 1] ?? match[offset + 2];
}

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

export function hookScriptName(command: string): string | undefined {
  const managedPath = parseCindyNodeScriptPath(command);
  const parsed = managedPath
    ? { scriptPath: managedPath, extensions: NODE_SCRIPT_EXTENSIONS }
    : parseSingleFileHookCommand(command);
  if (!parsed || !parsed.extensions.has(path.win32.extname(parsed.scriptPath).toLowerCase())) return;
  const name = path.win32.basename(parsed.scriptPath);
  return /^[\p{L}\p{N}_. -]{1,128}$/u.test(name) ? name : undefined;
}

const MANAGED_SKILL_LINK_SEGMENT = /^cindy-claude-skills-/;
const SHELL_TOKEN_RE = process.platform === 'win32'
  ? /"([^"]*)"|'([^']*)'|([^\s;&|<>()]+)/g
  : /"([^"]*)"|'((?:[^']|'\\'')*)'|([^\s;&|<>()]+)/g;

function shellTokenPath(doubled?: string, single?: string, bare?: string): string {
  if (single !== undefined && process.platform !== 'win32') return single.replace(/'\\''/g, "'");
  return doubled ?? single ?? bare ?? '';
}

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

export function stabilizeManagedSkillLinks(
  command: string,
  realpath: (filePath: string) => string = realpathSync,
  exists: (filePath: string) => boolean = existsSync,
  readdir: (dirPath: string) => string[] = (dirPath) => readdirSync(dirPath),
): string {
  return command.replace(SHELL_TOKEN_RE, (token, doubled?: string, single?: string, bare?: string) => {
    const value = shellTokenPath(doubled, single, bare);
    const segments = value.split(/[\\/]/);
    const at = segments.findIndex((segment) => MANAGED_SKILL_LINK_SEGMENT.test(segment));
    if (at < 0 || segments.length < at + 5 || segments[at + 2] !== 'skills') {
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
  skillsRoot: string;
  resolveStoragePart: (identity: PluginLogicalIdentity) => string | null;
}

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
  if (process.platform !== 'win32' && !parsed.prefix && extension === '.mjs') {
    if (!workingDir || !path.isAbsolute(workingDir) || !parsed.scriptPath.startsWith('./') ||
        !POSIX_LITERAL_COMMAND.test(command)) return command;
    const directory = workingDir.endsWith('/') ? workingDir : workingDir + '/';
    const absolutePath = directory + parsed.scriptPath.slice(2);
    return exists(absolutePath) ? shellQuotePath(absolutePath) : command;
  }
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

export function shellQuotePath(p: string): string {
  return process.platform === 'win32' ? `"${p}"` : `'${p.replace(/'/g, `'\\''`)}'`;
}

function nodeScheduleOperand(prefix: string): 'script' | 'terminated-script' | 'preload' | 'condition' | 'uncertain' {
  const args = tokenizeSimpleHookCommand(prefix);
  if (!args) return 'uncertain';
  for (let index = 1; index < args.length; index++) {
    const option = args[index];
    if (option === '--no-warnings' || (option && /^--(?:require|conditions)=.+$/.test(option))) continue;
    if (option === '--') return index === args.length - 1 ? 'terminated-script' : 'uncertain';
    const condition = option === '--conditions' || option === '-C';
    if (!condition && option !== '--require' && option !== '-r') return 'uncertain';
    const value = args[++index];
    if (value === undefined) return condition ? 'condition' : 'preload';
    if (!value || value.startsWith('-')) return 'uncertain';
  }
  return 'script';
}

function isExplicitNodePath(operand: string): boolean {
  return path.isAbsolute(operand) || /^\.\.?\//.test(operand) ||
    (process.platform === 'win32' && /^\.\.?\\/.test(operand));
}

export function rebindPreRunHookScript(
  command: string,
  rebind: (scriptPath: string, canRewrite: boolean, requiresExecutable: boolean) => string,
  allowDirectExecutable: boolean | 'relative' = false,
): string {
  const managed = parseCindyNodeScriptPath(command);
  if (managed) {
    const binding = rebind(managed, true, false);
    if (binding === managed) return command;
    const start = command.indexOf('"') + 1;
    return command.slice(0, start) + binding + command.slice(start + managed.length);
  }
  const nodeOptions = /^[ \t]*node[ \t]+--?(?:[A-Za-z]|-?[ \t])/i.test(command);
  let uncertainNodeOptions = false;
  let foundUncertainPath = false;
  let tokenIndex = 0;
  for (const token of command.matchAll(SHELL_TOKEN_RE)) {
    if (!nodeOptions && tokenIndex >= 5) break;
    const index = tokenIndex++;
    const prefix = command.slice(0, token.index);
    const nodeOperand = nodeOptions && index > 0
      ? uncertainNodeOptions ? 'uncertain' : nodeScheduleOperand(prefix)
      : undefined;
    if (nodeOperand === 'uncertain') uncertainNodeOptions = true;
    const shape = parseSingleFileHookCommand(nodeOperand ? 'node hook-script' : prefix + 'hook-script');
    if (!shape || (index && !/\s$/.test(prefix))) continue;
    const scriptPath = shellTokenPath(token[1], token[2], token[3]);
    const extension = path.extname(scriptPath).toLowerCase();
    if (nodeOperand === 'condition') continue;
    if (nodeOperand === 'preload') {
      if (isExplicitNodePath(scriptPath) || NODE_SCRIPT_EXTENSIONS.has(extension)) rebind(scriptPath, false, false);
      continue;
    }
    if (nodeOperand && nodeOperand !== 'terminated-script' && scriptPath.startsWith('-')) {
      const preload = /^--require=(.+)$/.exec(scriptPath)?.[1];
      if (preload && isExplicitNodePath(preload)) rebind(preload, false, false);
      continue;
    }
    if (nodeOperand === 'uncertain') {
      if (isExplicitNodePath(scriptPath) || (!foundUncertainPath && NODE_SCRIPT_EXTENSIONS.has(extension))) {
        rebind(scriptPath, false, false);
        foundUncertainPath = true;
      }
      continue;
    }
    const supportedShape = shape.extensions.has(extension) ||
      (process.platform !== 'win32' && !shape.prefix && extension === '.mjs');
    const direct = index === 0 && !shape.prefix && (allowDirectExecutable === true ||
      (allowDirectExecutable === 'relative' && !supportedShape && extension !== '' && !path.isAbsolute(scriptPath)));
    const posixDirect = direct && process.platform !== 'win32' && scriptPath.includes('/');
    const directExecutable = posixDirect || (direct && !extension && path.isAbsolute(scriptPath));
    if (!nodeOperand && !directExecutable &&
        (!extension || (!shape.prefix && !scriptPath.includes('/') && !scriptPath.includes('\\')))) continue;
    const supported = directExecutable || supportedShape;
    const literalPosixOperand = token[3] !== undefined
      ? !/^(?:[#~]|[A-Za-z_][A-Za-z_0-9]*=)|[*?[{\\]/.test(token[3])
      : !token[1]?.includes('\\');
    const canRewrite = supported && (!posixDirect || literalPosixOperand) &&
      tokenizeSimpleHookCommand(command, process.platform, posixDirect)?.[index] === scriptPath;
    const binding = rebind(scriptPath, canRewrite, posixDirect);
    if (binding === scriptPath) return command;
    return prefix + shellQuotePath(binding) + command.slice(token.index + token[0].length);
  }
  return command;
}

const PR_GATE_URL_RE = /^https:\/\/github\.com\/([a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100})\/pull\/([1-9]\d*)\/?$/i;
const PR_GATE_REPO_RE = /^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i;
const PR_GATE_POSITIVE_INT_RE = /^[1-9]\d*$/;
const PR_GATE_RULES = new Set(['default', 'author_replies', 'final']);
const PR_GATE_BOOLEAN_FLAGS = new Set(['--json', '--triggered', '--no-pacing']);
const PR_GATE_NUMERIC_FLAGS = new Set([
  '--max-snapshot-failures',
  '--max-pass-attempts',
  '--retry-backoff-minutes',
  '--min-pass-spacing-minutes',
  '--max-silence-hours',
]);

function tokenizeSimpleHookCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
  allowQuotedPercentArguments = false,
): string[] | null {
  const quotedPercentAllowed = allowQuotedPercentArguments && platform !== 'win32';
  if (!command || /[\r\n$`]/.test(command) || (!quotedPercentAllowed && command.includes('%'))) return null;
  const tokens: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (ch === '%' && (quote === null || tokens.length === 0)) return null;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else if (platform === 'win32') {
        if (ch === '\\' && command[i + 1] === '"') return null;
        current += ch;
      } else if (ch === '\\' && i + 1 < command.length && (command[i + 1] === '"' || command[i + 1] === '\\')) {
        current += command[i + 1]!;
        i += 1;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (inToken) {
        tokens.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    if (';|&<>()'.includes(ch)) return null;
    if (platform === 'win32' && ch === '^') return null;
    if (ch === "'") {
      if (platform === 'win32') return null;
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === '\\' && platform !== 'win32') {
      if (i + 1 >= command.length || command[i + 1] === '%') return null;
      current += command[i + 1]!;
      i += 1;
      inToken = true;
      continue;
    }
    current += ch;
    inToken = true;
  }
  if (quote !== null) return null;
  if (inToken) tokens.push(current);
  return tokens;
}

function isCwdIndependentAbsolutePath(value: string, platform: NodeJS.Platform): boolean {
  if (platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/?*<>|"]+\\[^\\/?*<>|"]+/.test(value);
  }
  return value.startsWith('/');
}

function pathBasenameForPlatform(filePath: string, platform: NodeJS.Platform): string {
  const parts = (platform === 'win32' ? filePath.split(/[\\/]/) : filePath.split('/')).filter(Boolean);
  return (parts[parts.length - 1] ?? '').toLowerCase();
}

function readEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const direct = env[name];
  if (typeof direct === 'string') return direct;
  if (platform !== 'win32') return undefined;
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === 'string') return value;
  }
  return undefined;
}

export function isCwdIndependentPrGateCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (readEnvValue(env, 'PR_SNAPSHOT_SCRIPT', platform)?.trim()) return false;
  const envStateDir = readEnvValue(env, 'CINDY_PR_STATE_DIR', platform)?.trim();
  if (envStateDir && !isCwdIndependentAbsolutePath(envStateDir, platform)) return false;
  if (readEnvValue(env, 'NODE_OPTIONS', platform)?.trim()) return false;

  const tokens = tokenizeSimpleHookCommand(command.trim(), platform);
  if (!tokens || tokens.length < 3) return false;
  if (!/^(?:node|xdt-node)$/i.test(tokens[0]!)) return false;

  const firstScript = tokens[1]!;
  if (!isCwdIndependentAbsolutePath(firstScript, platform)) return false;
  if (platform === 'win32' ? /[\\/]$/.test(firstScript) : firstScript.endsWith('/')) return false;
  const firstBase = pathBasenameForPlatform(firstScript, platform);
  let argIndex: number;
  if (firstBase === 'pr-node.cjs') {
    if (tokens.length < 4 || tokens[2] !== 'pr-heartbeat-gate.mjs') return false;
    argIndex = 3;
  } else if (firstBase === 'pr-heartbeat-gate.mjs') {
    argIndex = 2;
  } else {
    return false;
  }

  let hasPrUrl = false;
  let hasPrNumber = false;
  let hasRepo = false;
  for (let i = argIndex; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (PR_GATE_BOOLEAN_FLAGS.has(token)) continue;
    if (token === '--repo') {
      const value = tokens[++i];
      if (!value || !PR_GATE_REPO_RE.test(value)) return false;
      hasRepo = true;
      continue;
    }
    if (token === '--rule') {
      const value = tokens[++i];
      if (!value || !PR_GATE_RULES.has(value)) return false;
      continue;
    }
    if (token === '--state-dir') {
      const value = tokens[++i];
      if (!value || !isCwdIndependentAbsolutePath(value, platform)) return false;
      continue;
    }
    if (PR_GATE_NUMERIC_FLAGS.has(token)) {
      const value = tokens[++i];
      if (!value || !PR_GATE_POSITIVE_INT_RE.test(value)) return false;
      continue;
    }
    if (token.startsWith('-')) return false;
    if (PR_GATE_URL_RE.test(token)) {
      if (hasPrUrl || hasPrNumber) return false;
      hasPrUrl = true;
      continue;
    }
    if (PR_GATE_POSITIVE_INT_RE.test(token)) {
      if (hasPrUrl || hasPrNumber) return false;
      hasPrNumber = true;
      continue;
    }
    return false;
  }

  return hasPrUrl || (hasPrNumber && hasRepo);
}

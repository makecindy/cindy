import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEVICE_TERMINAL_TMUX_MISSING_MARKER } from '../../shared/deviceTerminal.js';

const SAFE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TMUX_SESSION = /^[A-Za-z0-9_-]{1,64}$/;
const CONFIG_LINE = /^\s*([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/;
const CONFIG_BARE = /^\s*([A-Za-z][A-Za-z0-9]*)\s*$/;
const SERVER_ALIVE_INTERVAL_ARG = ['-o', 'ServerAliveInterval=20'] as const;
const SERVER_ALIVE_COUNT_MAX_ARG = ['-o', 'ServerAliveCountMax=3'] as const;
const MAX_INCLUDE_DEPTH = 8;

export function isSafeSshAlias(alias: string): boolean {
  return SAFE_ALIAS.test(alias);
}

export interface SshProgram {
  command: string;
  args: string[];
}

export interface SshConfigProbeOptions {
  homeDir?: string;
  readFile?: (file: string) => string | null;
  listFiles?: (pattern: string) => string[];
}

export interface ResolveSshProgramOptions extends SshConfigProbeOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
  keepalive?: boolean;
  tmuxSession?: string | null;
}

export interface SshKeepaliveFlags {
  interval: boolean;
  countMax: boolean;
}

interface KeepaliveScan {
  sshDir: string;
  home: string;
  readFile: (file: string) => string | null;
  listFiles: (pattern: string) => string[];
  visited: Set<string>;
  flags: SshKeepaliveFlags;
}

export function sshConfigKeepalive(alias: string, options: SshConfigProbeOptions = {}): SshKeepaliveFlags {
  const home = options.homeDir ?? os.homedir();
  const sshDir = path.join(home, '.ssh');
  const readFile = options.readFile ?? readConfigFile;
  const listFiles = options.listFiles ?? expandGlob;
  const scan: KeepaliveScan = {
    sshDir, home, readFile, listFiles, visited: new Set<string>(), flags: { interval: false, countMax: false },
  };
  const root = path.resolve(path.join(sshDir, 'config'));
  scan.visited.add(root);
  processConfigFile(root, true, alias, scan, 0);
  return scan.flags;
}

export function configTextKeepalive(text: string, alias: string): SshKeepaliveFlags {
  const scan: KeepaliveScan = {
    sshDir: '', home: '', readFile: () => null, listFiles: () => [], visited: new Set<string>(),
    flags: { interval: false, countMax: false },
  };
  processConfigText(text, true, alias, scan, 0);
  return scan.flags;
}

export function tmuxSessionName(deviceId: string, accountId?: string | null): string {
  const input = accountId ? accountId + '\0' + deviceId : deviceId;
  return 'cindy-' + createHash('sha256').update(input).digest('hex').slice(0, 16);
}

export function tmuxRemoteCommand(session: string): string | null {
  if (!SAFE_TMUX_SESSION.test(session)) return null;
  const marker = DEVICE_TERMINAL_TMUX_MISSING_MARKER.replace(/\u001b/g, '\\033').replace(/\u0007/g, '\\007');
  return `command -v tmux >/dev/null 2>&1 || { printf '${marker}'; exit 127; }; exec tmux new-session -A -s ${session}`;
}

export function resolveSshProgram(alias: string, options: ResolveSshProgramOptions = {}): SshProgram | null {
  if (!isSafeSshAlias(alias)) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? isFile;
  const command = platform === 'win32' ? findWindowsSsh(env, exists) : findPosixSsh(env, exists);
  if (!command) return null;
  const args: string[] = [];
  const homeDir = options.homeDir ?? (platform === 'win32' ? env.USERPROFILE : env.HOME) ?? os.homedir();
  if (options.keepalive !== false) {
    const keepalive = sshConfigKeepalive(alias, { ...options, homeDir });
    if (!keepalive.interval) args.push(...SERVER_ALIVE_INTERVAL_ARG);
    if (!keepalive.countMax) args.push(...SERVER_ALIVE_COUNT_MAX_ARG);
  }
  if (options.tmuxSession) {
    const remote = tmuxRemoteCommand(options.tmuxSession);
    if (!remote) return null;
    args.push('-tt', alias, remote);
  } else {
    args.push(alias);
  }
  return { command, args };
}

function findWindowsSsh(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | null {
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const builtIn = path.win32.join(root, 'System32', 'OpenSSH', 'ssh.exe');
  if (exists(builtIn)) return builtIn;
  return searchPath(env.Path ?? env.PATH, ';', 'ssh.exe', path.win32, exists);
}

function findPosixSsh(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | null {
  return searchPath(env.PATH, ':', 'ssh', path.posix, exists) ?? (exists('/usr/bin/ssh') ? '/usr/bin/ssh' : null);
}

function searchPath(
  value: string | undefined,
  separator: string,
  name: string,
  paths: typeof path.posix,
  exists: (file: string) => boolean,
): string | null {
  for (const dir of (value ?? '').split(separator)) {
    const trimmed = dir.trim().replace(/^"(.*)"$/, '$1');
    if (!trimmed || !paths.isAbsolute(trimmed)) continue;
    const candidate = paths.join(trimmed, name);
    if (exists(candidate)) return candidate;
  }
  return null;
}

function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function readConfigFile(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function processConfigFile(file: string, active: boolean, alias: string, scan: KeepaliveScan, depth: number): void {
  if (depth > MAX_INCLUDE_DEPTH) return;
  const text = safeRead(scan.readFile, file);
  if (text === null) return;
  processConfigText(text, active, alias, scan, depth);
}

function safeRead(readFile: (file: string) => string | null, file: string): string | null {
  try {
    return readFile(file);
  } catch {
    return null;
  }
}

function processConfigText(text: string, initialActive: boolean, alias: string, scan: KeepaliveScan, depth: number): void {
  let active = initialActive;
  for (const line of text.split(/\r?\n/)) {
    const parsed = parseConfigLine(line);
    if (!parsed) continue;
    if (parsed.keyword === 'host') {
      active = hostBlockMatches(parsed.value, alias);
      continue;
    }
    if (parsed.keyword === 'match') {
      active = true;
      continue;
    }
    if (parsed.keyword === 'include') {
      if (!active || depth >= MAX_INCLUDE_DEPTH) continue;
      for (const token of tokenizeValues(parsed.value)) {
        const pattern = resolveIncludePath(token, scan.sshDir, scan.home);
        for (const included of scan.listFiles(pattern)) {
          const key = path.resolve(included);
          if (scan.visited.has(key)) continue;
          scan.visited.add(key);
          processConfigFile(included, active, alias, scan, depth + 1);
        }
      }
      continue;
    }
    if (!active) continue;
    if (parsed.keyword === 'serveraliveinterval') scan.flags.interval = true;
    else if (parsed.keyword === 'serveralivecountmax') scan.flags.countMax = true;
  }
}

function parseConfigLine(line: string): { keyword: string; value: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const match = CONFIG_LINE.exec(line) ?? CONFIG_BARE.exec(line);
  if (!match) return null;
  return { keyword: match[1]!.toLowerCase(), value: (match[2] ?? '').trim() };
}

function hostBlockMatches(value: string, alias: string): boolean {
  let matched = false;
  for (const token of tokenizeValues(value)) {
    const negated = token.startsWith('!');
    const pattern = negated ? token.slice(1) : token;
    if (!globMatchesAlias(pattern, alias)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function globMatchesAlias(pattern: string, alias: string): boolean {
  let source = '^';
  for (const char of pattern.toLowerCase()) {
    if (char === '*') source += '.*';
    else if (char === '?') source += '.';
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(source + '$').test(alias.toLowerCase());
}

function tokenizeValues(value: string): string[] {
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(value)) !== null) tokens.push(match[1] ?? match[2] ?? match[3]!);
  return tokens;
}

function resolveIncludePath(token: string, sshDir: string, home: string): string {
  if (token === '~') return home;
  if (token.startsWith('~/') || token.startsWith('~\\')) return path.join(home, token.slice(2));
  if (path.isAbsolute(token)) return token;
  return path.join(sshDir, token);
}

function expandGlob(pattern: string): string[] {
  if (!/[*?[]/.test(pattern)) return [pattern];
  const parsed = path.parse(pattern);
  const segments = pattern.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let bases = [parsed.root || '.'];
  for (const segment of segments) {
    if (!/[*?[]/.test(segment)) {
      bases = bases.map((base) => path.join(base, segment));
      continue;
    }
    const matcher = globSegment(segment);
    const next: string[] = [];
    for (const base of bases) {
      let entries: string[] = [];
      try {
        entries = fs.readdirSync(base);
      } catch {
        continue;
      }
      for (const name of entries) if (matcher.test(name)) next.push(path.join(base, name));
    }
    bases = next;
  }
  return bases.filter(isFile).sort();
}

function globSegment(segment: string): RegExp {
  let source = '^';
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    if (char === '*') {
      source += '.*';
    } else if (char === '?') {
      source += '.';
    } else if (char === '[') {
      const end = segment.indexOf(']', index + 1);
      if (end === -1) {
        source += '\\[';
      } else {
        const content = segment.slice(index + 1, end).replace(/\\/g, '\\\\');
        source += '[' + (content.startsWith('!') ? '^' + content.slice(1) : content) + ']';
        index = end;
      }
    } else {
      source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(source + '$');
}

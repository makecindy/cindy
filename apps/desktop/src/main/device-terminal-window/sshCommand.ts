import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEVICE_TERMINAL_TMUX_MISSING_MARKER } from '../../shared/deviceTerminal.js';

const SAFE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_TMUX_SESSION = /^[A-Za-z0-9_-]{1,64}$/;
const SERVER_ALIVE_INTERVAL = /^\s*serveraliveinterval(?:[\s=]|$)/i;
const INCLUDE = /^\s*include(?:[\s=]|$)/i;
const KEEPALIVE_ARGS = ['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3'] as const;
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

export function sshConfigSetsServerAliveInterval(options: SshConfigProbeOptions = {}): boolean {
  const home = options.homeDir ?? os.homedir();
  const sshDir = path.join(home, '.ssh');
  const readFile = options.readFile ?? readConfigFile;
  const listFiles = options.listFiles ?? expandGlob;
  const visited = new Set<string>();
  const visit = (file: string, depth: number): boolean => {
    if (depth > MAX_INCLUDE_DEPTH) return false;
    const key = path.resolve(file);
    if (visited.has(key)) return false;
    visited.add(key);
    let text: string | null;
    try {
      text = readFile(file);
    } catch {
      return false;
    }
    if (text === null) return false;
    if (configTextSetsServerAliveInterval(text)) return true;
    for (const line of text.split(/\r?\n/)) {
      if (!INCLUDE.test(line)) continue;
      for (const token of includeTokens(line)) {
        const pattern = resolveIncludePath(token, sshDir, home);
        for (const included of listFiles(pattern)) {
          if (visit(included, depth + 1)) return true;
        }
      }
    }
    return false;
  };
  return visit(path.join(sshDir, 'config'), 0);
}

export function configTextSetsServerAliveInterval(text: string): boolean {
  return text.split(/\r?\n/).some((line) => SERVER_ALIVE_INTERVAL.test(line));
}

export function tmuxSessionName(deviceId: string): string {
  return 'cindy-' + createHash('sha256').update(deviceId).digest('hex').slice(0, 16);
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
  if (options.keepalive !== false && !sshConfigSetsServerAliveInterval({ ...options, homeDir })) {
    args.push(...KEEPALIVE_ARGS);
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

function includeTokens(line: string): string[] {
  const rest = line.replace(/^\s*include(?:[\s=])*/i, '').trim();
  const tokens: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(rest)) !== null) tokens.push(match[1] ?? match[2] ?? match[3]!);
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

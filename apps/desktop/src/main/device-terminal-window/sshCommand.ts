import fs from 'node:fs';
import path from 'node:path';

const SAFE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function isSafeSshAlias(alias: string): boolean {
  return SAFE_ALIAS.test(alias);
}

export interface SshProgram {
  command: string;
  args: string[];
}

export interface ResolveSshProgramOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  exists?: (file: string) => boolean;
}

export function resolveSshProgram(alias: string, options: ResolveSshProgramOptions = {}): SshProgram | null {
  if (!isSafeSshAlias(alias)) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? isFile;
  const command = platform === 'win32' ? findWindowsSsh(env, exists) : findPosixSsh(env, exists);
  return command ? { command, args: [alias] } : null;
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

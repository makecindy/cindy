/**
 * The OpenSSH command a device terminal runs: `ssh <alias>`, the same command the device panel shows and copies.
 * Pure apart from the file-existence probe, so it is testable for every platform.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Host aliases Cindy writes are `cindy-<slug>` (shared/sshAccess.ts). Accept that shape and nothing that could be read
 * as an ssh option or carry a second argument: no leading `-`, no spaces or shell characters.
 */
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

/** The ssh binary to run for `alias`, or null when the alias is unsafe or this computer has no OpenSSH client. */
export function resolveSshProgram(alias: string, options: ResolveSshProgramOptions = {}): SshProgram | null {
  if (!isSafeSshAlias(alias)) return null;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exists = options.exists ?? isFile;
  const command = platform === 'win32' ? findWindowsSsh(env, exists) : findPosixSsh(env, exists);
  return command ? { command, args: [alias] } : null;
}

function findWindowsSsh(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | null {
  // The OpenSSH client Windows ships (an optional feature, on by default since Windows 10 1809).
  const root = env.SystemRoot || env.windir || 'C:\\Windows';
  const builtIn = path.win32.join(root, 'System32', 'OpenSSH', 'ssh.exe');
  if (exists(builtIn)) return builtIn;
  return searchPath(env.Path ?? env.PATH, ';', 'ssh.exe', path.win32, exists);
}

function findPosixSsh(env: NodeJS.ProcessEnv, exists: (file: string) => boolean): string | null {
  // Apps started from the Dock or Finder get a minimal PATH; /usr/bin/ssh is where macOS and Linux keep the client.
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

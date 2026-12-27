import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { CatastrophicDeleteShell } from '@cindy/maker-core';

import type { ExecutorAction } from '../executor/gate';
import { resolveExecutorShell } from '../executor/shell';

type ExecAction = Extract<ExecutorAction, { kind: 'exec' }>;
export type ExecServerInvocation = Pick<ExecAction, 'command' | 'shell' | 'program' | 'nested'>;

const PLAIN_ARGUMENT = /^[\w@%+:,./-][\w@%+=:,./-]*$/;
const PLAIN_PROGRAM_NAME = /^[\w.+-]+$/;
const POSIX_SHELL_NAMES = ['sh', 'bash', 'zsh', 'dash', 'ksh'];
const SYSTEM_SHELLS = new Set(['/bin', '/usr/bin'].flatMap((dir) => POSIX_SHELL_NAMES.map((name) => `${dir}/${name}`)));
const SYSTEM_PROGRAM_DIRS = ['/bin', '/usr/bin', '/sbin', '/usr/sbin'];
const POWERSHELL_FLAGS = /^-(?:nologo|noprofile|noninteractive)$/i;

function isWindows(): boolean {
  return process.platform === 'win32';
}

function quoteArgument(part: string): string {
  return PLAIN_ARGUMENT.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`;
}

function samePath(left: string, right: string): boolean {
  return isWindows()
    ? path.normalize(left).toLowerCase() === path.normalize(right).toLowerCase()
    : left === right;
}

function isWithin(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return relative === '' || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..');
}

function realPath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return target;
  }
}

function isExecutable(file: string): boolean {
  try {
    if (isWindows()) return !fs.lstatSync(file).isDirectory();
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function firstOnLocalPath(name: string): string | undefined {
  return (process.env.PATH ?? process.env.Path ?? '')
    .split(path.delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ''))
    .filter((dir) => path.isAbsolute(dir))
    .map((dir) => path.join(dir, name))
    .find(isExecutable);
}

function loginShell(): string | null {
  try {
    return os.userInfo().shell;
  } catch {
    return null;
  }
}

function windowsSystemDir(): string {
  return path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
}

function localShells(name: string): string[] {
  const configured = isWindows()
    ? [
        process.env.ComSpec,
        path.join(windowsSystemDir(), 'cmd.exe'),
        path.join(windowsSystemDir(), 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe'),
      ]
    : [loginShell(), process.env.SHELL];
  return [resolveExecutorShell().file, ...configured, firstOnLocalPath(name)]
    .filter((file): file is string => !!file && path.isAbsolute(file));
}

function isLocalShell(program: string, projectDir: string): boolean {
  if (!isWindows() && SYSTEM_SHELLS.has(program)) return true;
  if (!path.isAbsolute(program) || !samePath(path.normalize(program), program)) return false;
  if (isWithin(projectDir, program) || isWithin(realPath(projectDir), realPath(program))) return false;
  return localShells(path.basename(program))
    .some((shell) => samePath(shell, program) || samePath(realPath(shell), program));
}

function shellKind(program: string): CatastrophicDeleteShell | null {
  const name = path.basename(program).toLowerCase().replace(/\.exe$/, '');
  if (POSIX_SHELL_NAMES.includes(name)) return 'posix';
  if (name === 'cmd') return 'cmd';
  return name === 'powershell' || name === 'pwsh' ? 'powershell' : null;
}

function runsOnlyCommand(kind: CatastrophicDeleteShell, args: readonly string[]): boolean {
  const command = args.at(-1);
  const selector = args.at(-2);
  if (command === undefined || selector === undefined || /^\s*(?:[-+]|$)/.test(command)) return false;
  const flags = args.slice(0, -2);
  switch (kind) {
    case 'posix':
      return flags.length === 0 && (selector === '-c' || selector === '-lc');
    case 'cmd':
      return /^\/c$/i.test(selector) && flags.every((flag) => /^\/[ds]$/i.test(flag));
    case 'powershell':
      return /^-(?:c|command)$/i.test(selector) && flags.every((flag) => POWERSHELL_FLAGS.test(flag));
  }
}

function joinArguments(parts: readonly string[]): string {
  return parts.map(quoteArgument).join(' ');
}

const COMMAND_SELECTORS: Record<CatastrophicDeleteShell, RegExp> = {
  posix: /^-[a-z]*c[a-z]*$/i,
  cmd: /^\/\/?[ckr]$/i,
  powershell: /^-(?:c|command)$/i,
};

function nestedCommands(kind: CatastrophicDeleteShell, args: readonly string[]): ExecAction['nested'] {
  const index = args.findIndex((arg) => COMMAND_SELECTORS[kind].test(arg));
  const rest = index < 0 ? [] : args.slice(index + 1);
  if (rest.length === 0) return undefined;
  return { commands: kind === 'posix' || rest.length === 1 ? rest : [joinArguments(rest)], shell: kind };
}

function locateProgram(name: string, cwd: string): { program: string; familiar: boolean } {
  if (!name.includes('/') && !(isWindows() && name.includes('\\'))) {
    return { program: name, familiar: PLAIN_PROGRAM_NAME.test(name) };
  }
  if (name.split(/[\\/]/).includes('..')) {
    return { program: path.isAbsolute(name) ? name : `${cwd}${path.sep}${name}`, familiar: false };
  }
  const program = path.resolve(cwd, name);
  return { program, familiar: isSystemProgram(program) };
}

function isSystemProgram(program: string): boolean {
  const dir = path.dirname(program);
  return isWindows() ? samePath(dir, windowsSystemDir()) : SYSTEM_PROGRAM_DIRS.includes(dir);
}

export function execServerInvocation(
  start: { argv?: unknown; arg0?: unknown },
  cwd: string,
  projectDir: string,
): ExecServerInvocation | null {
  const { argv, arg0 } = start;
  if (!Array.isArray(argv) || argv.length === 0 || !argv.every((part) => typeof part === 'string')) return null;
  const [name, ...args] = argv as string[];
  const renamed = arg0 !== undefined && arg0 !== null && arg0 !== name;
  const shell = shellKind(name);
  if (!renamed && shell && isLocalShell(name, projectDir) && runsOnlyCommand(shell, args)) {
    return { command: args[args.length - 1], shell };
  }
  const { program, familiar } = locateProgram(name, cwd);
  const command = joinArguments([program, ...args]);
  if (renamed || shell) {
    const nested = shell ? nestedCommands(shell, args) : undefined;
    return {
      command: renamed ? `exec -a ${quoteArgument(String(arg0))} ${command}` : command,
      shell: 'posix',
      program: 'unverified',
      ...(nested ? { nested } : {}),
    };
  }
  return { command, shell: 'posix', ...(familiar ? {} : { program: 'unfamiliar' }) };
}

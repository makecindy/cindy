import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';

import type { WorktreeDependencyFailure } from '../../shared/worktreeDependencies.js';
import { killProcessTree } from '../scheduler-host/proc-util.js';
import type { DependencyPlan } from './dependencyPlanCore.js';

const INSTALL_TIMEOUT_MS = 30 * 60_000;
const OUTPUT_TAIL_CHARS = 8_000;
const EXIT_WAIT_MS = 5_000;

const ENV_NAMES = new Set([
  'ALL_PROXY', 'APPDATA', 'COMSPEC', 'HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'LANG', 'LC_ALL', 'LC_CTYPE', 'LOCALAPPDATA',
  'LOGNAME', 'NODE_EXTRA_CA_CERTS', 'NO_PROXY', 'NUMBER_OF_PROCESSORS', 'OS', 'PATHEXT', 'PROCESSOR_ARCHITECTURE',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'SHELL', 'SSL_CERT_DIR', 'SSL_CERT_FILE', 'SYSTEMDRIVE',
  'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'USER', 'USERNAME', 'USERPROFILE', 'WINDIR',
  'ASDF_DATA_DIR', 'ASDF_DIR', 'BUN_INSTALL', 'COREPACK_HOME', 'COREPACK_NPM_REGISTRY', 'FNM_DIR', 'FNM_MULTISHELL_PATH',
  'MISE_DATA_DIR', 'NPM_CONFIG_CACHE', 'NPM_CONFIG_PREFIX', 'NPM_CONFIG_REGISTRY', 'NPM_CONFIG_USERCONFIG', 'NVM_BIN',
  'NVM_DIR', 'NVM_HOME', 'NVM_SYMLINK', 'PNPM_HOME', 'VOLTA_HOME', 'YARN_CACHE_FOLDER', 'YARN_GLOBAL_FOLDER',
]);

export type DependencyInstallResult =
  | { ok: true }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; failure: WorktreeDependencyFailure; output?: string };

export interface DependencyInstallOptions {
  signal: AbortSignal;
  onSpawn(pid: number): void;
  onExited(): void;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

const running = new Set<ChildProcess>();
let exitHook = false;

function killOnExit(): void {
  for (const child of running) {
    if (!child.pid) continue;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3_000 });
      } else process.kill(-child.pid, 'SIGKILL');
    } catch {
      continue;
    }
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

async function trustedSearchPath(source: NodeJS.ProcessEnv, root: string): Promise<string[]> {
  const raw = Object.entries(source).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? '';
  const physicalRoot = await fs.realpath(root);
  const directories: string[] = [];
  for (const directory of raw.split(path.delimiter)) {
    if (!path.isAbsolute(directory) || directories.includes(directory)) continue;
    const physical = await fs.realpath(directory).catch(() => null);
    if (physical && !isInside(physicalRoot, physical)) directories.push(directory);
  }
  return directories;
}

async function findManager(manager: string, directories: readonly string[]): Promise<string | null> {
  const names = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'].map((suffix) => manager + suffix) : [manager];
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      try {
        if (!(await fs.stat(candidate)).isFile()) continue;
        await fs.access(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

export function dependencyInstallEnvironment(source: NodeJS.ProcessEnv, searchPath: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && ENV_NAMES.has(name.toUpperCase())) env[name] = value;
  }
  env.PATH = searchPath.join(path.delimiter);
  env.COREPACK_ENABLE_DOWNLOAD_PROMPT = '0';
  if (process.platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
  return env;
}

function readableOutput(raw: string): string | undefined {
  const text = stripVTControlCharacters(raw).replace(/\r\n?/g, '\n').replace(/[^\S\n]+$/gm, '').trim();
  return text ? redactSensitiveText(text) : undefined;
}

export async function runDependencyInstall(
  root: string,
  plan: Pick<DependencyPlan, 'manager' | 'args'>,
  options: DependencyInstallOptions,
): Promise<DependencyInstallResult> {
  const { signal } = options;
  const source = options.env ?? process.env;
  const searchPath = await trustedSearchPath(source, root);
  const executable = await findManager(plan.manager, searchPath);
  if (signal.aborted) {
    options.onExited();
    return { ok: false, cancelled: true };
  }
  if (!executable) {
    options.onExited();
    return { ok: false, failure: 'missing-manager' };
  }

  const windows = process.platform === 'win32';
  let child: ChildProcess;
  try {
    child = spawn(windows ? plan.manager : executable, [...plan.args], {
      cwd: root,
      env: dependencyInstallEnvironment(source, searchPath),
      shell: windows,
      detached: !windows,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch {
    options.onExited();
    return { ok: false, failure: 'start' };
  }
  if (!exitHook) {
    exitHook = true;
    process.once('exit', killOnExit);
  }
  running.add(child);
  if (child.pid) options.onSpawn(child.pid);

  let tail = '';
  for (const stream of [child.stdout, child.stderr]) {
    const decoder = new StringDecoder('utf8');
    stream?.on('data', (chunk: Buffer) => { tail = (tail + decoder.write(chunk)).slice(-OUTPUT_TAIL_CHARS); });
  }

  return new Promise((resolve) => {
    let stopping: 'cancelled' | 'timeout' | undefined;
    let settled = false;
    let forced: ReturnType<typeof setTimeout> | undefined;
    const settle = (result: DependencyInstallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forced);
      signal.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const stopped = (): DependencyInstallResult => stopping === 'cancelled'
      ? { ok: false, cancelled: true }
      : { ok: false, failure: 'timeout', output: readableOutput(tail) };
    const stop = (reason: 'cancelled' | 'timeout') => {
      if (stopping || settled) return;
      stopping = reason;
      killProcessTree(child.pid, child);
      forced = setTimeout(() => settle(stopped()), EXIT_WAIT_MS);
    };
    const onAbort = () => stop('cancelled');
    const timer = setTimeout(() => stop('timeout'), options.timeoutMs ?? INSTALL_TIMEOUT_MS);
    let finished = false;
    const finish = (result: DependencyInstallResult) => {
      if (finished) return;
      finished = true;
      running.delete(child);
      options.onExited();
      settle(stopping ? stopped() : result);
    };
    child.once('error', () => finish({ ok: false, failure: 'start' }));
    child.once('close', (code) => finish(code === 0
      ? { ok: true }
      : { ok: false, failure: 'exit', output: readableOutput(tail) }));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
}

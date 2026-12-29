import { captureExecutionPath } from '../commands/shellCommandExecutor.js';
import { execFile, spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readdir, stat } from 'node:fs/promises';
import { MAX_NEXT_CHECK_AHEAD_MS, type PreRunHookRunResult, type ScheduleWebhookEvent } from '@cindy/maker-scheduler';
import { capAppend as capAppendBase, killProcessTree } from './proc-util';
import { parseCindyNodeScriptPath, PRE_RUN_HOOK_SKIP_EXIT_CODE } from './pre-run-hook-protocol.js';
import { isCwdIndependentPrGateCommand, stabilizeHookCommand, type PluginSkillProjectionRemapTarget } from './hookCommandCore.js';
import { readPrCheckDiagnosis } from '@cindy/maker-shared/schedule-model';
import { deviceName } from '../device-link/deviceName.js';
import { runBoundedWorkdirOperation } from '../workdir-probe-host/index.js';
import { awakeNow, createSleepTimeoutGate, getPowerSleepTime } from '../sleepAware.js';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

let spawnNodeScript = (script: string, cwd: string, env?: NodeJS.ProcessEnv): ReturnType<typeof spawn> => {
  if (process.versions.electron) throw new Error('Node script hook runtime is not configured');
  return spawn(process.execPath, [script], { cwd, stdio: ['pipe', 'pipe', 'pipe'],
    env, windowsHide: true, detached: process.platform !== 'win32' });
};
export function configurePreRunNodeScriptSpawner(spawner: typeof spawnNodeScript): void {
  spawnNodeScript = spawner;
}

const OUTPUT_CAP = 8 * 1024;
const preRunHookTimeoutGate = createSleepTimeoutGate('scheduler-pre-run-hook');

export interface PreRunHookStdinPayload {
  event: 'schedule-pre-run';
  scheduleId: string;
  scheduleName: string;
  runId: string;
  firedAt: number;
  workingDir?: string;
  lastFinishedAt?: number;
  webhook?: { events: ScheduleWebhookEvent[]; omitted: number };
  trigger?: { kind: 'watch'; source: string; detail?: string; reason?: 'reconcile' };
  webhookHealthy?: boolean;
}

export interface PreRunHookInput {
  assertCurrent?: () => void;
  executionPaths?: { cwd: string; scripts: readonly string[] };
  command: string;
  timeoutMs?: number;
  cwd?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  stdinPayload: PreRunHookStdinPayload;
}

const XDT_NODE_PREFIX = /^xdt-node\s+/;

export function usesLegacyNode(command: string): boolean {
  return XDT_NODE_PREFIX.test(command.trim());
}

function resolveHookCommand(command: string): string {
  if (usesLegacyNode(command)) {
    const rest = command.trim().replace(XDT_NODE_PREFIX, '');
    const runner = process.platform === 'win32' ? '"%CINDY_HOOK_NODE%"' : '"$CINDY_HOOK_NODE"';
    return `${runner} ${rest}`;
  }
  return command;
}

const NODE_BINARY_NAME = process.platform === 'win32' ? 'node.exe' : 'node';
const NODE_LOOKUP_CACHE_TTL_MS = 60_000;
const nodePathLookupCache = new Map<string, { executable: string | undefined; checkedAt: number }>();

async function isExecutableFile(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (process.platform !== 'win32') await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findExecutableInDirs(dirs: Iterable<string>, binary: string): Promise<string | undefined> {
  for (const rawDir of dirs) {
    const directory = rawDir.replace(/^"|"$/g, '');
    if (!directory || !path.isAbsolute(directory)) continue;
    const file = path.join(directory, binary);
    if (await isExecutableFile(file)) return file;
  }
  return undefined;
}

function parseSemverTuple(name: string): [number, number, number] {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(name);
  return m ? [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0] : [0, 0, 0];
}

function localAccountHome(envHome: string | undefined): string | undefined {
  if (envHome && (!path.isAbsolute(envHome) || envHome.includes(path.delimiter))) return undefined;
  try {
    const home = os.userInfo().homedir;
    if (path.isAbsolute(home) && home === path.resolve(home) && home !== '/' && !home.includes(path.delimiter)) return home;
  } catch {
  }
  return undefined;
}

async function defaultFallbackNodeDirs(homeDir: string | undefined): Promise<string[]> {
  if (process.platform === 'win32') return [];
  const dirs = ['/opt/homebrew/bin', '/usr/local/bin'];
  if (!homeDir) return dirs;
  dirs.push(
    path.join(homeDir, '.volta', 'bin'),
    path.join(homeDir, '.fnm', 'current', 'bin'),
    path.join(homeDir, '.asdf', 'shims'),
    path.join(homeDir, '.local', 'share', 'mise', 'shims'),
    path.join(homeDir, '.mise', 'shims'),
  );
  const nvmRoot = path.join(homeDir, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmRoot);
    entries.sort((a, b) => {
      const ta = parseSemverTuple(a);
      const tb = parseSemverTuple(b);
      return (tb[0] - ta[0]) || (tb[1] - ta[1]) || (tb[2] - ta[2]);
    });
    for (const ver of entries.slice(0, 6)) {
      dirs.push(path.join(nvmRoot, ver, 'bin'));
    }
  } catch {
  }
  return dirs;
}

export async function legacyNodeExecutable(
  env: NodeJS.ProcessEnv,
  options?: { fallbackDirs?: readonly string[] },
): Promise<string | undefined> {
  if (!process.versions.electron) return process.execPath;
  const pathVal = env.PATH ?? env.Path ?? '';
  const fromPath = await findExecutableInDirs(pathVal.split(path.delimiter), NODE_BINARY_NAME);
  if (fromPath) return fromPath;
  const fallbacks = options?.fallbackDirs ?? await defaultFallbackNodeDirs(env.HOME || os.homedir());
  return findExecutableInDirs(fallbacks, NODE_BINARY_NAME);
}

export async function resolveHookNodeEnv(
  env: NodeJS.ProcessEnv,
  options?: { legacy?: boolean; webhookHealthy?: boolean; prGate?: boolean; fallbackDirs?: readonly string[]; skipCache?: boolean },
): Promise<{ env: NodeJS.ProcessEnv; executable?: string }> {
  const pathKey = Object.prototype.hasOwnProperty.call(env, 'PATH')
    ? 'PATH'
    : Object.prototype.hasOwnProperty.call(env, 'Path')
      ? 'Path'
      : 'PATH';
  const pathVal = env[pathKey] ?? '';
  const now = Date.now();
  const useCache = !options?.fallbackDirs && !options?.skipCache;
  let fromPath: string | undefined;
  let cachedHit = false;
  if (useCache) {
    const cached = nodePathLookupCache.get(pathVal);
    if (cached && now - cached.checkedAt < NODE_LOOKUP_CACHE_TTL_MS) {
      fromPath = cached.executable;
      cachedHit = true;
    }
  }
  if (!cachedHit) {
    fromPath = await findExecutableInDirs(pathVal.split(path.delimiter), NODE_BINARY_NAME);
    if (useCache) {
      if (nodePathLookupCache.size > 32) nodePathLookupCache.clear();
      nodePathLookupCache.set(pathVal, { executable: fromPath, checkedAt: now });
    }
  }
  const prGate = options?.prGate && process.platform !== 'win32';
  const prHome = prGate ? localAccountHome(env.HOME) : undefined;
  const localRoot = prHome && path.join(prHome, '.local');
  let executable = fromPath;
  let augmentedPath: string | undefined;
  if (!executable) {
    if (!process.versions.electron && !options?.fallbackDirs) {
      executable = process.execPath;
    } else {
      const fallbacks = options?.fallbackDirs ?? await defaultFallbackNodeDirs(prGate ? prHome : env.HOME || os.homedir());
      executable = await findExecutableInDirs(fallbacks, NODE_BINARY_NAME);
    }
    if (!executable && localRoot) {
      executable = await findExecutableInDirs([path.join(localRoot, 'node', 'bin'), path.join(localRoot, 'bin')], NODE_BINARY_NAME);
    }
    if (executable) {
      const dir = path.dirname(executable);
      augmentedPath = pathVal ? `${pathVal}${path.delimiter}${dir}` : dir;
    }
  }
  if (options?.legacy && !executable && !process.versions.electron) {
    executable = process.execPath;
  }
  if (localRoot && executable) {
    const bin = path.join(localRoot, 'bin');
    const current = augmentedPath ?? pathVal;
    if (await isExecutableFile(path.join(bin, 'gh')) && !(await findExecutableInDirs(current.split(path.delimiter), 'gh'))) {
      augmentedPath = current ? `${current}${path.delimiter}${bin}` : bin;
    }
  }
  const needsCopy = Boolean(augmentedPath || (options?.legacy && executable) || options?.webhookHealthy);
  if (!needsCopy) return { env, executable };
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  if (augmentedPath) nextEnv[pathKey] = augmentedPath;
  if (options?.legacy && executable) nextEnv.CINDY_HOOK_NODE = executable;
  if (options?.webhookHealthy) nextEnv.CINDY_PR_WEBHOOK_HEALTHY = '1';
  return { env: nextEnv, executable };
}

const HOOK_NODE_MIN_VERSION = 18;
const HOOK_NODE_PROBE_TIMEOUT_MS = 3_000;
const NODE_COMMAND_RE = /^(?:node|node\.exe)(?:\s|$)/i;
const HOOK_NODE_MISSING_EXIT_CODE = 127;

export const HOOK_NODE_MISSING_MESSAGE =
  `node is not on PATH: this pre-run check needs Node.js ${HOOK_NODE_MIN_VERSION} or newer. `
  + 'Install Node.js, add its executable directory to the PATH used to start Cindy, then restart Cindy.';

export const HOOK_NODE_REQUIRED_CODE = 'HOOK_NODE_REQUIRED';

export function isHookNodeRequiredError(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === HOOK_NODE_REQUIRED_CODE;
}

function hookNodeRequiredError(message: string): Error {
  return Object.assign(new Error(message), { code: HOOK_NODE_REQUIRED_CODE });
}

export function hookCommandNeedsNode(command: string): boolean {
  return NODE_COMMAND_RE.test(command.trim());
}

type HookNodeProbeOutcome =
  | { status: 'found'; version: string }
  | { status: 'missing' }
  | { status: 'inconclusive' };

async function probeHookNodeVersion(
  env: NodeJS.ProcessEnv,
  options?: { cwd?: string; timeoutMs?: number },
): Promise<HookNodeProbeOutcome> {
  const timeoutMs = options?.timeoutMs === undefined
    ? HOOK_NODE_PROBE_TIMEOUT_MS
    : Math.max(0, options.timeoutMs);
  if (timeoutMs <= 0) return { status: 'inconclusive' };
  return new Promise((resolve) => {
    let settled = false;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (outcome: HookNodeProbeOutcome): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      if (child?.pid) {
        killProcessTree(child.pid, child);
      } else {
        try {
          child?.kill('SIGKILL');
        } catch {
        }
      }
      finish({ status: 'inconclusive' });
    }, timeoutMs);
    timer.unref?.();
    try {
      child = spawn('node --version', {
        shell: true,
        cwd: options?.cwd,
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      finish({ status: 'missing' });
      return;
    }
    let out = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      if (out.length > 64) return;
      out += chunk.toString('utf8');
    });
    child.on('error', () => finish({ status: 'missing' }));
    child.on('close', (code) => {
      if (code !== 0) {
        finish({ status: 'missing' });
        return;
      }
      const version = out.trim().split(/\s+/)[0];
      finish(parseSemverTuple(version)[0] > 0
        ? { status: 'found', version }
        : { status: 'inconclusive' });
    });
  });
}

async function resolveHookNodeAvailability(
  env: NodeJS.ProcessEnv,
  options?: { cwd?: string; timeoutMs?: number; prGate?: boolean; fallbackDirs?: readonly string[] },
): Promise<{ found: boolean; version?: string }> {
  const timeoutMs = options?.timeoutMs === undefined
    ? HOOK_NODE_PROBE_TIMEOUT_MS
    : Math.max(0, options.timeoutMs);
  if (timeoutMs <= 0) return { found: false };
  const deadline = Date.now() + timeoutMs;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), timeoutMs);
    timer.unref?.();
  });
  try {
    const outcome = await Promise.race([
      (async (): Promise<HookNodeProbeOutcome | undefined> => {
        const resolved = await resolveHookNodeEnv(env, {
          prGate: options?.prGate,
          fallbackDirs: options?.fallbackDirs,
        });
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { status: 'inconclusive' };
        return probeHookNodeVersion(resolved.env, { cwd: options?.cwd, timeoutMs: remaining });
      })(),
      expired,
    ]);
    return outcome?.status === 'found' ? { found: true, version: outcome.version } : { found: false };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function assertPreRunHookNodeAvailable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  options?: { cwd?: string; fallbackDirs?: readonly string[]; timeoutMs?: number },
): Promise<void> {
  if (!hookCommandNeedsNode(command)) return;
  const prGate = isCwdIndependentPrGateCommand(command, env);
  const { found, version } = await resolveHookNodeAvailability(env, {
    prGate,
    cwd: options?.cwd,
    fallbackDirs: options?.fallbackDirs,
    timeoutMs: options?.timeoutMs,
  });
  if (!found) throw hookNodeRequiredError(HOOK_NODE_MISSING_MESSAGE);
  const [major] = parseSemverTuple(version ?? '');
  if (major < HOOK_NODE_MIN_VERSION) {
    throw hookNodeRequiredError(
      `node ${version} is too old: this pre-run check needs Node.js ${HOOK_NODE_MIN_VERSION} or newer. `
      + 'Update Node.js, then restart Cindy.',
    );
  }
}

export async function stabilizeScheduleHookCommand(
  input: { command: string; workingDir?: string; env?: NodeJS.ProcessEnv; decoupledPrWatch?: boolean },
  pluginSkillProjection?: PluginSkillProjectionRemapTarget,
): Promise<string> {
  await assertPreRunHookCommandSyntax(input.command);
  const env = input.env ?? process.env;
  const cwd = input.decoupledPrWatch === true && isCwdIndependentPrGateCommand(input.command, env)
    ? await neutralPreRunHookCwd()
    : input.workingDir?.trim() ? input.workingDir : os.homedir();
  await assertPreRunHookNodeAvailable(input.command, env, { cwd });
  return stabilizeHookCommand(input.command, input.workingDir, undefined, undefined, pluginSkillProjection);
}

async function neutralPreRunHookCwd(): Promise<string> {
  const dir = os.tmpdir();
  try {
    if ((await stat(dir)).isDirectory()) return dir;
  } catch {
  }
  return os.homedir();
}

export type PreRunHookResult = PreRunHookRunResult;

export function buildSkipResultText(hook: PreRunHookResult): string {
  const head = `pre-run hook exit ${hook.exitCode ?? '?'} — ${hook.durationMs}ms`;
  const out = hook.stdout.trim();
  return out ? `${head} — ${firstLine(out)}` : head;
}

function parseNextCheckAt(stdout: string, now: number): number | undefined {
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^CINDY_NEXT_CHECK_AT=(\d+)$/.exec(line.trim());
    if (!match) continue;
    const ts = Number(match[1]);
    if (!Number.isFinite(ts) || ts <= now) continue;
    return Math.min(Math.ceil(ts), now + MAX_NEXT_CHECK_AHEAD_MS);
  }
  return undefined;
}

function parsePrCheckOutput(stdout: string) {
  const prefix = 'CINDY_PR_CHECK_DIAGNOSIS ';
  const marker = stdout.split(/\r?\n/).find(line => line.startsWith(prefix));
  if (!marker) return;
  try {
    const device = process.versions.electron ? deviceName() : process.env.CINDY_HOST_DEVICE_NAME?.trim() || deviceName();
    return readPrCheckDiagnosis({ ...JSON.parse(marker.slice(prefix.length)), device });
  } catch {
    return undefined;
  }
}

function firstLine(text: string): string {
  const line = text.split(/\r?\n/, 1)[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

const NODE_CRASH_LOCATION = /^(?:node:|file:|\/|[A-Za-z]:[\\/]).*:\d+$/;
const NODE_ERROR_LINE = /^(?:Uncaught )?(?:[A-Z][\w$]*)?(?:Error|Exception)(?: \[[\w-]+\])?: \S/;

function hasNodeStackFrame(lines: string[], error: number): boolean {
  let frame = error + 1;
  if (lines[frame] === 'Require stack:' && /^Error: Cannot find module '.+'$/.test(lines[error])) {
    const start = frame + 1;
    frame = start;
    while (/^- \S/.test(lines[frame] ?? '')) frame++;
    if (frame === start) return false;
  }
  return /^\s+at \S/.test(lines[frame] ?? '');
}

function stderrFailureReason(stderr: string, truncated: boolean): string {
  const text = stderr.trim();
  if (!truncated && text.startsWith('{')) {
    try {
      const payload = JSON.parse(text) as { error?: { message?: unknown } };
      const message = payload.error?.message;
      if (typeof message === 'string') {
        const summary = message.replace(/\s+/g, ' ').trim();
        if (summary) return firstLine(summary);
      }
    } catch {
    }
  }
  const lines = text.split(/\r?\n/);
  const location = lines.findIndex(line => NODE_CRASH_LOCATION.test(line));
  if (location < 0) return firstLine(text);
  const error = lines.findIndex(line => NODE_ERROR_LINE.test(line));
  if (error <= location) return firstLine(text);
  if (location > 0 && (truncated || text.startsWith('{')
    || !lines.slice(location + 1, error).some(line => /^\s*\^+\s*$/.test(line))
    || !hasNodeStackFrame(lines, error))) return firstLine(text);
  return firstLine(lines[error]);
}

const POSIX_SHELL = '/bin/sh';
const SYNTAX_CHECK_TIMEOUT_MS = 5_000;

const SYNTAX_CACHE_MAX = 128;
const shellSyntaxCache = new Map<string, string | null>();

function rememberSyntaxVerdict(command: string, error: string | null): void {
  shellSyntaxCache.delete(command);
  shellSyntaxCache.set(command, error);
  if (shellSyntaxCache.size > SYNTAX_CACHE_MAX) {
    const oldest = shellSyntaxCache.keys().next().value;
    if (oldest !== undefined) shellSyntaxCache.delete(oldest);
  }
}

export function findShellSyntaxError(
  command: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string | undefined> {
  if (process.platform === 'win32' || options.signal?.aborted) return Promise.resolve(undefined);
  const cached = shellSyntaxCache.get(command);
  if (cached !== undefined) {
    rememberSyntaxVerdict(command, cached);
    return Promise.resolve(cached ?? undefined);
  }
  return new Promise((resolve) => {
    try {
      execFile(
        POSIX_SHELL,
        ['-n', '-c', command],
        {
          timeout: Math.min(SYNTAX_CHECK_TIMEOUT_MS, options.timeoutMs ?? SYNTAX_CHECK_TIMEOUT_MS),
          signal: options.signal,
        },
        (err, _stdout, stderr) => {
          if (!err) {
            rememberSyntaxVerdict(command, null);
            resolve(undefined);
            return;
          }
          if (typeof err.code !== 'number') {
            resolve(undefined);
            return;
          }
          const error = String(stderr).trim() || `${POSIX_SHELL} -n exited with code ${err.code}`;
          rememberSyntaxVerdict(command, error);
          resolve(error);
        },
      );
    } catch {
      resolve(undefined);
    }
  });
}

export async function assertPreRunHookCommandSyntax(command: string): Promise<void> {
  if (parseCindyNodeScriptPath(command)) return;
  const syntaxError = await findShellSyntaxError(resolveHookCommand(command));
  if (syntaxError) {
    throw new Error(
      `invalid pre-run hook configuration: shell syntax error in command: ${firstLine(syntaxError)}`,
    );
  }
}

const SPAWN_CWD_DIAGNOSIS_TIMEOUT_MS = 2_000;

export async function probeSpawnWorkingDir(
  cwd: string | undefined,
  options: {
    timeoutMs?: number;
    signal?: AbortSignal;
    statDir?: (dir: string) => Promise<{ isDirectory(): boolean }>;
    runBounded?: typeof runBoundedWorkdirOperation;
  } = {},
): Promise<string | undefined> {
  if (!cwd?.trim() || options.signal?.aborted) return undefined;
  const target = cwd;
  const budgetMs = options.timeoutMs === undefined
    ? SPAWN_CWD_DIAGNOSIS_TIMEOUT_MS
    : Math.min(SPAWN_CWD_DIAGNOSIS_TIMEOUT_MS, Math.max(0, options.timeoutMs));
  if (budgetMs <= 0) return undefined;
  const statDir = options.statDir ?? stat;
  const runBounded = options.runBounded ?? runBoundedWorkdirOperation;
  const probeKey = `pre-run-hook-spawn-cwd:${target}`;
  return new Promise<string | undefined>((resolve) => {
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = (): void => finish(undefined);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    void runBounded(target, probeKey, budgetMs, () => statDir(target)).then(
      (entry) => finish(entry.isDirectory() ? undefined : `working directory is not a directory: ${target}`),
      (error: unknown) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT') finish(`working directory does not exist: ${target}`);
        else if (code === 'ENOTDIR') finish(`working directory is not a directory: ${target}`);
        else finish(undefined);
      },
    );
  });
}

export async function formatSpawnCwdError(
  err: unknown,
  cwd: string | undefined,
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<string> {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if ((code !== 'ENOENT' && code !== 'ENOTDIR') || !cwd?.trim()) return rawMessage;
  const cwdError = await probeSpawnWorkingDir(cwd, options);
  return cwdError ?? rawMessage;
}

export function resolvePreRunHookTimeoutMs(timeoutMs: number | undefined): number | undefined {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return undefined;
  }
  return Math.floor(timeoutMs);
}

export async function executePreRunHook(input: PreRunHookInput): Promise<PreRunHookResult> {
  const timeoutMs = resolvePreRunHookTimeoutMs(input.timeoutMs);
  const startedAt = Date.now();
  const enforceSleepTimeout = preRunHookTimeoutGate.isEnforcing();
  const suspendedAtStartMs = getPowerSleepTime().suspendedMs;
  const timeoutStartedAt = startedAt - suspendedAtStartMs;
  const currentRemainingMs = (): number | undefined =>
    timeoutMs === undefined ? undefined : Math.max(0, timeoutMs - (awakeNow() - timeoutStartedAt));
  const abortedResult = (): PreRunHookResult => ({
    status: 'aborted',
    decision: 'block',
    exitCode: null,
    durationMs: Date.now() - startedAt,
    stdout: '',
    stderr: '',
    stdoutTruncated: false,
    stderrTruncated: false,
    timedOut: false,
    aborted: true,
  });
  if (input.signal?.aborted) return abortedResult();

  input.assertCurrent?.();
  const resolved = resolveHookCommand(input.command);
  const env = input.env ?? process.env;
  const legacy = usesLegacyNode(input.command);
  const nodeScript = parseCindyNodeScriptPath(input.command);
  const prGate = isCwdIndependentPrGateCommand(input.command, env);
  const pins = input.executionPaths;
  if (pins && (!input.cwd || pins.cwd !== input.cwd || !input.assertCurrent))
    throw new Error('Hook execution scope is unavailable');
  const paths: Awaited<ReturnType<typeof captureExecutionPath>>[] = [];
  const executionPathTimeoutMs = (): number | undefined => {
    const remaining = currentRemainingMs();
    return remaining === undefined ? undefined : Math.min(5_000, Math.max(1, remaining));
  };
  if (pins) {
    try {
      paths.push(await captureExecutionPath(pins.cwd, 'directory', {
        signal: input.signal,
        timeoutMs: executionPathTimeoutMs(),
      }));
      const scripts = new Set(pins.scripts.map(script => path.resolve(pins.cwd, script)));
      if (nodeScript) scripts.add(path.resolve(pins.cwd, nodeScript));
      for (const script of scripts) {
        paths.push(await captureExecutionPath(script, 'file', {
          signal: input.signal,
          timeoutMs: executionPathTimeoutMs(),
        }));
      }
    } catch (error) {
      if (input.signal?.aborted) return abortedResult();
      throw error;
    }
    if (input.signal?.aborted) return abortedResult();
    input.assertCurrent?.();
  }
  const verifyPathsBeforeSpawn = pins
    ? async () => {
        const verifyTimeout = executionPathTimeoutMs();
        for (const item of paths) await item.assertCurrent(input.signal, verifyTimeout);
      }
    : undefined;
  const syntaxError = nodeScript
    ? undefined
    : await findShellSyntaxError(resolved, {
        signal: input.signal,
        timeoutMs,
      });
  if (input.signal?.aborted) return abortedResult();
  const remainingTimeoutMs = currentRemainingMs();
  if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
    return {
      status: 'timed_out',
      decision: 'block',
      exitCode: null,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: '',
      stdoutTruncated: false,
      stderrTruncated: false,
      timedOut: true,
      aborted: false,
      error: `pre-run hook timed out after ${timeoutMs}ms`,
    };
  }
  if (syntaxError) {
    return {
      status: 'failed',
      decision: 'block',
      exitCode: null,
      durationMs: Date.now() - startedAt,
      stdout: '',
      stderr: capAppendBase('', syntaxError, OUTPUT_CAP),
      stdoutTruncated: false,
      stderrTruncated: syntaxError.length > OUTPUT_CAP,
      timedOut: false,
      aborted: false,
      error: `shell syntax error in command: ${firstLine(syntaxError)}`,
    };
  }

  return new Promise<PreRunHookResult>((resolve, reject) => {
    let stdout = '';
    const recheckMarker = `CINDY_RECHECK_PENDING=${input.stdinPayload.runId}`;
    const byteMarker = Buffer.from(recheckMarker).toString('latin1');
    let recheckMarkers = 0;
    let markerEnd = 0;
    let stdoutBytes = 0;
    let stdoutLine: string | undefined = '';
    let stderr = '';
    let stderrOverride: string | undefined;
    let timedOut = false;
    let aborted = false;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const appendStdout = (text: string) => {
      if (stdout.length + text.length > OUTPUT_CAP) stdoutTruncated = true;
      stdout = capAppendBase(stdout, text, OUTPUT_CAP);
    };
    const appendStderr = (text: string) => {
      if (stderr.length + text.length > OUTPUT_CAP) stderrTruncated = true;
      stderr = capAppendBase(stderr, text, OUTPUT_CAP);
    };
    let settled = false;
    let child: ReturnType<typeof spawn>;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let forceSettleTimer: ReturnType<typeof setTimeout> | undefined;
    let killInitiated = false;
    let unsubscribeAwake: (() => void) | undefined;
    const cancelTimeout = (): void => {
      if (timer) clearTimeout(timer);
      timer = undefined;
      unsubscribeAwake?.();
      unsubscribeAwake = undefined;
    };

    const settle = (partial: { exitCode: number | null; spawnError?: string }): void => {
      if (settled) return;
      settled = true;
      cancelTimeout();
      if (forceSettleTimer) {
        clearTimeout(forceSettleTimer);
        forceSettleTimer = undefined;
      }
      input.signal?.removeEventListener('abort', onAbort);
      appendStdout(stdoutDecoder.end());
      appendStderr(stderrDecoder.end());
      const exitCode = partial.exitCode;
      const status = aborted
        ? 'aborted'
        : timedOut
          ? 'timed_out'
          : partial.spawnError
            ? 'failed'
            : exitCode === 0
              ? 'passed'
              : exitCode === PRE_RUN_HOOK_SKIP_EXIT_CODE
                ? 'skipped'
                : 'failed';
      const now = Date.now();
      const safeStdout = status === 'aborted' ? '' : stdout;
      if (stdoutLine === byteMarker) {
        recheckMarkers++;
        markerEnd = stdoutBytes;
      }
      const recheckPending = status === 'passed' && recheckMarkers === 1 && markerEnd <= OUTPUT_CAP;
      const safeStderr = status === 'aborted' ? '' : stderrOverride ?? stderr;
      const safeStdoutTruncated = status === 'aborted' ? false : stdoutTruncated;
      const safeStderrTruncated = status === 'aborted' ? false : stderrTruncated;
      const diagnosis = status === 'failed' && !safeStdoutTruncated ? parsePrCheckOutput(safeStdout) : undefined;
      const nextCheckAt = status === 'skipped' && !safeStdoutTruncated ? parseNextCheckAt(safeStdout, now) : undefined;
      resolve({
        status,
        ...(diagnosis && { prCheckDiagnosis: diagnosis }),
        ...(recheckPending && { recheckPending: true as const }),
        ...(nextCheckAt !== undefined && { nextCheckAt }),
        ...(status === 'passed' || (status === 'skipped' && !safeStdoutTruncated
          && safeStdout.split(/\r?\n/).includes('CINDY_PRECHECK_OK')) ? { checkSucceeded: true as const } : {}),
        decision: status === 'passed' ? 'run' : status === 'skipped' ? 'skip' : 'block',
        exitCode,
        durationMs: now - startedAt,
        stdout: status === 'passed' && recheckMarkers > 0
          ? safeStdout.split('\n').filter((line, index, lines) => index === lines.length - 1
              ? safeStdoutTruncated || line !== recheckMarker
              : line !== recheckMarker && line !== `${recheckMarker}\r`).join('\n')
          : safeStdout,
        stderr: safeStderr,
        stdoutTruncated: safeStdoutTruncated,
        stderrTruncated: safeStderrTruncated,
        timedOut,
        aborted,
        spawnError: partial.spawnError,
        error:
          partial.spawnError ??
          (timedOut
            ? `pre-run hook timed out after ${timeoutMs ?? 0}ms`
            : !aborted && exitCode === null
              ? 'pre-run hook exited without a valid result'
              : undefined),
      });
    };

    const armForceSettle = (): void => {
      if (settled || forceSettleTimer) return;
      forceSettleTimer = setTimeout(() => {
        forceSettleTimer = undefined;
        settle({ exitCode: null });
      }, 1_000);
      forceSettleTimer.unref?.();
    };

    const killHookChild = (): void => {
      if (!child) {
        settle({ exitCode: null });
        return;
      }
      if (killInitiated) return;
      killInitiated = true;
      killProcessTree(child.pid, child, armForceSettle);
    };

    const armTimeout = (delayMs: number): void => {
      timer = setTimeout(onTimeout, delayMs);
      timer.unref?.();
    };
    const onTimeout = (): void => {
      cancelTimeout();
      if (settled || aborted) return;
      if (preRunHookTimeoutGate.hold()) {
        unsubscribeAwake = preRunHookTimeoutGate.subscribeAwake(onTimeout);
        return;
      }
      const remaining = currentRemainingMs();
      if (remaining !== undefined && remaining > 0
        && (enforceSleepTimeout || getPowerSleepTime().suspendedMs !== suspendedAtStartMs)) {
        armTimeout(remaining);
        return;
      }
      timedOut = true;
      killHookChild();
    };
    if (remainingTimeoutMs !== undefined) armTimeout(remainingTimeoutMs);

    const onAbort = (): void => {
      aborted = true;
      cancelTimeout();
      killHookChild();
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const webhookHealthy = input.stdinPayload.webhookHealthy === true;
    const explicitCwd = input.cwd?.trim() ? input.cwd : undefined;
    const effectiveCwd = explicitCwd ?? os.homedir();
    let spawnErrorPending = false;
    const launchChild = (resolvedEnv: { env: NodeJS.ProcessEnv; executable?: string }): void => {
      if (settled || aborted || timedOut) return;
      try {
        input.assertCurrent?.();
        for (const item of paths) item.assertCurrentSync();
      } catch (error) {
        if (settled || aborted) return;
        settled = true;
        cancelTimeout();
        input.signal?.removeEventListener('abort', onAbort);
        reject(error);
        return;
      }
      try {
        if (legacy && !resolvedEnv.executable) throw new Error('xdt-node requires a Node executable on PATH');
        const nodeScriptEnv = webhookHealthy
          ? { ...(input.env ?? {}), CINDY_PR_WEBHOOK_HEALTHY: '1' }
          : input.env;
        child = nodeScript
          ? spawnNodeScript(path.resolve(effectiveCwd, nodeScript), effectiveCwd, nodeScriptEnv)
          : spawn(resolved, {
              shell: true,
              cwd: effectiveCwd,
              windowsHide: true,
              stdio: ['pipe', 'pipe', 'pipe'],
              env: resolvedEnv.env,
              detached: process.platform !== 'win32',
            });
      } catch (err) {
        spawnErrorPending = true;
        void formatSpawnCwdError(err, effectiveCwd, {
          timeoutMs: currentRemainingMs(),
          signal: input.signal,
        }).then((spawnError) => settle({ exitCode: null, spawnError }));
        return;
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        appendStdout(stdoutDecoder.write(chunk));

        const lines = chunk.toString('latin1').split('\n');
        for (const [index, part] of lines.entries()) {
          stdoutBytes += part.length;
          stdoutLine = stdoutLine !== undefined && stdoutLine.length + part.length <= byteMarker.length + 1
            ? stdoutLine + part : undefined;
          if (index === lines.length - 1) break;
          stdoutBytes++;
          if (stdoutLine === byteMarker || stdoutLine === `${byteMarker}\r`) {
            recheckMarkers++;
            markerEnd = stdoutBytes;
          }
          stdoutLine = '';
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        appendStderr(stderrDecoder.write(chunk));
      });
      child.on('error', (err) => {
        spawnErrorPending = true;
        void formatSpawnCwdError(err, effectiveCwd, {
          timeoutMs: currentRemainingMs(),
          signal: input.signal,
        }).then((spawnError) => settle({ exitCode: null, spawnError }));
      });
      if (nodeScript && process.versions.electron && remainingTimeoutMs !== undefined) {
        child.once('exit', (code) => {
          if (code !== null) cancelTimeout();
        });
      }
      child.on('close', (code) => {
        if (spawnErrorPending) return;
        if (nodeScript && code === null && !aborted && !timedOut && explicitCwd) {
          void probeSpawnWorkingDir(explicitCwd, {
            timeoutMs: currentRemainingMs(),
            signal: input.signal,
          }).then((spawnError) =>
            settle({ exitCode: code, ...(spawnError ? { spawnError } : {}) }),
          );
          return;
        }
        cancelTimeout();
        void (async () => {
          let exitCode = code;
          if (code !== null && code !== 0 && code !== PRE_RUN_HOOK_SKIP_EXIT_CODE
            && hookCommandNeedsNode(input.command)) {
            const probe = await probeHookNodeVersion(resolvedEnv.env, {
              cwd: effectiveCwd,
              timeoutMs: currentRemainingMs(),
            });
            if (probe.status === 'missing') {
              stderrOverride = HOOK_NODE_MISSING_MESSAGE;
              exitCode = HOOK_NODE_MISSING_EXIT_CODE;
            }
          }
          settle({ exitCode });
        })();
      });

      try {
        child.stdin?.on('error', () => undefined);
        child.stdin?.write(JSON.stringify({ ...input.stdinPayload, recheckPendingSupported: true }));
        child.stdin?.end();
      } catch {
      }
    };
    const spawnNow = (resolvedEnv: { env: NodeJS.ProcessEnv; executable?: string }): void => {
      if (settled || aborted || timedOut) return;
      if (!verifyPathsBeforeSpawn) {
        launchChild(resolvedEnv);
        return;
      }
      void verifyPathsBeforeSpawn().then(
        () => launchChild(resolvedEnv),
        (error) => {
          if (settled || aborted) return;
          settled = true;
          cancelTimeout();
          input.signal?.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    };
    const start = (resolvedEnv: { env: NodeJS.ProcessEnv; executable?: string }): void => {
      if (settled || aborted || timedOut) return;
      if (explicitCwd) {
        void probeSpawnWorkingDir(explicitCwd, {
          timeoutMs: currentRemainingMs(),
          signal: input.signal,
        }).then((cwdError) => {
          if (settled || aborted || timedOut) return;
          if (cwdError) {
            settle({ exitCode: null, spawnError: cwdError });
            return;
          }
          spawnNow(resolvedEnv);
        });
        return;
      }
      spawnNow(resolvedEnv);
    };
    if (nodeScript) {
      start({ env });
    } else {
      void resolveHookNodeEnv(env, { legacy, webhookHealthy, prGate }).then(
        start,
        error => settle({ exitCode: null, spawnError: String(error) }),
      );
    }
  });
}

export function formatPreRunHookFailure(result: PreRunHookResult): string {
  const plugin = result.missingPlugin;
  if (plugin) {
    const label = plugin.name ? `"${plugin.name}" (${plugin.ghostId})` : `"${plugin.ghostId}"`;
    return `pre-run hook failed: plugin ${label} is ${
      plugin.installed ? 'not enabled' : 'not installed'
    }, so its check script is missing. ${plugin.installed ? 'Enable' : 'Install'} the plugin to resume this task.`;
  }
  if (result.status === 'timed_out') return result.error ?? 'pre-run hook timed out';
  if (result.error) return `pre-run hook failed: ${result.error}`;
  const reason = stderrFailureReason(result.stderr, result.stderrTruncated);
  return `pre-run hook failed with exit code ${result.exitCode ?? 'unknown'}${reason ? `: ${reason}` : ''}`;
}

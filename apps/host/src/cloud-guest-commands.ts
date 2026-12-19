import { execFile } from 'node:child_process';
import { mkdir, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const CLOUD_GUEST_COMMAND_NAMES: readonly string[] = ['cindy-host-update'];
export const CLOUD_GUEST_OUTPUT_LIMIT = 24 * 1024;
export const CLOUD_GUEST_CHECK_MS = 10_000;
export const CLOUD_GUEST_RETRY_MS = 60_000;
export const CLOUD_GUEST_BACKOFF_MS = 30 * 60_000;
export const CLOUD_GUEST_DEADLINE_GRACE_MS = 10 * 60_000;

const SUDO = '/usr/bin/sudo';
const SYSTEMCTL = '/usr/bin/systemctl';
const SYSTEMD_RUN = '/usr/bin/systemd-run';
const SHELL = '/bin/sh';
const SYSTEM_SLICE = '/sys/fs/cgroup/system.slice';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SCRIPT = 1024 * 1024;
const MAX_TIMEOUT_SECONDS = 24 * 3600;
const UNIT_PROPERTIES = 'LoadState,ActiveState,SubState,Result,ExecMainStatus';
const RUNNING_STATES = new Set(['activating', 'deactivating', 'reloading', 'refreshing']);

export type CloudGuestIdentity = { membershipId: string; organizationId: string };
export type CloudGuestCommand = { id: string; name: string; script: string; timeoutSeconds: number };
export type CloudGuestTake = { command: CloudGuestCommand | null; pollSeconds: number | null };
export type CloudGuestReport = { status: 'SUCCESS' | 'FAILED' | 'TIMEOUT'; exitCode: number | null; output: string };
export type CloudGuestRun = (file: string, args: readonly string[]) => Promise<{ code: number | null; stdout: string }>;

export function matchesCloudGuestToken(
  token: string | null | undefined,
  guest: CloudGuestIdentity,
): boolean {
  if (!token || !guest.membershipId || !guest.organizationId) return false;
  const parts = token.split('.');
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    const claims = parsed as Record<string, unknown>;
    return claims.sub === guest.membershipId
      && claims.ctx === 'org'
      && claims.org === guest.organizationId;
  } catch {
    return false;
  }
}

export interface CloudGuestCommandPorts {
  dir: string;
  ready(): boolean;
  take(): Promise<unknown>;
  report(id: string, report: CloudGuestReport): Promise<unknown>;
  run?: CloudGuestRun;
  cgroupRoot?: string;
  now?: () => number;
  schedule?: (run: () => void, ms: number) => () => void;
  log: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}

export function runCloudGuestProgram(file: string, args: readonly string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise(resolve => {
    execFile(file, [...args], { timeout: 30_000, maxBuffer: 64 * 1024, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({ code, stdout: String(stdout ?? '') });
    });
  });
}

export function readCloudGuestTake(value: unknown): CloudGuestTake | null {
  if (!value || typeof value !== 'object') return null;
  const { command, pollSeconds } = value as Record<string, unknown>;
  if (pollSeconds !== null && (typeof pollSeconds !== 'number' || !Number.isFinite(pollSeconds))) return null;
  if (command === null || command === undefined) return { command: null, pollSeconds };
  if (typeof command !== 'object') return null;
  const { id, name, script, timeoutSeconds } = command as Record<string, unknown>;
  if (typeof id !== 'string' || !ID.test(id) || typeof name !== 'string' || typeof script !== 'string'
      || typeof timeoutSeconds !== 'number' || !Number.isInteger(timeoutSeconds)) return null;
  return { command: { id, name, script, timeoutSeconds }, pollSeconds };
}

export function cloudGuestUnitReport(properties: string, output: string): CloudGuestReport | null {
  const unit: Record<string, string> = Object.fromEntries(properties.split('\n').filter(line => line.includes('=')).map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));
  const gone = unit.LoadState === 'not-found';
  const state = gone ? 'gone' : unit.ActiveState ?? '';
  if (!state || RUNNING_STATES.has(state) || (state === 'active' && unit.SubState !== 'exited')) return null;
  const result = gone ? '' : unit.Result ?? '';
  const status = Number(unit.ExecMainStatus);
  const exitCode = unit.ExecMainStatus && Number.isInteger(status) && status >= 0 && status <= 255 ? status : null;
  if (state === 'active' && result === 'success') return { status: 'SUCCESS', exitCode: exitCode ?? 0, output };
  if (result === 'timeout') return { status: 'TIMEOUT', exitCode: null, output };
  return { status: 'FAILED', exitCode: result === 'exit-code' ? exitCode : null, output };
}

async function tail(file: string) {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return '';
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, CLOUD_GUEST_OUTPUT_LIMIT);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    return buffer.toString('utf8').slice(-CLOUD_GUEST_OUTPUT_LIMIT);
  } finally {
    await handle.close();
  }
}

const statusOf = (error: unknown) => {
  const value = error as { statusCode?: unknown } | null;
  return typeof value?.statusCode === 'number' ? value.statusCode : 0;
};

export function createCloudGuestCommands(ports: CloudGuestCommandPorts) {
  const run = ports.run ?? runCloudGuestProgram;
  const now = ports.now ?? Date.now;
  const cgroupRoot = ports.cgroupRoot ?? SYSTEM_SLICE;
  const schedule = ports.schedule ?? ((task: () => void, ms: number) => {
    const timer = setTimeout(task, ms);
    timer.unref();
    return () => clearTimeout(timer);
  });
  const files = (id: string) => ({
    record: path.join(ports.dir, `${id}.json`),
    script: path.join(ports.dir, `${id}.sh`),
    log: path.join(ports.dir, `${id}.log`),
    unit: `cindy-host-command-${id}.service`,
  });
  let cancel: (() => void) | null = null;
  let busy = false;
  let stopped = true;
  let finished = false;
  let runGeneration = 0;
  let wakePending = false;

  const isCurrent = (gen: number) => !stopped && gen === runGeneration && ports.ready();

  const processesRunning = (unit: string) => readFile(path.join(cgroupRoot, unit, 'cgroup.events'), 'utf8')
    .then(events => /^populated 1$/m.test(events), () => false);

  const parseTerminalReport = (value: unknown): CloudGuestReport | null => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (raw.status !== 'SUCCESS' && raw.status !== 'FAILED' && raw.status !== 'TIMEOUT') return null;
    if (raw.exitCode !== null && (typeof raw.exitCode !== 'number' || !Number.isInteger(raw.exitCode))) return null;
    if (typeof raw.output !== 'string') return null;
    return { status: raw.status, exitCode: raw.exitCode, output: raw.output };
  };

  async function discard(id: string) {
    const { record, script, log, unit } = files(id);
    await run(SUDO, ['-n', SYSTEMCTL, 'stop', unit]);
    await run(SUDO, ['-n', SYSTEMCTL, 'reset-failed', unit]);
    await Promise.all([record, script, log].map(file => rm(file, { force: true })));
  }

  async function reportOnce(id: string, report: CloudGuestReport, gen: number) {
    if (!isCurrent(gen)) return false;
    try {
      await ports.report(id, report);
      ports.log.info('cloud_guest_command.reported', `id=${id}`, `status=${report.status}`, `exit=${report.exitCode}`);
      return true;
    } catch (error) {
      const status = statusOf(error);
      ports.log.warn('cloud_guest_command.report_failed', `id=${id}`, `status=${status}`);
      return (status === 403 || status === 404) && isCurrent(gen);
    }
  }

  async function settle(gen: number) {
    const names = await readdir(ports.dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    let running = false;
    for (const name of names) {
      if (!isCurrent(gen)) return false;
      const id = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
      if (!ID.test(id)) continue;
      const { record, unit, log } = files(id);
      const saved = await readFile(record, 'utf8').then(text => JSON.parse(text) as Record<string, unknown>).catch(() => null);
      if (saved?.id !== id || typeof saved.startedAt !== 'number' || typeof saved.timeoutSeconds !== 'number') {
        await discard(id);
        continue;
      }
      const terminalReport = parseTerminalReport(saved.terminalReport);
      if (terminalReport) {
        if (!isCurrent(gen)) return false;
        if (await reportOnce(id, terminalReport, gen)) await discard(id);
        else running = true;
        continue;
      }
      const overdue = now() > saved.startedAt + saved.timeoutSeconds * 1000 + CLOUD_GUEST_DEADLINE_GRACE_MS;
      if (!overdue && (await processesRunning(unit))) {
        running = true;
        continue;
      }
      const shown = await run(SYSTEMCTL, ['show', unit, `--property=${UNIT_PROPERTIES}`]);
      const output = await tail(log);
      const report = shown.code === 0 ? cloudGuestUnitReport(shown.stdout, output) : null;
      if (!report && !overdue) {
        running = true;
        continue;
      }
      if (!isCurrent(gen)) return false;
      if (await reportOnce(id, report ?? { status: 'TIMEOUT', exitCode: null, output }, gen)) await discard(id);
      else running = true;
    }
    return running;
  }

  async function launch(command: CloudGuestCommand, gen: number) {
    const { id, name, script, timeoutSeconds } = command;
    const paths = files(id);
    const failedReport: CloudGuestReport = { status: 'FAILED', exitCode: null, output: '' };
    const startedAt = now();
    const saveTerminalFailure = async () => {
      await mkdir(ports.dir, { recursive: true, mode: 0o700 });
      await writeFile(
        paths.record,
        JSON.stringify({ id, name, startedAt, timeoutSeconds, terminalReport: failedReport }),
        { mode: 0o600 },
      );
    };
    const refuse = async (reason: string) => {
      ports.log.warn('cloud_guest_command.refused', `id=${id}`, `reason=${reason}`);
      const reported = await reportOnce(id, failedReport, gen);
      if (reported || reason === 'not-written') {
        await Promise.all([paths.record, paths.script, paths.log].map(file => rm(file, { force: true })));
        return;
      }
      await saveTerminalFailure().catch(() => undefined);
      await Promise.all([paths.script, paths.log].map(file => rm(file, { force: true })));
    };
    if (!CLOUD_GUEST_COMMAND_NAMES.includes(name)) return refuse('unknown-name');
    if (!script || script.length > MAX_SCRIPT || timeoutSeconds < 1 || timeoutSeconds > MAX_TIMEOUT_SECONDS) return refuse('invalid');
    try {
      await mkdir(ports.dir, { recursive: true, mode: 0o700 });
      await writeFile(paths.script, script, { mode: 0o600 });
      await writeFile(paths.log, '', { mode: 0o600 });
      await writeFile(paths.record, JSON.stringify({ id, name, startedAt, timeoutSeconds }), { mode: 0o600 });
    } catch {
      return refuse('not-written');
    }
    if (!isCurrent(gen)) {
      ports.log.warn('cloud_guest_command.start_deferred', `id=${id}`, 'reason=session_changed');
      await saveTerminalFailure().catch(() => undefined);
      await Promise.all([paths.script, paths.log].map(file => rm(file, { force: true })));
      return;
    }
    const started = await run(SUDO, [
      '-n', SYSTEMD_RUN, '--quiet', `--unit=${paths.unit}`, `--description=Cindy cloud maintenance ${name}`,
      '--remain-after-exit', '--property=Type=exec', `--property=RuntimeMaxSec=${timeoutSeconds}`,
      `--property=StandardOutput=append:${paths.log}`, '--property=StandardError=inherit', SHELL, paths.script,
    ]);
    if (started.code === 0) {
      ports.log.info('cloud_guest_command.started', `id=${id}`, `name=${name}`);
      return;
    }
    ports.log.warn('cloud_guest_command.start_failed', `id=${id}`, `code=${started.code}`);
    await saveTerminalFailure().catch(() => undefined);
    if (await reportOnce(id, failedReport, gen)) await discard(id);
  }

  async function tick() {
    if (stopped) return;
    const myGen = runGeneration;
    busy = true;
    let delay = CLOUD_GUEST_RETRY_MS;
    try {
      if (!isCurrent(myGen)) return;
      const settling = await settle(myGen);
      if (!isCurrent(myGen)) return;
      if (settling) {
        delay = CLOUD_GUEST_CHECK_MS;
        return;
      }
      const taken = readCloudGuestTake(await ports.take());
      if (!isCurrent(myGen) || !taken) return;
      if (taken.pollSeconds === null) {
        finished = true;
        return;
      }
      if (taken.command) {
        await launch(taken.command, myGen);
        if (!isCurrent(myGen)) return;
        delay = CLOUD_GUEST_CHECK_MS;
        return;
      }
      delay = Math.min(Math.max(taken.pollSeconds, 30), 600) * 1000;
    } catch (error) {
      const status = statusOf(error);
      const retryAt = (error as { retryAt?: unknown } | null)?.retryAt;
      if ((status === 403 || status === 404) && isCurrent(myGen)) delay = CLOUD_GUEST_BACKOFF_MS;
      else if (typeof retryAt === 'number' && retryAt > now()) delay = Math.min(retryAt - now(), CLOUD_GUEST_BACKOFF_MS);
    } finally {
      busy = false;
      if (!stopped && !finished) {
        const nextDelay = wakePending || myGen !== runGeneration ? 0 : delay;
        wakePending = false;
        cancel = schedule(() => { cancel = null; void tick(); }, nextDelay);
      } else {
        wakePending = false;
      }
    }
  }

  return {
    start() {
      if (finished || !stopped) return;
      stopped = false;
      runGeneration += 1;
      if (busy) {
        wakePending = true;
        return;
      }
      if (!cancel) cancel = schedule(() => { cancel = null; void tick(); }, 0);
    },
    stop() {
      stopped = true;
      runGeneration += 1;
      wakePending = false;
      cancel?.();
      cancel = null;
    },
  };
}

export interface CloudGuestCommandRunner {
  start(): void;
  stop(): void;
}

export interface CloudGuestCommandControllerPorts<Guest extends CloudGuestIdentity> {
  readGuest(): Promise<Guest | null>;
  isReady(guest: Guest): boolean;
  createRunner(guest: Guest): CloudGuestCommandRunner;
  now?: () => number;
  log: { warn(...args: unknown[]): void };
}

function classifyEnrollmentReadError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]+$/.test(code)) return `fs_${code.toLowerCase()}`;
  if (error instanceof SyntaxError) return 'invalid_json';
  const name = error instanceof Error ? error.name : '';
  if (name === 'ZodError') return 'invalid_schema';
  return 'enrollment_unavailable';
}

export function createCloudGuestCommandController<Guest extends CloudGuestIdentity>(
  ports: CloudGuestCommandControllerPorts<Guest>,
): CloudGuestCommandRunner {
  const now = ports.now ?? Date.now;
  let state: 'idle' | 'loading' | 'absent' | 'ready' = 'idle';
  let desired = false;
  let entry: { guest: Guest; runner: CloudGuestCommandRunner } | null = null;
  let lastWarnAt = -Infinity;

  return {
    start() {
      desired = true;
      if (state === 'absent' || state === 'loading') return;
      if (state === 'ready' && entry) {
        if (ports.isReady(entry.guest)) entry.runner.start();
        else entry.runner.stop();
        return;
      }
      state = 'loading';
      void ports.readGuest().then(guest => {
        if (!guest) {
          state = 'absent';
          return;
        }
        const runner = ports.createRunner(guest);
        entry = { guest, runner };
        state = 'ready';
        if (desired && ports.isReady(guest)) runner.start();
      }, (error: unknown) => {
        state = 'idle';
        const current = now();
        if (current - lastWarnAt >= CLOUD_GUEST_RETRY_MS) {
          lastWarnAt = current;
          ports.log.warn('cloud_guest_commands.unavailable', `code=${classifyEnrollmentReadError(error)}`);
        }
      });
    },
    stop() {
      desired = false;
      entry?.runner.stop();
    },
  };
}

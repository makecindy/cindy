import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { app } from 'electron';

import type { ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { parseBailianCodingUsage } from '../../shared/bailianCodingUsage.js';
import { onQuit } from '../lifecycle.js';
import { readBoundBailianPersonalQuota } from './bailian-personal-usage.js';

const TTL = 5 * 60_000;
const MIN_RETRY = 15_000;
type Result = ProviderAccountUsageResult;
interface Session {
  owner: string;
  dir: string;
  executable: string;
  abort: AbortController;
  connected: boolean;
  cleanupFailed?: boolean;
  cleanup?: Promise<boolean>;
  child?: Promise<unknown>;
  pending?: Promise<Result>;
  last?: { result: Result; until: number; readAt: number };
}

const unavailable = (error: Extract<Result, { status: 'unavailable' }>['error']): Result => ({ status: 'unavailable', error });

const standardUnixBinDirs = [
  join('/', 'opt', 'homebrew', 'bin'), join('/', 'usr', 'local', 'bin'), join('/', 'usr', 'bin'), join('/', 'bin'),
];

/** Never execute workdir, profile, renderer or task-supplied commands. */
async function installedCli(): Promise<string | undefined> {
  const home = homedir();
  const localData = process.env.LOCALAPPDATA;
  const roots = process.platform === 'win32'
    ? [join(localData && isAbsolute(localData) ? localData : join(home, 'AppData', 'Local'), 'bailian-cli', 'bin')]
    : [join(home, '.local', 'bin'), ...standardUnixBinDirs];
  for (const root of roots) {
    const executable = join(root, process.platform === 'win32' ? 'bl.exe' : 'bl');
    try {
      await access(executable, constants.X_OK);
      return executable;
    } catch { /* try the next standard install location */ }
  }
  return undefined;
}

export function createBailianPersonalUsageAdapter(currentOwner: () => string, plan: 'token-plan' | 'coding-plan' = 'token-plan') {
  let active: Session | undefined;
  let starting: Promise<Result> | undefined;
  const instanceTag = createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 16);
  const sessionPrefix = plan === 'coding-plan' ? `cindy-bailian-coding-${instanceTag}-` : `cindy-bailian-${instanceTag}-`;
  let clearing: Promise<boolean> | undefined;
  async function clear(session = active): Promise<boolean> {
    if (!session) return clearing ?? true;
    if (session.cleanup) return session.cleanup;
    session.connected = false;
    session.abort.abort();
    // Wait for the CLI to stop before deleting its own isolated profile.
    const cleanup = (async () => {
      await session.child?.catch(() => {});
      try {
        await rm(session.dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
        if (active === session) active = undefined;
        session.cleanupFailed = false;
        return true;
      } catch {
        session.cleanupFailed = true;
        return false;
      }
    })();
    session.cleanup = cleanup;
    clearing = cleanup;
    const removed = await cleanup;
    if (session.cleanup === cleanup) session.cleanup = undefined;
    if (clearing === cleanup) clearing = undefined;
    return removed;
  }
  onQuit(plan === 'coding-plan' ? 'bailian-coding-usage' : 'bailian-personal-usage', async () => { await clear(); }, 'async');

  async function clearAbandonedSessions(): Promise<void> {
    const entries = await readdir(tmpdir(), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(sessionPrefix)) continue;
      const pid = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(sessionPrefix.length))?.[1];
      if (!pid) continue;
      try { process.kill(Number(pid), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          // A locked abandoned profile must not prevent other profiles from
          // being removed or block a new, separately isolated session.
          try {
            await rm(join(tmpdir(), entry.name), { recursive: true, force: true });
          } catch { /* leave this directory for a later startup or connect sweep */ }
        }
      }
    }
  }

  // Windows session-end bypasses Electron's before-quit/disposer chain. Sweep
  // this app instance's dead-PID profiles on every startup as a recovery path.
  const startupSweep = clearAbandonedSessions().catch(() => {});

  function command(session: Session, args: string[], timeout: number) {
    // Do not inherit model keys, proxy credentials, CLI profiles, or user-specified endpoint overrides.
    const env: NodeJS.ProcessEnv = {
      BAILIAN_CONFIG_DIR: session.dir,
      PATH: process.platform === 'win32' ? process.env.SystemRoot && join(process.env.SystemRoot, 'System32') : standardUnixBinDirs.join(delimiter),
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
    };
    return new Promise<{ stdout: string }>((resolve, reject) => {
      const child = execFile(session.executable, args, {
        cwd: session.dir, env, timeout, maxBuffer: 32_768, signal: session.abort.signal, windowsHide: true,
        // This process owns only the isolated CLI session. Ensure cancellation
        // stops it even if a graceful signal would leave it running.
        killSignal: 'SIGKILL',
      }, (error, stdout) => {
        if (error) reject(error);
        else resolve({ stdout });
      });
      session.child = new Promise<void>(done => child.once('close', () => done()));
    });
  }

  async function read(owner: string, force: boolean): Promise<Result> {
    const session = active;
    if (!session || owner !== currentOwner() || owner !== session.owner) {
      if (session && session.owner !== currentOwner()) await clear(session);
      return unavailable('no-credentials');
    }
    if (!session.connected) {
      if (session.cleanupFailed && session.last?.result.status === 'ready') {
        return { ...session.last.result, stale: true };
      }
      return unavailable('updating');
    }
    if (session.pending) return session.pending;
    const now = Date.now();
    if (session.last && now < session.last.until && (!force || now < session.last.readAt + MIN_RETRY)) {
      return session.last.result;
    }
    session.pending = (async (): Promise<Result> => {
      let authFailed = false;
      const bindingRevision = () => active === session && owner === currentOwner() ? session.dir : undefined;
      const readOfficialCli = async () => {
        try {
          const { stdout } = await command(session, ['usage', plan, '--output', 'json', '--timeout', '10'], 12_000);
          return JSON.parse(stdout) as unknown;
        } catch (error) {
          authFailed = (error as { code?: number }).code === 3;
          throw error;
        }
      };
      if (plan === 'coding-plan') {
        const revision = bindingRevision();
        const raw = await readOfficialCli().catch(() => undefined);
        if (!revision || bindingRevision() !== revision) return unavailable('no-credentials');
        if (authFailed) {
          return await clear(session) ? unavailable('auth') : {
            ...unavailable('unknown'), bailianCodingBinding: { state: 'disconnect-required' },
          };
        }
        const fetchedAt = Date.now();
        const snapshot = parseBailianCodingUsage(raw, fetchedAt);
        const result: Result = snapshot ? { status: 'ready', stale: false, snapshot } : unavailable('invalid-response');
        session.last = { result, readAt: fetchedAt, until: snapshot
          ? Math.min(fetchedAt + TTL, ...snapshot.windows.map(window => window.resetsAt ?? Infinity))
          : fetchedAt + MIN_RETRY };
        return result;
      }
      const response = await readBoundBailianPersonalQuota({
        bindingRevision,
        readOfficialCli,
        now: Date.now,
      });
      if (response.status === 'unbound') return unavailable('no-credentials');
      if (authFailed) {
        await clear(session);
        return unavailable('auth');
      }
      const fetchedAt = Date.now();
      const result: Result = response.status === 'ready'
        ? { status: 'ready', stale: false, snapshot: { kind: 'bailian-personal-quota', ...response.quota, fetchedAt } }
        : unavailable('invalid-response');
      session.last = {
        result, readAt: fetchedAt,
        until: result.status === 'ready'
          ? Math.min(fetchedAt + TTL, response.status === 'ready' ? response.quota.resetsAt ?? Infinity : Infinity)
          : fetchedAt + MIN_RETRY,
      };
      return result;
    })().finally(() => { session.pending = undefined; });
    return session.pending;
  }

  function connect(owner: string): Promise<Result> {
    if (owner !== currentOwner()) return Promise.resolve(unavailable('no-credentials'));
    if (starting) return Promise.resolve(unavailable('updating'));
    if (active?.owner === owner && active.connected) return read(owner, true);
    starting = (async (): Promise<Result> => {
      if (!(await clear())) return unavailable('unknown');
      await startupSweep;
      const executable = await installedCli();
      if (!executable) return unavailable('official-cli-missing');
      await clearAbandonedSessions();
      const dir = await mkdtemp(join(tmpdir(), `${sessionPrefix}${process.pid}-`));
      const session: Session = { owner, dir, executable, abort: new AbortController(), connected: false };
      active = session;
      try {
        if (owner !== currentOwner()) return unavailable('no-credentials');
        // The provider's official CLI owns the OAuth session and browser callback.
        await command(session, ['auth', 'login', '--oauth', '--console-region', 'cn-beijing'], 5 * 60_000);
        if (active !== session || owner !== currentOwner()) return unavailable('no-credentials');
        session.connected = true;
        return await read(owner, true);
      } catch {
        return unavailable('auth');
      } finally {
        if (!session.connected) await clear(session);
      }
    })().catch(() => unavailable('unknown')).finally(() => { starting = undefined; });
    return starting;
  }

  return { read, connect, clear, async disconnect(owner: string): Promise<Result> {
    if (owner === currentOwner() && active?.owner === owner && !(await clear())) return unavailable('unknown');
    return unavailable('no-credentials');
  } };
}

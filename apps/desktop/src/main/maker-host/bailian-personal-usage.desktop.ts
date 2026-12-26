import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { app } from 'electron';

import { onQuit } from '../lifecycle.js';
import { createBailianUsageCore, type BailianPlan } from './bailian-personal-usageCore.js';

const standardUnixBinDirs = [
  join('/', 'opt', 'homebrew', 'bin'), join('/', 'usr', 'local', 'bin'), join('/', 'usr', 'bin'), join('/', 'bin'),
];
const linuxBrowserEnvKeys = [
  'HOME', 'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR',
  'DBUS_SESSION_BUS_ADDRESS', 'XDG_CURRENT_DESKTOP', 'XDG_DATA_DIRS',
];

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
    } catch { }
  }
  return undefined;
}

function runCli(input: { executable: string; dir: string; signal: AbortSignal }, args: string[], timeout: number) {
  const env: NodeJS.ProcessEnv = {
    BAILIAN_CONFIG_DIR: input.dir,
    PATH: process.platform === 'win32' ? process.env.SystemRoot && join(process.env.SystemRoot, 'System32') : standardUnixBinDirs.join(delimiter),
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  };
  if (process.platform === 'linux' && args[0] === 'auth' && args[1] === 'login') {
    for (const key of linuxBrowserEnvKeys) {
      const value = process.env[key];
      if (value) env[key] = value;
    }
  }
  let closed!: Promise<void>;
  const output = new Promise<{ stdout: string }>((resolve, reject) => {
    const child = execFile(input.executable, args, {
      cwd: input.dir, env, timeout, maxBuffer: 32_768, signal: input.signal, windowsHide: true,
      killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout });
    });
    closed = new Promise<void>(done => child.once('close', () => done()));
  });
  return { output, closed };
}

export function createBailianPersonalUsageAdapter(
  currentOwner: () => string,
  plan: BailianPlan = 'token-plan',
  connectionStamp?: (providerId: string) => string | undefined,
  quit: typeof onQuit | null = onQuit,
) {
  const instanceTag = createHash('sha256').update(app.getPath('userData')).digest('hex').slice(0, 16);
  const sessionPrefix = plan === 'coding-plan' ? `cindy-bailian-coding-${instanceTag}-` : `cindy-bailian-${instanceTag}-`;
  async function clearAbandonedSessions(): Promise<void> {
    const entries = await readdir(tmpdir(), { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith(sessionPrefix)) continue;
      const pid = /^(\d+)-[a-zA-Z0-9]{6}$/.exec(entry.name.slice(sessionPrefix.length))?.[1];
      if (!pid) continue;
      try { process.kill(Number(pid), 0); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
          try {
            await rm(join(tmpdir(), entry.name), { recursive: true, force: true });
          } catch { }
        }
      }
    }
  }

  const startupSweep = clearAbandonedSessions().catch(() => {});

  const adapter = createBailianUsageCore(currentOwner, plan, connectionStamp, {
    async prepare() {
      await startupSweep;
      const executable = await installedCli();
      if (executable) await clearAbandonedSessions();
      return executable;
    },
    createProfile: () => mkdtemp(join(tmpdir(), `${sessionPrefix}${process.pid}-`)),
    removeProfile: dir => rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 }),
    runCli,
  });
  quit?.(plan === 'coding-plan' ? 'bailian-coding-usage' : 'bailian-personal-usage', async () => { await adapter.clear(); }, 'async');
  return adapter;
}

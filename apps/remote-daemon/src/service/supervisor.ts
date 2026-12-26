import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { isPathInsideDirectory, versionDirectoryFor } from '../paths.js';
import { createWindowsDiagnosticLog, createWindowsStartupLog } from '../platform/windowsDiagnostics.js';
import { VersionedDaemonStore } from '../upgrade/versionedStore.js';
import { prepareWindowsNodeRuntime } from './windowsNodeRuntime.js';

const MAX_START_ATTEMPTS = 2;
export const APPLY_UPGRADE_EXIT_CODE = 75;

export async function superviseDaemon(options: {
  rootDir: string;
  synthetic: boolean;
  port?: string;
  appBundleExecutable?: string;
}): Promise<number> {
  const store = new VersionedDaemonStore(options.rootDir);
  const appBundleExecutable = options.appBundleExecutable;
  if (appBundleExecutable && !isPathInsideDirectory(appBundleExecutable, store.paths.currentLink)) {
    throw new Error('REMOTE_DAEMON_SERVICE_ENTRY_OUTSIDE_CURRENT');
  }

  const reportNodeRuntime = createWindowsDiagnosticLog(store.paths.logsDir, 'nodeRuntime');
  const reportStartup = createWindowsStartupLog(store.paths.logsDir);
  let stopping = false;
  let child: ChildProcess | undefined;
  const stop = () => {
    stopping = true;
    child?.kill();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  try {
    while (!stopping) {
      const before = await store.readUpgradeRecord();
      const rollback = await store.evaluateStartupRollback({ maxAttempts: MAX_START_ATTEMPTS });
      if (!rollback.rolledBack && before.pendingCommitVersion && before.applyAttempts >= MAX_START_ATTEMPTS) {
        throw new Error('REMOTE_DAEMON_STARTUP_ROLLBACK_UNAVAILABLE');
      }
      if (rollback.rolledBack) {
        if (reportStartup) await reportStartup({ event: 'rolled_back' });
        process.stderr.write('[cindy-remote-daemon] rolled back failed activation to version ' + rollback.restoredVersion + '\n');
      }

      const version = await store.readActiveVersion();
      if (!version) throw new Error('REMOTE_DAEMON_NO_ACTIVE_VERSION');
      if (stopping) break;
      const versionDir = versionDirectoryFor(store.paths, version);
      let node: string;
      if (process.platform === 'win32' && !appBundleExecutable) {
        try {
          node = (await prepareWindowsNodeRuntime(store, version, { onFailure: reportNodeRuntime })) ?? process.execPath;
        } catch (error) {
          if (stopping) break;
          if (reportStartup) await reportStartup({ event: 'startup_failed', code: 'NODE_RUNTIME_FAILED' });
          const after = await store.readUpgradeRecord();
          if (after.pendingCommitVersion === version) continue;
          throw error;
        }
        if (stopping) break;
      } else {
        const runtime = path.join(versionDir, 'native', process.platform === 'win32' ? 'node.exe' : 'node');
        node = existsSync(runtime) ? runtime : process.execPath;
      }
      const executable = appBundleExecutable
        ? path.join(versionDir, path.relative(store.paths.currentLink, appBundleExecutable))
        : node;
      const args = appBundleExecutable ? [] : [path.join(versionDir, 'daemon.mjs')];
      args.push('start', '--managed', '--root', store.paths.root, '--version', version);
      if (options.synthetic) args.push('--synthetic');
      if (options.port !== undefined) args.push('--port', options.port);
      let spawnFailed = false;
      const code = await new Promise<number>((resolve) => {
        child = spawn(executable, args, {
          stdio: process.platform === 'win32' ? ['ignore', 'pipe', 'pipe'] : 'inherit',
          windowsHide: true,
          env: { ...process.env, CINDY_REMOTE_DAEMON_NODE: node },
        });
        if (process.platform === 'win32') {
          child.stdout?.pipe(process.stdout);
          child.stderr?.pipe(process.stderr);
        }
        child.once('error', (error) => {
          spawnFailed = true;
          process.stderr.write('[cindy-remote-daemon] startup failed: ' + error.message + '\n');
          resolve(1);
        });
        child.once('exit', (exitCode) => resolve(exitCode ?? 1));
      });
      child = undefined;
      if (spawnFailed && reportStartup) await reportStartup({ event: 'startup_failed', code: 'SPAWN_FAILED' });
      if (stopping) break;
      const after = await store.readUpgradeRecord();
      if (after.pendingCommitVersion === version) continue;
      if (code === APPLY_UPGRADE_EXIT_CODE && after.pendingCommitVersion) continue;
      return code;
    }
    return 0;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

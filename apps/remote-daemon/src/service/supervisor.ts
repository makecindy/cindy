import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { isPathInsideDirectory, versionDirectoryFor } from '../paths.js';
import { recordRemoteDaemonError } from '../diagnosticLog.js';
import { VersionedDaemonStore } from '../upgrade/versionedStore.js';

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
        recordRemoteDaemonError(store.paths.logsDir, {
          code: 'DAEMON_ACTIVATION_ROLLBACK',
          severity: 'error',
          component: 'supervisor',
          context: { restoredVersion: rollback.restoredVersion ?? 'unknown' },
        });
        process.stderr.write('[cindy-remote-daemon] rolled back failed activation to version ' + rollback.restoredVersion + '\n');
      }

      const version = await store.readActiveVersion();
      if (!version) throw new Error('REMOTE_DAEMON_NO_ACTIVE_VERSION');
      if (stopping) break;
      const versionDir = versionDirectoryFor(store.paths, version);
      const executable = appBundleExecutable
        ? path.join(versionDir, path.relative(store.paths.currentLink, appBundleExecutable))
        : process.execPath;
      const args = appBundleExecutable ? [] : [path.join(versionDir, 'daemon.mjs')];
      args.push('start', '--managed', '--root', store.paths.root, '--version', version);
      if (options.synthetic) args.push('--synthetic');
      if (options.port !== undefined) args.push('--port', options.port);
      const code = await new Promise<number>((resolve) => {
        child = spawn(executable, args, {
          stdio: 'inherit',
          windowsHide: true,
          env: { ...process.env, CINDY_REMOTE_DAEMON_NODE: process.execPath },
        });
        child.once('error', (error) => {
          recordRemoteDaemonError(store.paths.logsDir, {
            code: 'DAEMON_SPAWN_FAILED',
            severity: 'error',
            component: 'supervisor',
            error,
          });
          process.stderr.write('[cindy-remote-daemon] startup failed: ' + error.message + '\n');
          resolve(1);
        });
        child.once('exit', (exitCode) => resolve(exitCode ?? 1));
      });
      child = undefined;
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

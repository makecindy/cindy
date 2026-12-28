import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRemoteDaemonRoot, buildRemoteDaemonPaths } from './paths.js';
import { REMOTE_DAEMON_VERSION, type DaemonEndpointRecord } from './protocol.js';
import { RemoteDaemonServer } from './edge/daemonServer.js';
import { createRecoveryStore, forgetGrant, markDeviceRemoved, readGrantedSettings, readGrant, stopRequestPath } from './credentials/recovery.js';
import { createDesktopMenu } from './platform/desktopMenu.js';
import { RemoteDaemonEdgeManager } from './edge/edgeManager.js';
import { createDefaultPlatformAdapter } from './platform/defaultAdapter.js';
import { createWindowsDiagnosticLog, createWindowsStartupLog } from './platform/windowsDiagnostics.js';
import { buildPlatformServiceSpec } from './service/platformService.js';
import {
  installPlatformService,
  uninstallPlatformService,
} from './service/serviceManager.js';
import { APPLY_UPGRADE_EXIT_CODE, superviseDaemon } from './service/supervisor.js';
import { prepareWindowsMediaRuntime } from './service/windowsMediaRuntime.js';
import { syncWindowsDaemonSupervisor } from './service/windowsNodeRuntime.js';
import { computeDirectorySha256, VersionedDaemonStore } from './upgrade/versionedStore.js';

function parseArgValue(args: string[], flag: string): string | undefined {
  const exact = args.find((a) => a.startsWith(`${flag}=`));
  if (exact) return exact.slice(flag.length + 1);
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

async function readEndpointAndToken(rootDir: string): Promise<{
  endpoint: DaemonEndpointRecord;
  token: string;
}> {
  const paths = buildRemoteDaemonPaths(rootDir);
  const endpoint = JSON.parse(
    await fs.readFile(paths.endpointFile, 'utf8'),
  ) as DaemonEndpointRecord;
  const token = (await fs.readFile(paths.tokenFile, 'utf8')).trim();
  return { endpoint, token };
}

export async function runCli(argv: string[]): Promise<number> {
  const [command = 'help', ...rest] = argv;
  const entry = fileURLToPath(import.meta.url);
  const wasm = path.join(path.dirname(entry), path.basename(entry) === 'CindyRemoteDaemon' ? '../Resources' : '.', 'core.wasm');
  if (fsSync.existsSync(wasm)) process.env.AGENT_NET_WASM = wasm;
  const rootDir = resolveRemoteDaemonRoot({
    overrideRoot:
      parseArgValue(rest, '--root') ?? process.env.CINDY_REMOTE_DAEMON_ROOT,
  });

  if (command === '--version' || command === 'version') {
    process.stdout.write(`${JSON.stringify({ name: 'cindy-remote-daemon', version: REMOTE_DAEMON_VERSION })}\n`);
    return 0;
  }

  if (command === 'supervise') {
    return superviseDaemon({
      rootDir,
      synthetic: rest.includes('--synthetic'),
      port: parseArgValue(rest, '--port'),
      appBundleExecutable: parseArgValue(rest, '--app-bundle-exec'),
    });
  }

  if (command === 'start') {
    const store = new VersionedDaemonStore(rootDir);
    const managed = rest.includes('--managed');
    const reportStartup = managed ? createWindowsStartupLog(store.paths.logsDir) : undefined;
    const rollback = managed ? null : await store.evaluateStartupRollback();
    if (rollback?.rolledBack) {
      process.stderr.write(
        `[cindy-remote-daemon] rolled back failed activation to version ${rollback.restoredVersion}\n`,
      );
      return 75;
    }

    const portRaw = parseArgValue(rest, '--port') ?? process.env.CINDY_REMOTE_DAEMON_PORT;
    const port = portRaw ? Number.parseInt(portRaw, 10) : 0;
    const synthetic = rest.includes('--synthetic');
    const version = parseArgValue(rest, '--version') ?? REMOTE_DAEMON_VERSION;

    const mediaBinaryPath = managed && process.platform === 'win32'
      ? await prepareWindowsMediaRuntime(store, version, entry, { synthetic }).catch(async (error) => {
        await reportStartup?.({ event: 'startup_failed', code: 'DAEMON_START_FAILED' });
        throw error;
      })
      : undefined;
    const grant = managed && !synthetic ? readGrant(rootDir) : null;
    const initialSettings = grant ? readGrantedSettings(rootDir, grant) : null;
    const credentialStore = grant ? createRecoveryStore(rootDir, grant) : undefined;
    const daemon = new RemoteDaemonServer({
      initialSettings: initialSettings ?? undefined,
      rootDir,
      version,
      port: Number.isFinite(port) ? port : 0,
      mediaBinaryPath,
      adapter: createDefaultPlatformAdapter({
        synthetic,
        logsDir: store.paths.logsDir,
        mediaBinaryPath,
        ...(grant ? { windowsDesktopInstallDir: grant.installDir } : {}),
      }),
      onRequestRestart: (targetVersion) => {
        process.stderr.write(
          `[cindy-remote-daemon] switching to version ${targetVersion} after idle verification\n`,
        );
        setTimeout(() => {
          void daemon.close().finally(() => process.exit(managed ? APPLY_UPGRADE_EXIT_CODE : 0));
        }, 25).unref();
      },
    });
    const uninstallManagedService = async (brandSlug: string) => {
      await uninstallPlatformService({ daemonRoot: rootDir, brandSlug, fromManagedDaemon: true });
      if (process.platform === 'win32') await daemon.close().finally(() => process.exit(0));
    };
    const edgeManager = new RemoteDaemonEdgeManager({ daemon, credentialStore,
      onDeviceRemoved: () => {
        if (!grant || readGrant(rootDir)?.id !== grant.id) return;
        markDeviceRemoved(rootDir, grant);
        void uninstallManagedService(grant.serviceName).catch(() => {});
      },
    });
    daemon.attachEdgeManager(edgeManager);

    const endpoint = await daemon.start({ requireMedia: !synthetic }).catch(async (error) => {
      await reportStartup?.({ event: 'startup_failed', code: 'DAEMON_START_FAILED' });
      await daemon.close().catch(() => {});
      throw error;
    });
    if (managed && process.platform === 'win32') {
      const reportSupervisorSync = createWindowsDiagnosticLog(store.paths.logsDir, 'supervisorSync');
      await syncWindowsDaemonSupervisor(store, version, entry, {
        onFailure: reportSupervisorSync,
      }).catch(() => undefined);
    }
    if (grant) {
      let last = JSON.stringify(initialSettings);
      let missingSince = 0;
      let restoring = false;
      const restore = async () => {
        if (restoring || daemon.getStatus().upstream.attached || edgeManager.edge) return;
        restoring = true;
        try {
          await edgeManager.startFromEnvOrStore();
        } finally {
          restoring = false;
        }
      };
      const retry = setInterval(() => void restore().catch(() => {}), 30000);
      retry.unref();
      const menu = createDesktopMenu(() => {
        if (readGrant(rootDir)?.id !== grant.id) return;
        daemon.updateSettings({ remoteControlEnabled: false, remoteDesktopEnabled: false });
        try {
          fsSync.writeFileSync(stopRequestPath(rootDir), grant.id, { mode: 0o600 });
        } catch {
          markDeviceRemoved(rootDir, grant);
        }
      });
      const monitor = setInterval(() => {
        const settings = readGrantedSettings(rootDir, grant);
        if (fsSync.existsSync(grant.installDir)) missingSince = 0;
        else if (!missingSince) missingSince = Date.now();
        if (!settings || (missingSince && Date.now() - missingSince > 120000)) {
          menu(null);
          clearInterval(monitor);
          clearInterval(retry);
          daemon.updateSettings({ remoteControlEnabled: false, remoteDesktopEnabled: false });
          void edgeManager.revoke('disabled').finally(async () => {
            if (readGrant(rootDir)?.id !== grant.id) return;
            forgetGrant(rootDir, grant);
            await uninstallManagedService(grant.serviceName);
          });
          return;
        }
        const fingerprint = JSON.stringify(settings);
        if (fingerprint !== last) {
          last = fingerprint;
          daemon.updateSettings(settings);
        }
        const status = daemon.getStatus();
        const session = daemon.remoteDesktop.getActiveSummary();
        menu(status.upstream.attached ? null : session?.controlling ? 3 : session ? 2 : status.deviceLinkConnected ? 1 : 0);
      }, 1000);
      monitor.unref();
      if (initialSettings) await restore();
    } else await edgeManager.startFromEnvOrStore().catch((error) => {
      process.stderr.write(
        `[cindy-remote-daemon] initial edge startup skipped: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
    if (reportStartup) {
      const loggedVersion = version.length <= 64 && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)
        ? version
        : REMOTE_DAEMON_VERSION;
      await reportStartup({ event: 'started', version: loggedVersion, pid: process.pid });
    }
    process.stdout.write(`${JSON.stringify({ event: 'started', endpoint })}\n`);

    const shutdown = async () => {
      await daemon.close();
      process.exit(0);
    };
    process.once('SIGINT', () => void shutdown());
    process.once('SIGTERM', () => void shutdown());
    await new Promise(() => {});
    return 0;
  }

  if (command === 'status') {
    const { endpoint, token } = await readEndpointAndToken(rootDir);
    const res = await fetch(`${endpoint.url}/api/status`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-cindy-daemon-instance': endpoint.instanceId,
      },
    });
    const text = await res.text();
    process.stdout.write(`${text}\n`);
    return res.ok ? 0 : 1;
  }

  if (command === 'stage-upgrade') {
    const version = parseArgValue(rest, '--version');
    const sourceDir = parseArgValue(rest, '--source');
    if (!version || !sourceDir) {
      process.stderr.write('Usage: cindy-remote-daemon stage-upgrade --version <ver> --source <dir> [--sha256 <hex>]\n');
      return 2;
    }
    const sha256 =
      parseArgValue(rest, '--sha256') ?? (await computeDirectorySha256(path.resolve(sourceDir)));
    const { endpoint, token } = await readEndpointAndToken(rootDir);
    const res = await fetch(`${endpoint.url}/api/upgrade/stage`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'x-cindy-daemon-instance': endpoint.instanceId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ version, sourceDir: path.resolve(sourceDir), sha256 }),
    });
    const text = await res.text();
    process.stdout.write(`${text}\n`);
    return res.ok ? 0 : 1;
  }

  if (command === 'install-service') {
    const version = parseArgValue(rest, '--version');
    const sourceDir = parseArgValue(rest, '--source');
    const sha256 = parseArgValue(rest, '--sha256');
    const appBundleExecutable = parseArgValue(rest, '--app-bundle-exec');
    const noRegister = rest.includes('--no-register');
    const result = await installPlatformService({
      daemonRoot: rootDir,
      homeDir: os.homedir(),
      nodeExecutable: process.execPath,
      appBundleExecutable,
      registerWithOs: !noRegister,
      ...(version && sourceDir
        ? { release: { version, sourceDir: path.resolve(sourceDir), sha256 } }
        : {}),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (command === 'uninstall-service') {
    const spec = await uninstallPlatformService({
      daemonRoot: rootDir,
      homeDir: os.homedir(),
      nodeExecutable: process.execPath,
    });
    process.stdout.write(`${JSON.stringify({ uninstalled: true, serviceName: spec.serviceName, unitPath: spec.unitPath })}\n`);
    return 0;
  }

  if (command === 'check-rollback') {
    const maxRaw = parseArgValue(rest, '--max-attempts');
    const maxAttempts = maxRaw ? Number.parseInt(maxRaw, 10) : 2;
    const store = new VersionedDaemonStore(rootDir);
    const result = await store.evaluateStartupRollback({
      maxAttempts: Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : 2,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }

  if (command === 'print-service') {
    const platform = (parseArgValue(rest, '--platform') ?? process.platform) as NodeJS.Platform;
    const spec = buildPlatformServiceSpec({
      platform,
      homeDir: os.homedir(),
      daemonRoot: rootDir,
      nodeExecutable: process.execPath,
    });
    process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
    return 0;
  }

  process.stdout.write(
    'Usage: cindy-remote-daemon <start|supervise|status|stage-upgrade|install-service|uninstall-service|print-service|version> [--root <dir>]\n',
  );
  return 0;
}

function isDirectEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    const a = fsSync.realpathSync(fileURLToPath(import.meta.url));
    const b = fsSync.realpathSync(process.argv[1]);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return import.meta.url === `file://${process.argv[1]}`;
  }
}

if (isDirectEntry()) {
  void runCli(process.argv.slice(2))
    .then((code) => {
      if (code !== 0) process.exit(code);
    })
    .catch((err) => {
      process.stderr.write(
        `[cindy-remote-daemon] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(1);
    });
}

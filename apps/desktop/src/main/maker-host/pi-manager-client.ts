import { Duplex } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

import { shellQuote, redactCredentialText } from './pi-remote-transport.js';

import {
  RpcClient,
  PI_MANAGER_BUNDLE_VERSION,
  METHODS,
  type PiEnsureParams,
  type PiEnsureResult,
  type PiListResult,
  PROTOCOL_VERSION,
} from '@cindy/maker-pi-manager';
import {
  installPiManagerBundle,
  probePiManager,
  ensurePiManagerDaemon,
  tailDaemonLog,
  BUNDLED_NODE_INSTALL_SH,
  BUNDLED_NODE_VERSION,
  type RemoteHost,
  type ExecStreamHandle,
  type PiManagerInstallEventCallback,
} from '@cindy/maker-remote-ssh';
import { getInstallerProxySetup } from '../remote-ssh/agent-proxy.js';
import { setPendingPiUpgrade, clearPendingUpgrade } from '../remote-ssh/cc-manager-install.js';

interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

export function resolvePiManagerBundlePath(): string {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, '..', '..', 'packages', 'maker-pi-manager', 'dist', 'pi-manager.mjs'),
    ...(process.resourcesPath
      ? [path.join(process.resourcesPath, 'pi-manager', 'pi-manager.mjs')]
      : []),
    path.join(`${appPath}.unpacked`, 'packages', 'maker-pi-manager', 'dist', 'pi-manager.mjs'),
  ];
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (st.isFile() && st.size > 0) return candidate;
    } catch {
    }
  }
  throw new Error(
    `pi-manager.mjs bundle not found in any of: ${candidates.join(' | ')} — ` +
      'packaging needs to ship packages/maker-pi-manager/dist/pi-manager.mjs as extraResource',
  );
}

const piManagerInstallInFlight = new Map<string, Promise<void>>();

export function ensurePiManagerInstalled(
  host: RemoteHost,
  logger: Logger,
  onEvent?: PiManagerInstallEventCallback,
): Promise<void> {
  const key = host.id;
  const inFlight = piManagerInstallInFlight.get(key);
  if (inFlight) return inFlight;
  const promise = ensurePiManagerInstalledInner(host, logger, onEvent)
    .finally(() => piManagerInstallInFlight.delete(key));
  piManagerInstallInFlight.set(key, promise);
  return promise;
}

export function resetPiManagerInstallInFlight(): void {
  piManagerInstallInFlight.clear();
}

export async function runPiManagerUpgrade(host: RemoteHost, logger: Logger): Promise<void> {
  logger.info('pi-manager force upgrade: killing daemon', { hostId: host.id });
  await killRemotePiManagerDaemon(host);
  piManagerInstallInFlight.delete(host.id);
  await ensurePiManagerInstalled(host, logger);
  clearPendingUpgrade(host.id, 'pi');
}

async function ensurePiManagerInstalledInner(
  host: RemoteHost,
  logger: Logger,
  onEvent?: PiManagerInstallEventCallback,
): Promise<void> {
  let probe = await probePiManager(host);
  logger.info('pi-manager probe debug', {
    hostId: host.id,
    nodeReady: probe.nodeReady,
    installed: probe.piManagerInstalled,
    version: probe.piManagerVersion,
    protocol: probe.piManagerProtocolVersion,
    binaryPath: probe.piManagerBinaryPath,
    sockPath: probe.piManagerSockPath,
  });
  if (!probe.nodeReady) {
    logger.info('pi-manager: bundled node missing on remote — auto-installing', {
      hostId: host.id,
      nodeVersion: BUNDLED_NODE_VERSION,
    });
    onEvent?.({ kind: 'install-log', line: `installing Node.js ${BUNDLED_NODE_VERSION} (bundled runtime for pi-manager)` });
    const nodeResult = await host.exec(
      'bash -s',
      {
        input: (await getInstallerProxySetup(host)?.() ?? '') + BUNDLED_NODE_INSTALL_SH,
        timeoutMs: 300_000,
        label: 'pi-manager-node-install',
      },
    );
    if (nodeResult.exitCode !== 0) {
      throw new Error(
        `remote Node.js install failed (exit ${nodeResult.exitCode}): ${nodeResult.stderr.trim().slice(0, 200) || nodeResult.stdout.trim().slice(0, 200)}`,
      );
    }
    probe = await probePiManager(host);
    if (!probe.nodeReady) {
      throw new Error('remote Node.js install completed but bundled node still not runnable');
    }
    onEvent?.({ kind: 'install-log', line: 'Node.js runtime ready on remote' });
  }
  let versionMatch = probe.piManagerInstalled
    && ((probe.piManagerVersion ?? '').replace(/^v/, '') === PI_MANAGER_BUNDLE_VERSION.replace(/^v/, ''));
  const protocolCompatible = probe.piManagerInstalled
    && probe.piManagerProtocolVersion === PROTOCOL_VERSION;
  if (probe.piManagerInstalled && !protocolCompatible) {
    logger.warn('pi-manager protocol mismatch — forcing daemon restart + reinstall', {
      hostId: host.id,
      remoteProtocol: probe.piManagerProtocolVersion,
      localProtocol: PROTOCOL_VERSION,
    });
    await killRemotePiManagerDaemon(host);
    versionMatch = false;
  } else if (probe.piManagerInstalled && !versionMatch) {
    const daemonAlive = await checkPiManagerDaemonAlive(host, probe.installDir);
    if (daemonAlive) {
      logger.info('pi-manager bundle version mismatch + daemon alive — deferring bundle upgrade (alive sessions protected)', {
        hostId: host.id,
        remoteVersion: probe.piManagerVersion,
        localVersion: PI_MANAGER_BUNDLE_VERSION,
      });
      setPendingPiUpgrade(host.id, probe.piManagerVersion ?? 'unknown', PI_MANAGER_BUNDLE_VERSION);
      versionMatch = true;
    } else {
      logger.info('pi-manager bundle version mismatch + no live daemon — silently upgrading disk bundle', {
        hostId: host.id,
        remoteVersion: probe.piManagerVersion,
        localVersion: PI_MANAGER_BUNDLE_VERSION,
      });
      versionMatch = false;
    }
  }
  if (!versionMatch) {
    logger.info('pi-manager bundle missing or stale — installing', {
      hostId: host.id,
      remoteVersion: probe.piManagerVersion,
      localVersion: PI_MANAGER_BUNDLE_VERSION,
    });
    const bundlePath = resolvePiManagerBundlePath();
    const result = await installPiManagerBundle(host, {
      piManagerBundlePath: bundlePath,
      ...(onEvent ? { onEvent } : {}),
    });
    if (!result.ready) {
      throw new Error(`pi-manager install failed: ${result.error ?? 'unknown'}`);
    }
    probe = result.probe;
    clearPendingUpgrade(host.id, 'pi');
  } else {
    logger.debug('pi-manager already installed and up to date', {
      hostId: host.id,
      remoteVersion: probe.piManagerVersion,
    });
  }
  await ensurePiManagerDaemon(host, { protocolVersion: PROTOCOL_VERSION, probe });
}

export async function withPiManagerRpc<R>(
  host: RemoteHost,
  logger: Logger,
  fn: (client: RpcClient) => Promise<R>,
): Promise<R> {
  const probe = await probePiManager(host);
  if (!probe.piManagerInstalled) {
    throw new Error('pi-manager daemon is not available on this host');
  }
  const bridgeScript = [
    `${shellQuote(probe.nodeBinaryPath)} ${shellQuote(probe.piManagerBinaryPath)} bridge --socket ${shellQuote(probe.piManagerSockPath)}`,
  ].join(' ');
  const cmd = `bash -c ${shellQuote(bridgeScript)}`;
  const handle = await host.execStream(cmd, { timeoutMs: 15_000 });
  const duplex = bridgeStreamToDuplex(handle);
  const client = new RpcClient(duplex, { clientId: 'desktop', logger });
  try {
    await client.hello();
    return await fn(client);
  } catch (err) {
    const base = err instanceof Error ? err : new Error(String(err));
    let tailLine: string | undefined;
    try {
      tailLine = await tailDaemonLog(host, probe);
    } catch {
    }
    if (tailLine) {
      base.message = `${base.message}\ndaemon log tail: ${tailLine}`;
    }
    throw base;
  } finally {
    try {
      client.dispose();
    } catch (err) {
      logger.warn('pi-manager rpc dispose failed', {
        hostId: host.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    try {
      handle.kill();
    } catch (err) {
      logger.warn('pi-manager rpc channel kill failed', {
        hostId: host.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

export async function piManagerEnsure(
  host: RemoteHost,
  logger: Logger,
  params: PiEnsureParams,
): Promise<PiEnsureResult> {
  return withPiManagerRpc(host, logger, (client) =>
    client.request<PiEnsureResult>(METHODS.PI_ENSURE, params, { timeoutMs: 30_000 }),
  );
}

export async function checkPiManagerDaemonAlive(host: RemoteHost, installDir: string): Promise<boolean> {
  const pidFile = `${installDir}/pi-manager/pi-manager.pid`;
  const sockPath = `${installDir}/pi-manager/pi-manager.sock`;
  try {
    const r = await host.exec(
      `bash -c 'PID="$(cat "${pidFile}" 2>/dev/null || true)"; ` +
        `CMD="$(ps -p "$PID" -o command= 2>/dev/null || true)"; ` +
        `if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && ` +
        `printf "%s" "$CMD" | grep -F "pi-manager.mjs" >/dev/null && ` +
        `printf "%s" "$CMD" | grep -F -- "--socket ${sockPath}" >/dev/null; ` +
        `then echo ALIVE; else echo DEAD; fi'`,
      { timeoutMs: 5_000, label: 'pi-manager-daemon-alive-check' },
    );
    return r.stdout.trim().split(/\r?\n/).pop() === 'ALIVE';
  } catch {
    return false;
  }
}

export async function piManagerKill(
  host: RemoteHost,
  logger: Logger,
  sessionId: string,
): Promise<void> {
  await withPiManagerRpc(host, logger, (client) =>
    client.request<void>(METHODS.PI_KILL, { sessionId }, { timeoutMs: 30_000 }),
  );
}

export async function piManagerList(
  host: RemoteHost,
  logger: Logger,
): Promise<PiListResult> {
  return withPiManagerRpc(host, logger, (client) =>
    client.request<PiListResult>(METHODS.PI_LIST, {}, { timeoutMs: 15_000 }),
  );
}

export async function killRemotePiManagerDaemon(host: RemoteHost): Promise<void> {
  const probe = await probePiManager(host);
  const pidFile = `${probe.installDir}/pi-manager/pi-manager.pid`;
  const killScript = [
    `PID_FILE=${shellQuote(pidFile)}`,
    `MGR_SOCK=${shellQuote(probe.piManagerSockPath)}`,
    `if [ -f "$PID_FILE" ]; then`,
    `  PID=$(cat "$PID_FILE" 2>/dev/null || true)`,
    `  case "$PID" in`,
    `    *[!0-9]*|'') ;;`,
    `    *) if kill -0 "$PID" 2>/dev/null && (ps -p "$PID" -o command= 2>/dev/null | grep -q pi-manager.mjs || grep -aq pi-manager.mjs /proc/$PID/cmdline 2>/dev/null); then`,
    `         # 轮 40-w4-t5 CRITICAL:身份校验必须绑定 socket path —— stale pidfile
    #  + PID 复用时 basename grep 会误杀另一 install root 的 daemon。cmdline
    #  必须同时含 pi-manager.mjs 与 --socket 且后随本 host 的 sock path。
    #  轮 40-w4-t6 LOW:用 grep -F 固定字符串匹配(路径含 . [ ] + 等正则字符时
    #  grep -E 会语法错/误判)。`,
    `         if ! (ps -p "$PID" -o command= 2>/dev/null | grep -Fq -- "pi-manager.mjs" && ps -p "$PID" -o command= 2>/dev/null | grep -Fq -- "--socket $MGR_SOCK") && ! (grep -aFq -- "pi-manager.mjs" /proc/$PID/cmdline 2>/dev/null && grep -aFq -- "--socket $MGR_SOCK" /proc/$PID/cmdline 2>/dev/null); then`,
    `           echo NO_DAEMON; exit 0`,
    `         fi`,
    `         kill "$PID" >/dev/null 2>&1 || true`,
    `         # 等 daemon 退出(最多 10s) — 防 kill 后立刻 spawn 与旧 daemon shutdown 竞态。`,
    `         for i in $(seq 1 50); do`,
    `           kill -0 "$PID" 2>/dev/null || { echo KILLED; exit 0; }`,
    `           sleep 0.2`,
    `         done`,
    `         # SIGTERM 无效(SIGKILL 兜底, 轮 7 MEDIUM-1):shutdown handler 卡死/`,
    `         # 忽略信号时 SIGTERM 不生效, 旧 daemon 残留会继续占 socket 使新 daemon`,
    `         # 无法 spawn(ensurePiManagerDaemon 探活认为 ALIVE)。kill -9 是协议`,
    `         # 不兼容场景的最终兜底 —— 清理由下次启动的 cleanupStaleState 兜底。`,
    `         kill -9 "$PID" >/dev/null 2>&1 || true`,
    `         for i in $(seq 1 15); do`,
    `           kill -0 "$PID" 2>/dev/null || { echo KILLED; exit 0; }`,
    `           sleep 0.2`,
    `         done`,
    `         echo STILL_ALIVE; exit 1`,
    `       fi ;;`,
    `  esac`,
    `fi`,
    `echo NO_DAEMON`,
  ].join('\n');
  const result = await host.exec(`bash -c ${shellQuote(killScript)}`, {
    timeoutMs: 20_000,
    label: 'pi-manager-daemon-force-kill',
  });
  const out = result.stdout.trim();
  if (result.exitCode !== 0 && !out.includes('NO_DAEMON')) {
    throw new Error(
      `pi-manager daemon force-kill failed (still alive): ${redactCredentialText(out.slice(0, 200) || result.stderr.trim().slice(0, 200))}`,
    );
  }
}

function bridgeStreamToDuplex(handle: ExecStreamHandle): Duplex {
  const duplex = new Duplex({
    read(): void {
    },
    write(chunk: Buffer, _enc, cb): void {
      try {
        handle.write(chunk);
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    final(cb): void {
      try {
        handle.end();
        cb();
      } catch (err) {
        cb(err as Error);
      }
    },
    destroy(err, cb): void {
      try {
        handle.kill();
      } catch {
      }
      cb(err);
    },
  });

  let stderrTail = '';
  handle.onStderr((chunk: string) => {
    stderrTail = (stderrTail + chunk).slice(-2000);
  });
  handle.onStdoutBytes((buf) => {
    if (!duplex.destroyed) duplex.push(buf);
  });
  handle.onClose((info) => {
    if (info && info.code !== 0 && stderrTail.trim().length > 0) {
      duplex.destroy(new Error(`pi-manager bridge exited (code=${info.code}): ${redactCredentialText(stderrTail.trim()).slice(0, 500)}`));
    } else {
      duplex.destroy();
    }
  });
  handle.onError((err) => {
    duplex.destroy(err);
  });

  return duplex;
}

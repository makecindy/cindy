import { Duplex } from 'node:stream';
import { RpcClient } from '@cindy/maker-pi-manager/client';
import { METHODS, type PiEnsureParams, type PiEnsureResult, type PiListResult } from '@cindy/maker-pi-manager/protocol';
import { tailDaemonLog, probePiManager, type RemoteHost, type ExecStreamHandle } from '@cindy/maker-remote-ssh';
import { shellQuote } from './remote-agent-file-ops.js';
import { redactCredentialText } from './piCredentialRedaction.js';

interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
}

export async function withPiManagerRpc<R>(
  host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>,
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
  host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>,
  logger: Logger,
  params: PiEnsureParams,
): Promise<PiEnsureResult> {
  return withPiManagerRpc(host, logger, (client) =>
    client.request<PiEnsureResult>(METHODS.PI_ENSURE, params, { timeoutMs: 30_000 }),
  );
}

export async function checkPiManagerDaemonAlive(host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>, installDir: string): Promise<boolean> {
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
  host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>,
  logger: Logger,
  sessionId: string,
): Promise<void> {
  await withPiManagerRpc(host, logger, (client) =>
    client.request<void>(METHODS.PI_KILL, { sessionId }, { timeoutMs: 30_000 }),
  );
}

export async function piManagerList(
  host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>,
  logger: Logger,
): Promise<PiListResult> {
  return withPiManagerRpc(host, logger, (client) =>
    client.request<PiListResult>(METHODS.PI_LIST, {}, { timeoutMs: 15_000 }),
  );
}

export async function killRemotePiManagerDaemon(host: Pick<RemoteHost, 'id' | 'exec' | 'execStream'>): Promise<void> {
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

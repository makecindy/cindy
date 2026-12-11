import { Duplex } from 'node:stream';

import {
  RpcClient,
  createRemoteQuery,
  METHODS,
  SERVER_METHODS,
} from '@cindy/maker-cc-manager';
import type {
  RemoteQuery,
  QueryStartParams,
  SessionListResult,
  ApprovalRequestParams,
  ApprovalRequestResult,
  OAuthRefreshParams,
  OAuthRefreshResult,
  SubagentModelAccessParams,
  SubagentModelAccessResult,
} from '@cindy/maker-cc-manager';
import {
  REMOTE_CC_MGR_BUNDLE_PATH,
  REMOTE_CC_MGR_DIR,
  REMOTE_CC_MGR_LOG_PATH,
  REMOTE_CC_MGR_PID_PATH,
  REMOTE_CC_MGR_SOCK_PATH,
  REMOTE_XDT_NODE_PATH,
} from '@cindy/maker-remote-ssh';
import type { RemoteHost, ExecStreamHandle } from '@cindy/maker-remote-ssh';

import { createLogger } from '../logger.js';
import { drainPersistQueue } from '../messagePersistBroadcaster.desktop.js';

const log = createLogger('cc-manager-client');

const REMOTE_DIR = REMOTE_CC_MGR_DIR;
const REMOTE_BUNDLE = REMOTE_CC_MGR_BUNDLE_PATH;
const REMOTE_NODE = REMOTE_XDT_NODE_PATH;
const REMOTE_SOCK = REMOTE_CC_MGR_SOCK_PATH;
const REMOTE_LOG = REMOTE_CC_MGR_LOG_PATH;
const REMOTE_PID = REMOTE_CC_MGR_PID_PATH;

const DAEMON_READY_TIMEOUT_MS = 10_000;
const RPC_REQUEST_TIMEOUT_MS = 15_000;
const KILL_RPC_TIMEOUT_MS = 30_000;
const DAEMON_SPAWN_SSH_TIMEOUT_MS = 5_000;
const SOCK_POLL_INTERVAL_MS = 200;

export async function ensureDaemonRunning(host: RemoteHost): Promise<void> {
  const probe = await host.exec(
    `bash -c 'PID="$(cat "${REMOTE_PID}" 2>/dev/null || true)"; CMD="$(ps -p "$PID" -o command= 2>/dev/null || true)"; if [ -S "${REMOTE_SOCK}" ] && [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null && printf "%s" "$CMD" | grep -F "cc-mgr.mjs" >/dev/null; then echo RUNNING; else echo MISSING; fi'`,
    { timeoutMs: 5_000, label: 'cc-mgr-probe' },
  );
  if (probe.stdout.includes('RUNNING')) {
    log.debug('cc-mgr daemon already running', { hostId: host.id });
    return;
  }

  log.info('cc-mgr daemon not running, spawning', { hostId: host.id });

  const spawnScript = `
set -e
mkdir -p "${REMOTE_DIR}" && chmod 700 "${REMOTE_DIR}"
rm -f "${REMOTE_SOCK}"
DAEMON_PID="$("${REMOTE_NODE}" "${REMOTE_BUNDLE}" daemon --socket "${REMOTE_SOCK}" --log-file "${REMOTE_LOG}" --detach)"
if [ -z "$DAEMON_PID" ]; then echo "SPAWN_FAILED: daemon exited without printing PID" >&2; exit 1; fi
echo "$DAEMON_PID" > "${REMOTE_PID}"
`;
  try {
    const spawnResult = await host.exec(`bash -c ${shellQuote(spawnScript)}`, {
      timeoutMs: DAEMON_SPAWN_SSH_TIMEOUT_MS,
      label: 'cc-mgr-spawn',
    });
    if (spawnResult.exitCode !== 0) {
      const detail = spawnResult.stderr.trim().slice(0, 300) || '(no stderr)';
      throw new Error(`cc-mgr daemon spawn failed (exit=${spawnResult.exitCode}): ${detail}`);
    }
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    if (msg.includes('cc-mgr daemon spawn failed')) {
      throw err;
    }
    log.debug('cc-mgr spawn ssh exited (channel closed/timeout, continuing to sock-wait)', {
      hostId: host.id,
      error: msg,
    });
  }

  const start = Date.now();
  while (Date.now() - start < DAEMON_READY_TIMEOUT_MS) {
    const check = await host.exec(
      `bash -c '[ -S "${REMOTE_SOCK}" ] && echo READY || echo WAITING'`,
      { timeoutMs: 3_000, label: 'cc-mgr-sock-check' },
    );
    if (check.stdout.includes('READY')) {
      log.info('cc-mgr daemon ready', {
        hostId: host.id,
        elapsedMs: Date.now() - start,
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, SOCK_POLL_INTERVAL_MS));
  }

  const logTail = await host
    .exec(`tail -30 "${REMOTE_LOG}" 2>/dev/null || echo "(no log)"`, {
      timeoutMs: 3_000,
      label: 'cc-mgr-log-tail',
    })
    .catch(() => ({ stdout: '(log tail failed)', stderr: '', exitCode: 1, signal: null }));
  throw new Error(
    `cc-mgr daemon did not become ready in ${DAEMON_READY_TIMEOUT_MS}ms; log tail:\n${logTail.stdout.trim().slice(0, 800)}`,
  );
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

  handle.onStdoutBytes((buf) => {
    duplex.push(buf);
  });
  handle.onClose(() => {
    duplex.destroy();
  });
  handle.onError((err) => {
    duplex.destroy(err);
  });

  return duplex;
}

export async function openCcManagerSession(opts: {
  host: RemoteHost;
  sessionId: string;
  startParams: QueryStartParams;
  claudeBinaryPath: string;
  onApprovalRequest?: (params: ApprovalRequestParams) => Promise<ApprovalRequestResult>;
  onSubagentModelAccessRequest?: (
    params: SubagentModelAccessParams,
  ) => Promise<SubagentModelAccessResult>;
  forceFreshQuery?: boolean;
  onOAuthRefresh?: (params: OAuthRefreshParams) => Promise<OAuthRefreshResult>;
}): Promise<{
  remoteQuery: RemoteQuery;
  dispose: () => Promise<void>;
  detach: () => Promise<void>;
}> {
  await ensureDaemonRunning(opts.host);

  const startParamsWithBinary: QueryStartParams = {
    ...opts.startParams,
    extraOptions: {
      ...(opts.startParams.extraOptions ?? {}),
      pathToClaudeCodeExecutable: opts.claudeBinaryPath,
    },
  };

  const handle = await opts.host.execStream(
    `"${REMOTE_NODE}" "${REMOTE_BUNDLE}" bridge --socket "${REMOTE_SOCK}"`,
  );
  const duplex = bridgeStreamToDuplex(handle);
  const client = new RpcClient(duplex);

  try {
    const hello = await client.hello({ timeoutMs: RPC_REQUEST_TIMEOUT_MS });
    log.debug('cc-mgr hello ok', {
      hostId: opts.host.id,
      protocolVersion: hello.protocolVersion,
      managerVersion: hello.managerVersion,
    });

    client.setRequestHandler(SERVER_METHODS.APPROVAL_REQUEST, async (params) => {
      const p = params as ApprovalRequestParams;
      if (opts.onApprovalRequest) {
        try {
          return await opts.onApprovalRequest(p);
        } catch (err) {
          log.warn('approval request handler rejected', { kind: p.kind, error: (err as Error)?.message });
          return { kind: p.kind, behavior: 'deny', reason: (err as Error)?.message ?? 'handler error' } satisfies ApprovalRequestResult;
        }
      }
      return { kind: p.kind, behavior: 'deny', reason: 'no approval handler registered' } satisfies ApprovalRequestResult;
    });

    client.setRequestHandler(SERVER_METHODS.SUBAGENT_MODEL_ACCESS, async (params) => {
      const p = params as SubagentModelAccessParams;
      if (!opts.onSubagentModelAccessRequest) return { status: 'unknown' };
      try {
        return await opts.onSubagentModelAccessRequest(p);
      } catch (err) {
        log.warn('subagent model access handler rejected; allowing as unknown', {
          sessionId: p.sessionId,
          error: (err as Error)?.message,
        });
        return { status: 'unknown' } satisfies SubagentModelAccessResult;
      }
    });

    client.setRequestHandler(SERVER_METHODS.OAUTH_REFRESH, async (params) => {
      const p = params as OAuthRefreshParams;
      if (opts.onOAuthRefresh) {
        try {
          return await opts.onOAuthRefresh(p);
        } catch (err) {
          log.warn('oauth refresh handler rejected', { sessionId: p.sessionId, error: (err as Error)?.message });
          return { token: null } satisfies OAuthRefreshResult;
        }
      }
      return { token: null } satisfies OAuthRefreshResult;
    });

    const list = await client.request<SessionListResult>(METHODS.SESSION_LIST, {}, {
      timeoutMs: RPC_REQUEST_TIMEOUT_MS,
    });

    const listedSession = list.sessions.find((s) => s.sessionId === opts.sessionId);
    if (listedSession && !listedSession.alive) {
      await client.request(
        METHODS.SESSION_KILL,
        { sessionId: opts.sessionId },
        { timeoutMs: RPC_REQUEST_TIMEOUT_MS },
      ).catch(() => undefined);
      log.info('cc-mgr: dead session killed (fresh start, 对齐 codex 模式)', {
        hostId: opts.host.id,
        sessionId: opts.sessionId,
        daemonLastSeq: listedSession.lastSeq,
      });
    }
    const killAliveForFresh = listedSession?.alive === true && opts.forceFreshQuery === true;
    if (killAliveForFresh) {
      await client.request(
        METHODS.SESSION_KILL,
        { sessionId: opts.sessionId },
        { timeoutMs: KILL_RPC_TIMEOUT_MS },
      );
      const killWaitDeadline = Date.now() + 30_000;
      let pollDelayMs = 150;
      for (;;) {
        const after = await client.request<SessionListResult>(METHODS.SESSION_LIST, {}, {
          timeoutMs: RPC_REQUEST_TIMEOUT_MS,
        });
        const stillAlive =
          after.sessions.find((s) => s.sessionId === opts.sessionId)?.alive === true;
        if (!stillAlive) break;
        if (Date.now() > killWaitDeadline) {
          throw new Error(
            `cc-mgr: session ${opts.sessionId} still alive 30s after kill (forced fresh) — ` +
              `the daemon's consume loop did not exit; retry shortly, or restart the remote ` +
              `cc-mgr daemon if it persists (a wedged consume loop cannot be recovered from the client side)`,
          );
        }
        await new Promise((r) => setTimeout(r, pollDelayMs));
        pollDelayMs = Math.min(pollDelayMs * 2, 1_000);
      }
      log.info('cc-mgr: alive session killed for forced fresh start (bridge MCP re-inject)', {
        hostId: opts.host.id,
        sessionId: opts.sessionId,
        daemonLastSeq: listedSession.lastSeq,
      });
    }
    const existing = listedSession?.alive && !killAliveForFresh ? listedSession : undefined;

    const remoteQuery = existing
      ? await createRemoteQuery({
          client,
          sessionId: opts.sessionId,
          attach: { sinceSeq: existing.lastSeq },
          onReplayLossy: (result) => {
            log.warn('cc-mgr: replay buffer lossy during reattach (MVP: 断开期间历史不恢复)', {
              hostId: opts.host.id,
              sessionId: opts.sessionId,
              currentSeq: result.currentSeq,
            });
          },
          rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
        })
      : await createRemoteQuery({
          client,
          sessionId: opts.sessionId,
          startParams: startParamsWithBinary,
          rpcTimeoutMs: RPC_REQUEST_TIMEOUT_MS,
        });

    if (existing) {
      log.info('cc-mgr: reattached to existing session', {
        hostId: opts.host.id,
        sessionId: opts.sessionId,
        daemonLastSeq: existing.lastSeq,
      });
    }

    const originalRemoteQueryClose = remoteQuery.close.bind(remoteQuery);
    const originalRemoteQueryDetach = remoteQuery.detach.bind(remoteQuery);

    const closeTransport = async (): Promise<void> => {
      client.dispose();
      await drainPersistQueue();
      try {
        handle.kill();
      } catch {
      }
    };

    return {
      remoteQuery,
      dispose: async (): Promise<void> => {
        try {
          await originalRemoteQueryClose();
        } catch (e) {
          log.warn('remoteQuery.close threw (best-effort)', {
            hostId: opts.host.id,
            sessionId: opts.sessionId,
            error: String((e as Error)?.message ?? e),
          });
        }
        await closeTransport();
      },
      detach: async (): Promise<void> => {
        try {
          await originalRemoteQueryDetach();
        } catch (e) {
          log.warn('remoteQuery.detach threw (best-effort)', {
            hostId: opts.host.id,
            sessionId: opts.sessionId,
            error: String((e as Error)?.message ?? e),
          });
        }
        await closeTransport();
      },
    };
  } catch (err) {
    client.dispose();
    try {
      handle.kill();
    } catch {
    }
    throw err;
  }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

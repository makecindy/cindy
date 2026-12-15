import {
  REMOTE_CC_MGR_BUNDLE_PATH,
  REMOTE_CC_MGR_DIR,
  REMOTE_CC_MGR_LOG_PATH,
  REMOTE_CC_MGR_PID_PATH,
  REMOTE_CC_MGR_SOCK_PATH,
  REMOTE_XDT_NODE_PATH,
} from '@cindy/maker-remote-ssh';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { shellQuote } from './remote-agent-file-ops.js';

const REMOTE_DIR = REMOTE_CC_MGR_DIR;
const REMOTE_BUNDLE = REMOTE_CC_MGR_BUNDLE_PATH;
const REMOTE_NODE = REMOTE_XDT_NODE_PATH;
const REMOTE_SOCK = REMOTE_CC_MGR_SOCK_PATH;
const REMOTE_LOG = REMOTE_CC_MGR_LOG_PATH;
const REMOTE_PID = REMOTE_CC_MGR_PID_PATH;

const DAEMON_READY_TIMEOUT_MS = 10_000;
const DAEMON_SPAWN_SSH_TIMEOUT_MS = 5_000;
const SOCK_POLL_INTERVAL_MS = 200;

export async function ensureCcDaemon(host: Pick<RemoteHost, 'id' | 'exec'>, log: {
  info(message: string, fields: Record<string, unknown>): void;
  debug(message: string, fields: Record<string, unknown>): void;
}): Promise<void> {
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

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
const REMOTE_SPAWN_LOCK_DIR = `${REMOTE_CC_MGR_DIR}/cc-mgr.spawn.lock`;
const REMOTE_SPAWN_REAP_LOCK_DIR = `${REMOTE_CC_MGR_DIR}/cc-mgr.spawn.lock.reap`;

const DAEMON_READY_TIMEOUT_MS = 10_000;
const DAEMON_SPAWN_SSH_TIMEOUT_MS = 15_000;
const SOCK_POLL_INTERVAL_MS = 200;
const REMOTE_LOCK_STALE_SEC = 30;
const REMOTE_LOCK_WAIT_TICKS = 120;
const REMOTE_LOCK_EMPTY_STALE_TICKS = 10;
const REMOTE_REAP_STALE_TICKS = 10;
const REMOTE_SOCK_WAIT_TICKS = 100;
const REMOTE_STARTING_WAIT_TICKS = 30;

export interface EnsureCcDaemonTimingOptions {
  sockWaitTicks?: number;
  startingWaitTicks?: number;
  readyTimeoutMs?: number;
}

const ccDaemonEnsureInFlight = new Map<string, Promise<void>>();

export function ensureCcDaemon(
  host: Pick<RemoteHost, 'id' | 'exec'>,
  log: {
    info(message: string, fields: Record<string, unknown>): void;
    debug(message: string, fields: Record<string, unknown>): void;
  },
  timing?: EnsureCcDaemonTimingOptions,
): Promise<void> {
  const hostId = host.id;
  const inFlight = ccDaemonEnsureInFlight.get(hostId);
  if (inFlight) {
    return inFlight;
  }
  const promise = ensureCcDaemonInner(host, log, timing).finally(() => {
    if (ccDaemonEnsureInFlight.get(hostId) === promise) {
      ccDaemonEnsureInFlight.delete(hostId);
    }
  });
  ccDaemonEnsureInFlight.set(hostId, promise);
  return promise;
}

function buildProbeScript(): string {
  return [
    `PID="$(cat "${REMOTE_PID}" 2>/dev/null | tr -d '[:space:]' || true)"`,
    `case "$PID" in ''|*[!0-9]*) echo MISSING; exit 0 ;; esac`,
    `CMD="$(ps -p "$PID" -o command= 2>/dev/null || true)"`,
    `if [ -S "${REMOTE_SOCK}" ] && kill -0 "$PID" 2>/dev/null && printf "%s" "$CMD" | grep -F "cc-mgr.mjs" >/dev/null; then echo RUNNING; else echo MISSING; fi`,
  ].join('\n');
}

function buildLockedSpawnScript(timing?: EnsureCcDaemonTimingOptions): string {
  const sockWaitTicks = Math.max(1, Math.trunc(timing?.sockWaitTicks ?? REMOTE_SOCK_WAIT_TICKS));
  const startingWaitTicks = Math.max(1, Math.trunc(timing?.startingWaitTicks ?? REMOTE_STARTING_WAIT_TICKS));
  return `
set -e
mkdir -p "${REMOTE_DIR}" && chmod 700 "${REMOTE_DIR}"
LOCK_DIR="${REMOTE_SPAWN_LOCK_DIR}"
LOCK_REAP_DIR="${REMOTE_SPAWN_REAP_LOCK_DIR}"
TMP_PID="${REMOTE_PID}.tmp.$$"
LOCK_ACQUIRED=0
LOCK_PID_WRITTEN=0
REAP_ACQUIRED=0

cleanup_lock() {
  rm -f "$TMP_PID" 2>/dev/null || true
  if [ "$REAP_ACQUIRED" = "1" ]; then
    rm -rf "$LOCK_REAP_DIR" 2>/dev/null || true
    REAP_ACQUIRED=0
  fi
  if [ "$LOCK_ACQUIRED" = "1" ]; then
    HOLDER="$(cat "$LOCK_DIR/pid" 2>/dev/null | tr -d '[:space:]' || true)"
    if [ "$HOLDER" = "$$" ] || { [ "$LOCK_PID_WRITTEN" = "0" ] && [ -z "$HOLDER" ]; }; then
      rm -rf "$LOCK_DIR" 2>/dev/null || true
    fi
    LOCK_ACQUIRED=0
  fi
}
trap cleanup_lock EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

is_daemon_pid_alive() {
  local pid cmd
  pid="$(cat "${REMOTE_PID}" 2>/dev/null | tr -d '[:space:]' || true)"
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  kill -0 "$pid" 2>/dev/null || return 1
  cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
  printf '%s' "$cmd" | grep -F "cc-mgr.mjs" >/dev/null 2>&1
}

is_daemon_running() {
  [ -S "${REMOTE_SOCK}" ] && is_daemon_pid_alive
}

is_lock_stale() {
  local dir="$1"
  [ -d "$dir" ] || return 1
  local lpid lts now
  lpid="$(cat "$dir/pid" 2>/dev/null | tr -d '[:space:]' || true)"
  lts="$(cat "$dir/ts" 2>/dev/null | tr -d '[:space:]' || true)"
  case "$lpid" in
    ''|*[!0-9]*) return 2 ;;
  esac
  if ! kill -0 "$lpid" 2>/dev/null; then
    return 0
  fi
  case "$lts" in
    ''|*[!0-9]*) return 1 ;;
  esac
  now="$(date +%s 2>/dev/null || echo 0)"
  if [ "$now" -gt 0 ] && [ $((now - lts)) -ge ${REMOTE_LOCK_STALE_SEC} ]; then
    return 0
  fi
  return 1
}

LOCK_WAIT_I=0
LOCK_EMPTY_TICKS=0
REAP_STALE_TICKS=0
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  LOCK_WAIT_I=$((LOCK_WAIT_I + 1))
  if [ "$LOCK_WAIT_I" -gt ${REMOTE_LOCK_WAIT_TICKS} ]; then
    echo "SPAWN_FAILED: timed out waiting for daemon spawn lock" >&2
    exit 1
  fi
  STALE_RC=0
  is_lock_stale "$LOCK_DIR" || STALE_RC=$?
  if [ "$STALE_RC" = "0" ]; then
    LOCK_EMPTY_TICKS=0
    if mkdir "$LOCK_REAP_DIR" 2>/dev/null; then
      REAP_ACQUIRED=1
      REAP_STALE_TICKS=0
      RECHECK_RC=0
      is_lock_stale "$LOCK_DIR" || RECHECK_RC=$?
      if [ "$RECHECK_RC" = "0" ]; then
        rm -rf "$LOCK_DIR" 2>/dev/null || true
      fi
      rm -rf "$LOCK_REAP_DIR" 2>/dev/null || true
      REAP_ACQUIRED=0
      continue
    else
      REAP_STALE_TICKS=$((REAP_STALE_TICKS + 1))
      if [ "$REAP_STALE_TICKS" -ge ${REMOTE_REAP_STALE_TICKS} ]; then
        rm -rf "$LOCK_REAP_DIR" 2>/dev/null || true
        REAP_STALE_TICKS=0
      fi
    fi
  elif [ "$STALE_RC" = "2" ]; then
    LOCK_EMPTY_TICKS=$((LOCK_EMPTY_TICKS + 1))
    if [ "$LOCK_EMPTY_TICKS" -ge ${REMOTE_LOCK_EMPTY_STALE_TICKS} ]; then
      if mkdir "$LOCK_REAP_DIR" 2>/dev/null; then
        REAP_ACQUIRED=1
        REAP_STALE_TICKS=0
        sleep 0.1
        RECHECK_RC=0
        is_lock_stale "$LOCK_DIR" || RECHECK_RC=$?
        if [ "$RECHECK_RC" = "2" ] || [ "$RECHECK_RC" = "0" ]; then
          rm -rf "$LOCK_DIR" 2>/dev/null || true
        fi
        rm -rf "$LOCK_REAP_DIR" 2>/dev/null || true
        REAP_ACQUIRED=0
        LOCK_EMPTY_TICKS=0
        continue
      else
        REAP_STALE_TICKS=$((REAP_STALE_TICKS + 1))
        if [ "$REAP_STALE_TICKS" -ge ${REMOTE_REAP_STALE_TICKS} ]; then
          rm -rf "$LOCK_REAP_DIR" 2>/dev/null || true
          REAP_STALE_TICKS=0
        fi
      fi
    fi
  else
    LOCK_EMPTY_TICKS=0
    REAP_STALE_TICKS=0
  fi
  sleep 0.1
done

LOCK_ACQUIRED=1
printf '%s\n' "$$" > "$LOCK_DIR/pid.tmp" && mv -f "$LOCK_DIR/pid.tmp" "$LOCK_DIR/pid"
LOCK_PID_WRITTEN=1
printf '%s\n' "$(date +%s 2>/dev/null || echo 0)" > "$LOCK_DIR/ts.tmp" && mv -f "$LOCK_DIR/ts.tmp" "$LOCK_DIR/ts"

if is_daemon_running; then
  echo "ALREADY_RUNNING"
  exit 0
fi

if is_daemon_pid_alive; then
  START_WAIT_I=0
  while [ "$START_WAIT_I" -lt ${startingWaitTicks} ]; do
    if is_daemon_running; then
      echo "ALREADY_RUNNING"
      exit 0
    fi
    if ! is_daemon_pid_alive; then
      break
    fi
    START_WAIT_I=$((START_WAIT_I + 1))
    sleep 0.1
  done
  if is_daemon_running; then
    echo "ALREADY_RUNNING"
    exit 0
  fi
  if is_daemon_pid_alive; then
    echo "SPAWNED_WAITING"
    exit 0
  fi
fi

rm -f "${REMOTE_SOCK}"
DAEMON_PID="$("${REMOTE_NODE}" "${REMOTE_BUNDLE}" daemon --socket "${REMOTE_SOCK}" --log-file "${REMOTE_LOG}" --detach)"
DAEMON_PID="$(printf '%s' "$DAEMON_PID" | tr -d '[:space:]')"
case "$DAEMON_PID" in
  ''|*[!0-9]*)
    echo "SPAWN_FAILED: daemon exited without printing PID" >&2
    exit 1
    ;;
esac
printf '%s\n' "$DAEMON_PID" > "$TMP_PID"
mv -f "$TMP_PID" "${REMOTE_PID}"

WAIT_I=0
while [ "$WAIT_I" -lt ${sockWaitTicks} ]; do
  if [ -S "${REMOTE_SOCK}" ] && kill -0 "$DAEMON_PID" 2>/dev/null; then
    echo "STARTED"
    exit 0
  fi
  if ! kill -0 "$DAEMON_PID" 2>/dev/null; then
    echo "SPAWN_FAILED: daemon process $DAEMON_PID exited before socket became ready" >&2
    exit 1
  fi
  WAIT_I=$((WAIT_I + 1))
  sleep 0.1
done
echo "SPAWNED_WAITING"
`;
}

async function ensureCcDaemonInner(
  host: Pick<RemoteHost, 'id' | 'exec'>,
  log: {
    info(message: string, fields: Record<string, unknown>): void;
    debug(message: string, fields: Record<string, unknown>): void;
  },
  timing?: EnsureCcDaemonTimingOptions,
): Promise<void> {
  const readyTimeoutMs = timing?.readyTimeoutMs ?? DAEMON_READY_TIMEOUT_MS;
  const probe = await host.exec(`bash -c ${shellQuote(buildProbeScript())}`, {
    timeoutMs: 5_000,
    label: 'cc-mgr-probe',
  });
  if (probe.stdout.includes('RUNNING')) {
    log.debug('cc-mgr daemon already running', { hostId: host.id });
    return;
  }

  log.info('cc-mgr daemon not running, spawning', { hostId: host.id });

  const spawnStart = Date.now();
  const spawnScript = buildLockedSpawnScript(timing);
  try {
    const spawnResult = await host.exec(`bash -c ${shellQuote(spawnScript)}`, {
      timeoutMs: DAEMON_SPAWN_SSH_TIMEOUT_MS,
      label: 'cc-mgr-spawn',
    });
    if (spawnResult.exitCode !== 0) {
      const detail = spawnResult.stderr.trim().slice(0, 300) || '(no stderr)';
      throw new Error(`cc-mgr daemon spawn failed (exit=${spawnResult.exitCode}): ${detail}`);
    }
    if (spawnResult.stdout.includes('ALREADY_RUNNING')) {
      log.debug('cc-mgr daemon already started by peer', { hostId: host.id });
      return;
    }
    if (spawnResult.stdout.includes('STARTED')) {
      log.info('cc-mgr daemon ready', {
        hostId: host.id,
        elapsedMs: Date.now() - spawnStart,
      });
      return;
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

  const waitStart = Date.now();
  while (Date.now() - waitStart < readyTimeoutMs) {
    const check = await host.exec(
      `bash -c '[ -S "${REMOTE_SOCK}" ] && echo READY || echo WAITING'`,
      { timeoutMs: 3_000, label: 'cc-mgr-sock-check' },
    );
    if (check.stdout.includes('READY')) {
      log.info('cc-mgr daemon ready', {
        hostId: host.id,
        elapsedMs: Date.now() - waitStart,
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
    `cc-mgr daemon did not become ready in ${readyTimeoutMs}ms; log tail:\n${logTail.stdout.trim().slice(0, 800)}`,
  );
}

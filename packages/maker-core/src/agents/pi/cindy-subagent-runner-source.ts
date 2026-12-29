import { PI_SUBAGENT_HOOK_TIMEOUT_MS, isPiInternalInput, piSubagentInputResponse } from './subagent-response.js';
import { PI_SUBAGENT_THINKING_LEVELS } from '@cindy/maker-shared/agent-task';
import { createPiCacheInputTracker } from './cache-input.js';
import { CINDY_PI_WINDOW_STATUS } from './context-estimate.js';
import { CONTROL_MARKER_KEY_FILENAME, createControlRequestMarker, isControlMarkerKey } from './control-request-marker.js';
import { fitPiSubagentApprovalPayload, PI_SUBAGENT_APPROVAL_BUDGET_BYTES, PI_SUBAGENT_APPROVAL_TOO_LARGE } from './permission-payload.js';

export const CINDY_SUBAGENT_RUNNER_FILENAME = 'cindy-subagent-runner.cjs';

export const CINDY_SUBAGENT_RUNNER_SOURCE = String.raw`'use strict';

const { spawn, spawnSync } = require('node:child_process');
const { createHash, createHmac, randomBytes, randomUUID } = require('node:crypto');
const createPiCacheInputTracker = ${createPiCacheInputTracker.toString()};
const isInternalInput = ${isPiInternalInput.toString()};
const inputResponse = ${piSubagentInputResponse.toString()};
const fitApprovalPayload = ${fitPiSubagentApprovalPayload.toString()};
let controlMarkerKey = '';
const controlRequestMarker = ${createControlRequestMarker.toString()}({
  key: () => controlMarkerKey || undefined,
  sign: (key, requestId) => createHmac('sha256', key).update(requestId).digest('hex').slice(0, 16),
});
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');

const thinkingLevels = new Set(${JSON.stringify(PI_SUBAGENT_THINKING_LEVELS)});
const STATUS_VERSION = 1;
// Absolute path of this generated runner file, as the OS sees it in argv.
const runnerScriptPath = typeof process.argv[1] === 'string' ? process.argv[1] : '';
const CONTROL_VERSION = 1;
const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;
// Spawn command line budget, same values the Host enforces for its own Pi
// launch (PI_WINDOWS_SPAWN_ARGV_BUDGET / PI_POSIX_SPAWN_ARGV_BUDGET). The
// child's profile prompt is a hardcoded short string today; this only exists so
// a future custom profile fails as a readable status instead of an opaque
// spawn error.
const SPAWN_ARGV_BUDGET = process.platform === 'win32' ? 30000 : 128000;
const CONTROL_POLL_MS = 200;
const STATUS_FLUSH_MS = 500;
const HEARTBEAT_MS = 5000;
const TRANSCRIPT_FLUSH_MS = 200;
const TRANSCRIPT_FLUSH_BYTES = 64 * 1024;
const CHILD_EXIT_GRACE_MS = 2000;
const MAX_PROCESSED_CONTROL_IDS = 256;
const MAX_CONTROL_RECEIPTS = 512;
const CONTROL_RECEIPT_TTL_MS = 5 * 60 * 1000;
// How often the retention scan may run when the bound is not exceeded. Half the
// TTL keeps expiry timely without paying for a directory walk per poll cycle.
const RECEIPT_TTL_SWEEP_MS = 150 * 1000;
const SESSION_TOKEN_ENV = 'CINDY_PI_SESSION_TOKEN';
// Windows has no atomic replace of a file someone else has open: while the Host
// polls status.json (or an AV scanner opens it), rename fails with EPERM /
// EACCES / EBUSY. The sharing violation clears in milliseconds, so a bounded
// retry is what separates a status flush from a dead runner.
const RENAME_RETRY_ATTEMPTS = 10;
const RENAME_RETRY_STEP_MS = 25;
const RENAME_RETRY_MAX_MS = 100;
const READ_RETRY_ATTEMPTS = 5;
const READ_RETRY_STEP_MS = 10;
const READ_RETRY_MAX_MS = 50;
// Terminal status has no next tick to fall back on, so it gets its own, wider
// budget (~5s of sleeps on top of each write's own rename retries).
const TERMINAL_STATUS_ATTEMPTS = 20;
const TERMINAL_STATUS_RETRY_MS = 250;

function fail(message) {
  try { process.stderr.write('[cindy-subagent-runner] ' + message + '\n'); } catch (_) {}
  process.exitCode = 1;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function sleepSync(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch (_) {}
}

function isTransientFileShareError(error) {
  const code = error && error.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

function readJsonWithRetry(file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return readJson(file);
    } catch (error) {
      if (!isTransientFileShareError(error) || attempt >= READ_RETRY_ATTEMPTS - 1) throw error;
      sleepSync(Math.min(READ_RETRY_STEP_MS * (attempt + 1), READ_RETRY_MAX_MS));
    }
  }
}

function renameWithRetry(tmp, file) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (error) {
      if (!isTransientFileShareError(error) || attempt >= RENAME_RETRY_ATTEMPTS - 1) {
        // Do not leave the staged copy behind: a caller that swallows this
        // error retries on its next tick and would accumulate one file per try.
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw error;
      }
      sleepSync(Math.min(RENAME_RETRY_STEP_MS * (attempt + 1), RENAME_RETRY_MAX_MS));
    }
  }
}

function fsyncTempFd(fd) {
  try {
    fs.fsyncSync(fd);
  } catch (error) {
    const code = error && error.code;
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EROFS') throw error;
  }
}

function atomicWriteJson(file, value) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp-' + process.pid + '-' + randomUUID();
  const payload = JSON.stringify(value) + '\n';
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w', 0o600);
    fs.writeFileSync(fd, payload, 'utf8');
    // Flush file data before rename so a sudden OS crash/power loss cannot
    // journal the new size/entry while leaving zero-filled data extents.
    fsyncTempFd(fd);
    fs.closeSync(fd);
    fd = null;
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw error;
  }
  renameWithRetry(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch (_) {}
}

function deriveRouteProxySessionToken(task) {
  if (task.proxySessionAuth !== true) return '';
  const parentToken = process.env[SESSION_TOKEN_ENV];
  const sourceProviderId = task.sourceProviderId;
  if (
    typeof parentToken !== 'string'
    || !/^[A-Za-z0-9_-]{32,256}$/.test(parentToken)
    || typeof sourceProviderId !== 'string'
    || !/^[A-Za-z0-9._-]{1,128}$/.test(sourceProviderId)
  ) {
    throw new Error('provider-scoped proxy authentication is unavailable');
  }
  return createHmac('sha256', parentToken)
    .update('cindy.pi.subagent-route\0' + sourceProviderId)
    .digest('base64url');
}

function textOf(message) {
  if (!message || typeof message !== 'object' || !Array.isArray(message.content)) return '';
  const out = [];
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string') out.push(block.text);
  }
  return out.join('');
}

function usageOf(message) {
  const usage = message && message.usage && typeof message.usage === 'object' ? message.usage : {};
  const number = function (value) { return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0; };
  return {
    input: number(usage.input) || number(usage.inputTokens),
    output: number(usage.output) || number(usage.outputTokens),
    cacheRead: number(usage.cacheRead),
    cacheWrite: number(usage.cacheWrite),
    cost: number(usage.cost && usage.cost.total),
  };
}

function addUsage(target, next) {
  target.input += next.input;
  target.output += next.output;
  target.cacheRead += next.cacheRead;
  target.cacheWrite += next.cacheWrite;
  target.cost += next.cost;
}

function truncateUtf8(value, maxBytes) {
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return { value: value, truncated: false };
  let low = 0;
  let high = value.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(value.slice(0, middle), 'utf8') <= maxBytes) low = middle;
    else high = middle - 1;
  }
  let end = low;
  if (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return { value: value.slice(0, end), truncated: true };
}

function terminateOwnedTree(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      if (typeof child.pid === 'number') {
        const args = ['/PID', String(child.pid), '/T'];
        if (signal === 'SIGKILL') args.push('/F');
        const killed = spawnSync('taskkill', args, {
          windowsHide: true,
          stdio: 'ignore',
          timeout: 5_000,
        });
        // taskkill fails by exit status, not by throwing, so without this check
        // the fallback below is unreachable on Windows.
        if (killed.error || killed.status !== 0) child.kill(signal);
      }
      return;
    }
    if (typeof child.pid === 'number') process.kill(-child.pid, signal);
  } catch (_) {
    try { child.kill(signal); } catch (_) {}
  }
}

function safeAppendTranscript(state, record, flushImmediate) {
  if (state.transcriptTruncated) return false;
  const line = JSON.stringify(record) + '\n';
  const bytes = Buffer.byteLength(line, 'utf8');
  if (state.transcriptBytes + bytes > MAX_TRANSCRIPT_BYTES) {
    const marker = JSON.stringify({ type: 'cindy.subagent.transcript_truncated', at: Date.now() }) + '\n';
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    if (state.transcriptBytes + markerBytes <= MAX_TRANSCRIPT_BYTES) {
      state.transcriptBuffer.push(marker);
      state.transcriptBufferedBytes += markerBytes;
      state.transcriptBytes += markerBytes;
    }
    state.transcriptTruncated = true;
    flushTranscriptNow(state, true);
    return false;
  }
  if (flushImmediate && state.transcriptRemainder && !flushTranscriptNow(state, false)) return false;
  state.transcriptBuffer.push(line);
  state.transcriptBufferedBytes += bytes;
  state.transcriptBytes += bytes;
  if (flushImmediate) {
    if (flushTranscriptNow(state, false)) return true;
    const pending = state.transcriptRemainder;
    const controlWriteStarted = pending.length < bytes;
    if (controlWriteStarted) return true;
    state.transcriptRemainder = pending.length === bytes ? null : pending.subarray(0, pending.length - bytes);
    state.transcriptBytes -= bytes;
    return false;
  }
  if (!state.transcriptRemainder && state.transcriptBufferedBytes >= TRANSCRIPT_FLUSH_BYTES) {
    return flushTranscriptNow(state, false);
  }
  scheduleTranscriptFlush(state);
  return true;
}

function scheduleTranscriptFlush(state) {
  if (state.transcriptFlushTimer || state.transcriptBuffer.length === 0) return;
  state.transcriptFlushTimer = setTimeout(function () {
    state.transcriptFlushTimer = undefined;
    flushTranscriptNow(state, false);
  }, TRANSCRIPT_FLUSH_MS);
  if (state.transcriptFlushTimer && typeof state.transcriptFlushTimer.unref === 'function') {
    state.transcriptFlushTimer.unref();
  }
}

function closeTranscriptFd(state) {
  if (state.transcriptFd === null || state.transcriptFd === undefined) return;
  const fd = state.transcriptFd;
  state.transcriptFd = null;
  try { fs.closeSync(fd); } catch (_) {}
}

function writeTranscriptBatch(state, buffer) {
  let offset = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      if (state.transcriptFd === null || state.transcriptFd === undefined) {
        state.transcriptFd = fs.openSync(state.transcriptPath, 'a', 0o600);
      }
      while (offset < buffer.length) {
        const written = fs.writeSync(state.transcriptFd, buffer, offset, buffer.length - offset);
        if (written <= 0) throw new Error('Transcript write made no progress');
        offset += written;
      }
      return null;
    } catch (_) {
      closeTranscriptFd(state);
    }
  }
  return buffer.subarray(offset);
}

function flushTranscriptNow(state, closeAfter) {
  if (state.transcriptFlushTimer) {
    clearTimeout(state.transcriptFlushTimer);
    state.transcriptFlushTimer = undefined;
  }
  if (state.transcriptRemainder) {
    state.transcriptRemainder = writeTranscriptBatch(state, state.transcriptRemainder);
    if (state.transcriptRemainder) return false;
  }
  if (state.transcriptBuffer.length > 0) {
    const batch = Buffer.from(state.transcriptBuffer.join(''), 'utf8');
    state.transcriptBuffer = [];
    state.transcriptBufferedBytes = 0;
    state.transcriptRemainder = writeTranscriptBatch(state, batch);
  }
  if (closeAfter) closeTranscriptFd(state);
  return !state.transcriptRemainder;
}

function main() {
  const configPath = process.argv[2];
  if (!configPath) throw new Error('config path required');
  const config = readJson(configPath);
  if (!config || config.version !== 1 || typeof config.runId !== 'string' || !Array.isArray(config.tasks)) {
    throw new Error('invalid runner config');
  }
  if (typeof config.runDir !== 'string' || path.resolve(config.runDir) !== path.dirname(path.resolve(configPath))) {
    throw new Error('runner config escaped its run directory');
  }
  if (
    typeof config.binary !== 'string'
    || typeof config.bridgeExtension !== 'string'
    || typeof config.childConfigHome !== 'string'
  ) {
    throw new Error('runner launch paths unavailable');
  }
  const containedPrefix = path.resolve(config.runDir) + path.sep;
  if (!path.resolve(config.childConfigHome).startsWith(containedPrefix)) {
    throw new Error('child config home escaped the run directory');
  }

  fs.mkdirSync(config.runDir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(config.runDir, 0o700); } catch (_) {}
  const statusPath = path.join(config.runDir, 'status.json');
  const heartbeatPath = path.join(config.runDir, 'heartbeat.json');
  const transcriptPath = path.join(config.runDir, 'transcript.jsonl');
  const resultPath = path.join(config.runDir, 'result.json');
  const controlPath = path.join(config.runDir, 'control.json');
  const controlDir = path.join(config.runDir, 'controls');
  const controlReceiptDir = path.join(config.runDir, 'control-receipts');
  fs.mkdirSync(controlDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(controlReceiptDir, { recursive: true, mode: 0o700 });
  const controlMarkerKeyPath = path.join(config.runDir, ${JSON.stringify(CONTROL_MARKER_KEY_FILENAME)});
  const readControlMarkerKey = () => {
    try {
      return ${isControlMarkerKey.toString()}(fs.readFileSync(controlMarkerKeyPath, 'utf8').trim());
    } catch (_) {
      return undefined;
    }
  };
  controlMarkerKey = readControlMarkerKey() || '';
  if (!controlMarkerKey) {
    try {
      fs.writeFileSync(controlMarkerKeyPath, randomBytes(16).toString('hex'), { mode: 0o600, flag: 'wx' });
    } catch (_) {}
    controlMarkerKey = readControlMarkerKey() || '';
  }
  const startedAt = Date.now();
  const runnerInstanceId = randomUUID();
  const timeoutMs = Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
    ? Math.floor(config.timeoutMs)
    : 30 * 60 * 1000;
  const concurrency = Math.max(1, Math.min(8, Number.isFinite(config.concurrency) ? Math.floor(config.concurrency) : 4));
  // Every running child can publish one request, and the Host refuses a
  // status.json over 2 MiB, so the lanes share one budget.
  const approvalBudgetBytes = Math.floor(${PI_SUBAGENT_APPROVAL_BUDGET_BYTES} / Math.max(1, Math.min(concurrency, config.tasks.length)));
  const resultBudgetBytes = Math.max(4096, Math.floor(MAX_RESULT_BYTES / Math.max(1, config.tasks.length)));
  const tasks = config.tasks.map(function (task, index) {
    return {
      index: index,
      childId: String(task.childId),
      stepId: typeof task.stepId === 'string' ? task.stepId : 'step-' + String(index + 1),
      dependsOn: Array.isArray(task.dependsOn) ? task.dependsOn.map(String) : [],
      agent: String(task.agent),
      title: typeof task.title === 'string' ? task.title : String(task.agent),
      task: String(task.task),
      originalTask: String(task.task),
      tools: String(task.tools),
      profilePrompt: String(task.profilePrompt),
      provider: String(task.provider),
      model: typeof task.model === 'string' ? task.model : undefined,
      displayModel: typeof task.displayModel === 'string' ? task.displayModel : undefined,
      sourceProviderId: typeof task.sourceProviderId === 'string' ? task.sourceProviderId : undefined,
      proxySessionAuth: task.proxySessionAuth === true,
      thinking: typeof task.thinking === 'string' ? task.thinking : undefined,
      sessionId: String(task.sessionId),
      sessionDir: String(task.sessionDir),
      cwd: typeof task.cwd === 'string' ? task.cwd : config.cwd,
      status: 'queued',
      scheduled: false,
      toolUses: 0,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
      usageSegments: [],
      output: '',
      resultReady: false,
      outputTruncated: false,
      error: undefined,
      pendingApprovals: [],
      pendingControls: [],
      stopRequested: false,
      startedAt: undefined,
      endedAt: undefined,
      child: undefined,
      stdin: undefined,
      inputClosed: false,
      hardKillTimer: undefined,
    };
  });

  const state = {
    transcriptPath: transcriptPath,
    transcriptBytes: 0,
    transcriptTruncated: false,
    transcriptFd: null,
    transcriptBuffer: [],
    transcriptRemainder: null,
    transcriptBufferedBytes: 0,
    transcriptFlushTimer: undefined,
    lastStatusDigest: '',
    state: 'queued',
    stopRequested: false,
    timedOut: false,
    lastControlSeq: 0,
    lastLegacyControlRequestId: '',
    processedControlIds: new Map(),
    recordedControlRequests: new Set(),
    receiptCount: 0,
    lastReceiptSweepAt: 0,
    statusTimer: undefined,
    statusFlushImmediate: undefined,
    heartbeatTimer: undefined,
    controlTimer: undefined,
    timeoutTimer: undefined,
    parentWatchdogTimer: undefined,
    terminal: false,
    resultWritten: false,
  };

  function readRecordedControlRequestIds() {
    const ids = new Set();
    let raw = '';
    try { raw = fs.readFileSync(transcriptPath, 'utf8'); } catch (_) { return ids; }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      let record = null;
      try { record = JSON.parse(line); } catch (_) { continue; }
      if (!record || record.type !== 'cindy.subagent.control') continue;
      const requestId = record.control && typeof record.control.requestId === 'string'
        ? record.control.requestId
        : '';
      if (!requestId) continue;
      ids.add(requestId);
      while (ids.size > MAX_PROCESSED_CONTROL_IDS) {
        const oldest = ids.values().next().value;
        if (typeof oldest !== 'string') break;
        ids.delete(oldest);
      }
    }
    return ids;
  }
  state.recordedControlRequests = readRecordedControlRequestIds();

  const bridgeKnowsMarker = (() => {
    try {
      return fs.readFileSync(config.bridgeExtension, 'utf8').includes(controlRequestMarker.token);
    } catch (_) {
      return false;
    }
  })();

  function publishedRequests(task) {
    let remaining = approvalBudgetBytes;
    const pendingInternalRequests = [];
    let pendingApproval;
    for (const request of task.pendingApprovals) {
      if (!isInternalInput(request.title)) {
        if (!pendingApproval) pendingApproval = request;
        continue;
      }
      const bytes = Buffer.byteLength(JSON.stringify(request)) + 1;
      if (bytes > remaining) continue;
      pendingInternalRequests.push(request);
      remaining -= bytes;
    }
    if (!pendingInternalRequests.length) return { pendingApproval };
    if (pendingApproval && Buffer.byteLength(JSON.stringify(pendingApproval)) > remaining) pendingApproval = undefined;
    return { pendingApproval, pendingInternalRequests };
  }

  function statusPayload() {
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    let toolUses = 0;
    for (const task of tasks) {
      addUsage(usage, task.usage);
      toolUses += task.toolUses;
    }
    const usageSegments = tasks.flatMap(function (task) { return task.usageSegments; });
    return {
      version: STATUS_VERSION,
      runId: config.runId,
      taskId: config.taskId,
      parentSessionId: config.parentSessionId,
      runtimeOwnerId: config.runtimeOwnerId,
      interactiveOwner: config.interactiveOwner,
      runnerInstanceId: runnerInstanceId,
      runnerPid: process.pid,
      // OS-verifiable identity for the account-boundary kill (see file header).
      // This path contains the run's UUID directory, so a recycled pid running
      // something else cannot match it.
      runnerScript: runnerScriptPath,
      state: state.state,
      title: config.title,
      description: config.description,
      mode: config.mode,
      context: config.context,
      startedAt: startedAt,
      updatedAt: Date.now(),
      endedAt: state.terminal ? Date.now() : undefined,
      stopRequested: state.stopRequested || undefined,
      timedOut: state.timedOut || undefined,
      toolUses: toolUses,
      totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
      usage: usage,
      usageSegments: usageSegments,
      transcriptPath: transcriptPath,
      resultPath: state.resultWritten ? resultPath : undefined,
      tasks: tasks.map(function (task) {
        return {
          childId: task.childId,
          stepId: task.stepId,
          sessionId: task.sessionId,
          agent: task.agent,
          title: task.title,
          task: task.originalTask || task.task,
          status: task.status,
          model: task.displayModel || task.model,
          thinking: task.thinking,
          observedThinking: task.observedThinking,
          toolUses: task.toolUses,
          usage: task.usage,
          usageSegments: task.usageSegments,
          // Intermediate commentary is useful progress, not a final result.
          // Publish its readiness separately so controls never infer it from text.
          output: task.output || (
            task.status === 'running' || task.status === 'queued' ? undefined : ''
          ),
          resultReady: task.resultReady,
          outputTruncated: task.outputTruncated || undefined,
          error: task.error,
          ...publishedRequests(task),
          startedAt: task.startedAt,
          endedAt: task.endedAt,
        };
      }),
    };
  }

  function statusContentDigest(payload) {
    return createHash('sha256')
      .update(JSON.stringify(Object.assign({}, payload, { updatedAt: 0 })))
      .digest('hex');
  }

  function writeHeartbeatNow() {
    if (state.terminal) return;
    try {
      fs.writeFileSync(
        heartbeatPath,
        JSON.stringify({ version: STATUS_VERSION, runnerInstanceId: runnerInstanceId, at: Date.now() }) + '\n',
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (_) {}
  }

  function armHeartbeat() {
    if (state.heartbeatTimer) {
      clearTimeout(state.heartbeatTimer);
      state.heartbeatTimer = undefined;
    }
    if (state.terminal) return;
    state.heartbeatTimer = setTimeout(function () {
      state.heartbeatTimer = undefined;
      if (state.terminal) return;
      writeHeartbeatNow();
      if (state.transcriptRemainder) flushTranscriptNow(state, state.transcriptTruncated);
      armHeartbeat();
    }, HEARTBEAT_MS);
    if (state.heartbeatTimer && typeof state.heartbeatTimer.unref === 'function') state.heartbeatTimer.unref();
  }

  // Publishing an *interim* status is best effort. It runs from timers, so an
  // escaping error takes down the whole runner (and orphans its children) over a
  // snapshot the next tick rewrites anyway.
  function flushStatusNow() {
    if (state.statusTimer) {
      clearTimeout(state.statusTimer);
      state.statusTimer = undefined;
    }
    if (state.statusFlushImmediate) {
      clearImmediate(state.statusFlushImmediate);
      state.statusFlushImmediate = undefined;
    }
    if (state.terminal) return;
    if (state.transcriptRemainder || state.transcriptBuffer.length > 0) flushTranscriptNow(state, false);
    const payload = statusPayload();
    const digest = statusContentDigest(payload);
    if (digest === state.lastStatusDigest) {
      writeHeartbeatNow();
      armHeartbeat();
      return;
    }
    try {
      atomicWriteJson(statusPath, payload);
      state.lastStatusDigest = digest;
      armHeartbeat();
    } catch (_) {
      scheduleStatus();
    }
  }

  // The terminal status is the opposite case and must not reuse the path above:
  // scheduleStatus() refuses to re-arm once terminal, so a swallowed failure
  // there is a permanent loss: product views still read status.json (only
  // account-boundary recovery can use result.json), so the run keeps reading
  // as running until it aged into a stale diagnostic. Retry on a wider budget
  // instead; the runner is on its way out, so blocking here costs nothing.
  function flushTerminalStatus() {
    if (state.statusTimer) {
      clearTimeout(state.statusTimer);
      state.statusTimer = undefined;
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        atomicWriteJson(statusPath, statusPayload());
        try { fs.unlinkSync(heartbeatPath); } catch (_) {}
        return;
      } catch (error) {
        if (attempt >= TERMINAL_STATUS_ATTEMPTS - 1) {
          fail('terminal status write failed after retries: ' + String(error));
          return;
        }
        sleepSync(TERMINAL_STATUS_RETRY_MS);
      }
    }
  }

  // result.json is a best-effort attachment; status.json remains the primary
  // record. Account-boundary recovery can validate this independent terminal
  // receipt if status is unreadable AND the OS confirms no runner/child remains.
  // A signal attempt alone is not exit evidence. Its write must never decide the outcome:
  // letting it throw once
  // turned a completed run into a published failure (the throw from the success
  // path landed in the failure handler, which rewrote state and republished),
  // and letting it throw from the failure path skipped the terminal status
  // publish entirely.
  function writeResultArtifact(payload) {
    try {
      atomicWriteJson(resultPath, payload);
      state.resultWritten = true;
    } catch (error) {
      fail('result artifact write failed, status.json still authoritative: ' + String(error));
    }
  }

  function scheduleStatus() {
    if (state.statusTimer || state.terminal) return;
    state.statusTimer = setTimeout(flushStatusNow, STATUS_FLUSH_MS);
    if (state.statusTimer && typeof state.statusTimer.unref === 'function') state.statusTimer.unref();
  }

  // A parallel tool wave raises one request per tool in the same turn, and the
  // Host answers a batch of controls within one poll. Publishing on the next
  // event-loop turn keeps approvals prompt while folding the whole burst into a
  // single fsynced status write.
  function scheduleStatusFlushAfterTurn() {
    if (state.statusFlushImmediate || state.terminal) return;
    state.statusFlushImmediate = setImmediate(function () {
      state.statusFlushImmediate = undefined;
      flushStatusNow();
    });
  }

  function send(childTask, command) {
    if (!childTask.stdin || childTask.inputClosed || childTask.status !== 'running') return false;
    try {
      childTask.stdin.write(JSON.stringify(command) + '\n');
      return true;
    } catch (_) {
      return false;
    }
  }

  function requestStop(childTask) {
    if (!childTask.child || childTask.status !== 'running') return;
    send(childTask, { id: 'stop-' + randomUUID(), type: 'abort' });
    if (childTask.hardKillTimer) return;
    childTask.hardKillTimer = setTimeout(function () {
      terminateOwnedTree(childTask.child, 'SIGTERM');
      childTask.hardKillTimer = setTimeout(function () {
        terminateOwnedTree(childTask.child, 'SIGKILL');
      }, CHILD_EXIT_GRACE_MS);
      if (childTask.hardKillTimer && typeof childTask.hardKillTimer.unref === 'function') childTask.hardKillTimer.unref();
    }, 500);
    if (childTask.hardKillTimer && typeof childTask.hardKillTimer.unref === 'function') childTask.hardKillTimer.unref();
  }

  // Is there a stop waiting in the mailbox that this batch has not seen?
  //
  // The batch partition puts stop first within one scan, but a scan is a
  // snapshot: a stop written while the batch was still executing sits on disk
  // unseen until the next poll, and by then an approval from this batch has
  // already been forwarded. What is forwarded cannot be recalled — the child
  // may already be running the command — so the account boundary sweep's
  // verified kill stays the backstop for that. What this closes is the window
  // between consuming a control and actually acting on it, which a long batch
  // can stretch a long way.
  //
  // One readdir per forwarded control. Approvals move at human pace, so the
  // cost is negligible next to what it prevents.
  function stopIsWaiting(target) {
    let files = [];
    try {
      files = fs.readdirSync(controlDir).filter(function (file) {
        return /^[0-9a-f-]{36}\.json$/i.test(file);
      });
    } catch (_) {
      return false;
    }
    for (const file of files) {
      let control;
      try { control = readJsonWithRetry(path.join(controlDir, file)); } catch (_) { continue; }
      if (!control || control.action !== 'stop' || control.version !== CONTROL_VERSION) continue;
      const requestId = typeof control.requestId === 'string' ? control.requestId : '';
      if (requestId && state.processedControlIds.has(requestId)) continue;
      const scope = typeof control.childId === 'string' ? control.childId : undefined;
      if (!scope || !target || scope === target) return true;
    }
    return false;
  }

  function applyControl(control) {
    if (!control || control.version !== CONTROL_VERSION) return { accepted: false, reason: 'invalid-control' };
    const requestId = typeof control.requestId === 'string' ? control.requestId : '';
    if (requestId) {
      if (state.processedControlIds.has(requestId)) return state.processedControlIds.get(requestId);
    } else {
      if (!Number.isFinite(control.seq) || control.seq <= state.lastControlSeq) {
        return { accepted: false, reason: 'stale-control' };
      }
      state.lastControlSeq = control.seq;
    }
    const complete = function (outcome) {
      if (requestId) {
        state.processedControlIds.set(requestId, outcome);
        while (state.processedControlIds.size > MAX_PROCESSED_CONTROL_IDS) {
          const oldest = state.processedControlIds.keys().next().value;
          if (typeof oldest !== 'string') break;
          state.processedControlIds.delete(oldest);
        }
      }
      return outcome;
    };
    const retained = safeAppendTranscript(state, { type: 'cindy.subagent.control', at: Date.now(), control: control }, true);
    if (retained && requestId) {
      state.recordedControlRequests.add(requestId);
      while (state.recordedControlRequests.size > MAX_PROCESSED_CONTROL_IDS) {
        const oldest = state.recordedControlRequests.values().next().value;
        if (typeof oldest !== 'string') break;
        state.recordedControlRequests.delete(oldest);
      }
    }
    const target = typeof control.childId === 'string' ? control.childId : undefined;
    const selected = target ? tasks.filter(function (task) { return task.childId === target; }) : tasks;
    if (control.action === 'stop') {
      const accepted = selected.some(function (task) {
        return task.status === 'queued' || task.status === 'running';
      });
      if (!accepted) return complete({ accepted: false, reason: 'target-terminal' });
      if (target) {
        for (const task of selected) task.stopRequested = true;
      } else {
        state.stopRequested = true;
      }
      for (const task of selected) requestStop(task);
      scheduleStatusFlushAfterTurn();
      return complete({ accepted: true });
    }
    if (
      control.action === 'approval'
      && typeof control.approvalId === 'string'
      && (typeof control.confirmed === 'boolean' || typeof control.value === 'string' || control.cancelled === true)
    ) {
      // Fail closed on a stop that landed after this batch was read. The
      // control is consumed either way; it is simply never forwarded, and the
      // receipt below reports it as not accepted, which is the same thing the
      // Host already understands as "not delivered".
      if (stopIsWaiting(target)) {
        return complete({ accepted: false, reason: 'stopped' });
      }
      let accepted = false;
      for (const task of selected) {
        if (state.stopRequested || task.stopRequested) continue;
        // Match by id anywhere in the queue, not only at the head: a second
        // writer (another Desktop instance sharing userData, or a status read
        // that raced the previous answer) may answer a request that is still
        // pending but no longer first. An id that is not pending at all stays
        // refused, so a replayed control cannot deliver twice.
        const pendingIndex = task.pendingApprovals.findIndex(function (pending) {
          return pending.id === control.approvalId;
        });
        if (pendingIndex < 0) continue;
        const value = typeof control.value === 'string'
          ? inputResponse(task.pendingApprovals[pendingIndex].title, control.value) : undefined;
        const delivered = send(task, {
          type: 'extension_ui_response',
          id: control.approvalId,
          ...(control.cancelled === true || value === null ? { cancelled: true }
            : typeof value === 'string' ? { value } : { confirmed: control.confirmed }),
        });
        if (delivered) {
          accepted = true;
          task.pendingApprovals.splice(pendingIndex, 1);
        }
      }
      if (accepted) scheduleStatusFlushAfterTurn();
      else scheduleStatus();
      return complete({ accepted: accepted, reason: accepted ? undefined : 'approval-unavailable' });
    }
    if ((control.action === 'steer' || control.action === 'follow_up') && typeof control.message === 'string' && control.message.trim()) {
      // Same freshness check, same reason: a stop makes every later instruction
      // for that scope meaningless, and forwarding one after it has landed is
      // the account boundary's whole complaint.
      if (stopIsWaiting(target)) {
        return complete({ accepted: false, reason: 'stopped' });
      }
      let accepted = false;
      for (const task of selected) {
        if (state.stopRequested || task.stopRequested) continue;
        // Only a final assistant response closes the steering window. A text
        // preamble followed by tools is still an active, steerable generation.
        if (control.action === 'steer' && task.resultReady) {
          continue;
        }
        const command = {
          id: control.action + '-' + randomUUID(),
          type: control.action === 'steer' ? 'steer' : 'follow_up',
          message: retained && bridgeKnowsMarker
            ? controlRequestMarker.append(control.message, requestId)
            : control.message,
        };
        if (send(task, command)) accepted = true;
        else if (task.status === 'queued') {
          task.pendingControls.push(command);
          accepted = true;
        }
      }
      scheduleStatus();
      return complete({ accepted: accepted, reason: accepted ? undefined : 'target-terminal' });
    }
    return complete({ accepted: false, reason: 'unsupported-control' });
  }

  // The scan is a readdir plus one statSync per retained receipt. Running it at
  // the end of every poll cycle made each control acknowledgement cost
  // O(receipts), so a deep backlog got slower the longer it ran: a Windows CI
  // disk went from ~4 acks/s to under 0.5/s (366 receipts after 90s, 414 after
  // 240s) with a healthy runner. The count is kept in memory instead, and the
  // directory is only walked when it can actually change something — the bound
  // is exceeded, or the TTL sweep is due. The force flag is the startup
  // calibration, which is also what anchors the count to what is on disk.
  function pruneControlReceipts(force) {
    const now = Date.now();
    const ttlDue = now - state.lastReceiptSweepAt >= RECEIPT_TTL_SWEEP_MS;
    if (!force && state.receiptCount <= MAX_CONTROL_RECEIPTS && !ttlDue) return;
    state.lastReceiptSweepAt = now;
    let receipts = [];
    try {
      receipts = fs.readdirSync(controlReceiptDir).filter(function (file) {
        return /^[0-9a-f-]{36}\.json$/i.test(file);
      }).flatMap(function (file) {
        const filePath = path.join(controlReceiptDir, file);
        try { return [{ filePath: filePath, modifiedAt: fs.statSync(filePath).mtimeMs }]; }
        catch (_) { return []; }
      }).sort(function (left, right) { return right.modifiedAt - left.modifiedAt; });
    } catch (_) { return; }
    const cutoff = now - CONTROL_RECEIPT_TTL_MS;
    let retained = 0;
    for (let index = 0; index < receipts.length; index += 1) {
      if (index < MAX_CONTROL_RECEIPTS && receipts[index].modifiedAt >= cutoff) {
        retained += 1;
        continue;
      }
      try { fs.unlinkSync(receipts[index].filePath); } catch (_) {}
    }
    // Re-anchor on what the scan actually saw, so a failed unlink or an outside
    // deletion cannot make the in-memory count drift away from the directory.
    state.receiptCount = retained;
  }

  function pollControl() {
    const now = Date.now();
    for (const task of tasks) {
      for (let i = task.pendingApprovals.length - 1; i >= 0; i--) {
        const request = task.pendingApprovals[i];
        if (!request.expiresAt || request.expiresAt > now) continue;
        task.pendingApprovals.splice(i, 1);
        send(task, { type: 'extension_ui_response', id: request.id, value: JSON.stringify({ error: 'Internal request expired' }) });
        scheduleStatus();
      }
    }
    try {
      const legacyControl = readJson(controlPath);
      const legacyRequestId = legacyControl && typeof legacyControl.requestId === 'string'
        ? legacyControl.requestId
        : '';
      if (!legacyRequestId || legacyRequestId !== state.lastLegacyControlRequestId) {
        applyControl(legacyControl);
        state.lastLegacyControlRequestId = legacyRequestId;
      }
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        safeAppendTranscript(state, { type: 'cindy.subagent.control_error', at: Date.now(), message: String(error) });
      }
    }
    let files = [];
    try {
      files = fs.readdirSync(controlDir).filter(function (file) {
        return /^[0-9a-f-]{36}\.json$/i.test(file);
      }).flatMap(function (file) {
        const filePath = path.join(controlDir, file);
        try {
          const control = readJsonWithRetry(filePath);
          let modifiedAt = 0;
          try { modifiedAt = fs.statSync(filePath).mtimeMs; } catch (_) {}
          return [{ file: file, filePath: filePath, control: control, modifiedAt: modifiedAt }];
        } catch (error) {
          if (error && error.code === 'ENOENT') return [];
          // A transient Windows sharing lock (e.g. AV scanner or concurrent
          // chmod) can outlast one retry burst. Keep the file for the next
          // poll rather than treating a valid stop/approval as corrupt and
          // deleting it.
          if (isTransientFileShareError(error)) return [];
          safeAppendTranscript(state, {
            type: 'cindy.subagent.control_error',
            at: Date.now(),
            message: 'Discarded unreadable control ' + file + ': ' + String(error),
          });
          try { fs.unlinkSync(filePath); } catch (_) {}
          return [];
        }
      }).sort(function (left, right) {
        const leftRequestedAt = Number.isFinite(left.control && left.control.requestedAt) ? left.control.requestedAt : 0;
        const rightRequestedAt = Number.isFinite(right.control && right.control.requestedAt) ? right.control.requestedAt : 0;
        if (leftRequestedAt !== rightRequestedAt) return leftRequestedAt - rightRequestedAt;
        const leftSeq = Number.isFinite(left.control && left.control.seq) ? left.control.seq : 0;
        const rightSeq = Number.isFinite(right.control && right.control.seq) ? right.control.seq : 0;
        if (leftSeq !== rightSeq) return leftSeq - rightSeq;
        if (left.modifiedAt !== right.modifiedAt) return left.modifiedAt - right.modifiedAt;
        return String(left.control && left.control.requestId || left.file)
          .localeCompare(String(right.control && right.control.requestId || right.file));
      });
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        safeAppendTranscript(state, { type: 'cindy.subagent.control_error', at: Date.now(), message: String(error) });
      }
      return;
    }
    // Stop first, whatever the write order was. The Host cannot control it: an
    // approval that already passed its account-boundary gate is an fs write in
    // flight, and the teardown's drain waits for it precisely so the sweep can
    // see it — which means the stop it appends lands *after* that approval.
    // Consuming in write order then executed the pending tool call and only
    // afterwards honoured the stop. Ordering is therefore decided here, on the
    // consuming side, where it can actually be enforced.
    //
    // Only the partition is new: each group keeps the deterministic order the
    // sort above gave it. Once a stop is applied, applyControl already refuses
    // every later approval, steer and follow_up for the stopped scope
    // (state.stopRequested / task.stopRequested), so the rest of the batch is
    // inert without any further change. A stop scoped to one child still leaves
    // its siblings' controls alone, for the same reason.
    const stopFirst = files.filter(function (entry) {
      return entry.control && entry.control.action === 'stop';
    }).concat(files.filter(function (entry) {
      return !(entry.control && entry.control.action === 'stop');
    }));
    for (const entry of stopFirst) {
      try {
        const outcome = applyControl(entry.control);
        if (entry.control && entry.control.acknowledge === true && typeof entry.control.requestId === 'string') {
          atomicWriteJson(path.join(controlReceiptDir, entry.control.requestId + '.json'), {
            version: 1,
            requestId: entry.control.requestId,
            accepted: outcome && outcome.accepted === true,
            reason: outcome && outcome.reason,
            handledAt: Date.now(),
          });
          state.receiptCount += 1;
        }
        fs.unlinkSync(entry.filePath);
      } catch (error) {
        safeAppendTranscript(state, { type: 'cindy.subagent.control_error', at: Date.now(), message: String(error) });
      }
    }
    pruneControlReceipts(false);
  }

  function launchTask(task) {
    return new Promise(function (resolve) {
      if (state.stopRequested || task.stopRequested || state.timedOut) {
        task.status = state.timedOut ? 'failed' : 'stopped';
        task.error = state.timedOut ? 'Timed out before launch.' : 'Stopped before launch.';
        task.endedAt = Date.now();
        resolve();
        return;
      }
      fs.mkdirSync(task.sessionDir, { recursive: true, mode: 0o700 });
      const args = [
        '--mode', 'rpc',
        '--no-approve',
        '--no-extensions',
        '--extension', config.bridgeExtension,
        '--tools', task.tools,
        '--append-system-prompt', task.profilePrompt,
        '--session-dir', task.sessionDir,
        '--session-id', task.sessionId,
        '--provider', task.provider,
      ];
      if (task.model) args.push('--model', task.model);
      if (task.thinking) args.push('--thinking', task.thinking);
      // 受邀者(另一个账号)的托管会话：不发现本机用户的技能与会话目录之外的说明文件。
      if (config.guestIsolation === true) args.push('--no-skills', '--no-context-files');
      const childEnv = Object.assign({}, process.env, {
        CINDY_PI_PERMISSION_FILE: config.permissionFile,
        PI_CODING_AGENT_DIR: config.childConfigHome,
      });
      const childRg = path.join(config.childConfigHome, 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg');
      try {
        if (fs.statSync(childRg).isFile()) childEnv.CINDY_PI_MANAGED_RG_PATH = childRg;
      } catch (_) { /* parent may not have staged ripgrep */ }
      let routeProxySessionToken = '';
      try {
        routeProxySessionToken = deriveRouteProxySessionToken(task);
      } catch (error) {
        task.status = 'failed';
        task.error = 'Subagent proxy authentication failed closed: ' + String(error);
        task.endedAt = Date.now();
        if (tasks.some(function (entry) { return entry.status === 'running' || entry.status === 'queued'; })) {
          flushStatusNow();
        } else {
          scheduleStatus();
        }
        resolve();
        return;
      }
      // The root token authorizes the whole parent PI proxy session and is
      // needed only inside this trusted runner to derive a provider-scoped
      // child token. Never pass the broader token through to a child whose
      // selected route does not use the compat proxy.
      delete childEnv[SESSION_TOKEN_ENV];
      if (routeProxySessionToken) childEnv[SESSION_TOKEN_ENV] = routeProxySessionToken;
      // The runner needs the parent extension's control env; the child Pi does
      // not load that extension. Do not leak paths that would let an approved
      // shell forge durable status, replace the runner, or control siblings.
      for (const key of Object.keys(childEnv)) {
        if (key.startsWith('CINDY_PI_SUBAGENT_')) delete childEnv[key];
      }
      // The bridge keeps this value in the Pi process only: structured writes
      // into the durable run are blocked, and bash receives an env with the key
      // removed by SECRET_ENV_NAMES.
      childEnv.CINDY_PI_SUBAGENT_RUN_DIR = config.runDir;
      // Independent child turns do not share the parent welcome policy channel.
      delete childEnv.CINDY_PI_TURN_TOOL_POLICY;
      delete childEnv.CINDY_PI_TASK_SYSTEM_PROMPT_FILE;
      delete childEnv.CINDY_PI_MCP_BRIDGE;
      for (const key of Object.keys(childEnv)) {
        if (key.startsWith('CINDY_PI_REMOTE_MCP_SECRET_')) delete childEnv[key];
      }
      // The parent bridge consumes and deletes CINDY_PI_BASH_PACKAGE_HOME on
      // load. Write the derived path back so the child bridge can resolve the
      // isolated bash home; it still deletes the env on first load. posix.join
      // matches derivedBashPackageHome — path.join on Windows would fail-close
      // the stash check with backslashes. (#3132)
      if (path.isAbsolute(config.childConfigHome)) {
        childEnv.CINDY_PI_BASH_PACKAGE_HOME = path.posix.join(config.childConfigHome, 'bash-package-home');
      }
      const childArgs = Array.isArray(config.binaryPrefixArgs)
        ? config.binaryPrefixArgs.concat(args)
        : args;
      // 两种口径不一样，不能统一：Windows CreateProcess 的命令行上限是 32767 个
      // UTF-16 字符（按 UTF-8 字节算会把中文路径放大三倍、误拒）；POSIX 的
      // ARG_MAX 按字节算（用字符数会漏检中文长提示词）。
      const argvUnits = childArgs.reduce((total, arg) => {
        const value = String(arg);
        return total
          + (process.platform === 'win32' ? value.length : Buffer.byteLength(value, 'utf8'))
          + 3;
      }, 0);
      if (argvUnits > SPAWN_ARGV_BUDGET) {
        task.status = 'failed';
        task.error = 'Subagent command line exceeds the platform spawn budget ('
          + argvUnits + ' > ' + SPAWN_ARGV_BUDGET + ').';
        task.endedAt = Date.now();
        if (tasks.some(function (entry) { return entry.status === 'running' || entry.status === 'queued'; })) {
          flushStatusNow();
        } else {
          scheduleStatus();
        }
        resolve();
        return;
      }
      const child = spawn(config.binary, childArgs, {
        cwd: task.cwd,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
      task.child = child;
      task.stdin = child.stdin;
      task.inputClosed = false;
      task.status = 'running';
      task.startedAt = Date.now();
      state.state = 'running';
      flushStatusNow();
      let stdoutBuffer = '';
      let stderr = '';
      let settled = false;
      let agentSettled = false;
      let terminalError = '';
      let windowError = '';
      const cacheInputTracker = createPiCacheInputTracker(text => createHash('sha256').update(text).digest('hex'));

      function settle(code, signal, spawnError) {
        if (settled) return;
        settled = true;
        if (task.hardKillTimer) clearTimeout(task.hardKillTimer);
        task.hardKillTimer = undefined;
        task.child = undefined;
        task.stdin = undefined;
        task.inputClosed = true;
        task.pendingApprovals = [];
        task.endedAt = Date.now();
        if (state.stopRequested || task.stopRequested) {
          task.status = 'stopped';
          task.error = 'Stopped by user.';
        } else if (state.timedOut) {
          task.status = 'failed';
          task.error = 'Timed out.';
        } else if (spawnError) {
          task.status = 'failed';
          task.error = String(spawnError && spawnError.message ? spawnError.message : spawnError);
        } else if (windowError || terminalError) {
          task.status = 'failed';
          task.error = windowError || terminalError;
        } else if (agentSettled && code === 0) {
          task.status = 'completed';
        } else if (code === 0) {
          task.status = 'failed';
          task.error = task.error || 'PI child exited before the agent settled.';
        } else {
          task.status = 'failed';
          task.error = stderr.trim().slice(-4000) || ('PI child exited with code ' + String(code) + (signal ? ' (' + signal + ')' : ''));
        }
        if (tasks.some(function (entry) { return entry.status === 'running' || entry.status === 'queued'; })) {
          flushStatusNow();
        } else {
          scheduleStatus();
        }
        resolve();
      }

      const stateRequestId = 'thinking-' + randomUUID();
      function handleLine(line) {
        if (!line.trim()) return;
        let event;
        try { event = JSON.parse(line); } catch (_) {
          safeAppendTranscript(state, { type: 'cindy.subagent.stdout', at: Date.now(), childId: task.childId, line: line });
          return;
        }
        if (event.type === 'response' && event.id === stateRequestId) {
          const level = event.success && event.command === 'get_state' && event.data && event.data.thinkingLevel;
          if (thinkingLevels.has(level)) task.observedThinking = level;
          scheduleStatus();
          return;
        }
        if (event.type === 'thinking_level_changed') {
          const level = event.thinkingLevel ?? event.level;
          task.observedThinking = thinkingLevels.has(level) ? level : undefined;
          scheduleStatus();
        }
        cacheInputTracker.observe(event);
        if (event.type === 'extension_ui_request' && event.method === 'input' && event.title === 'cindy:cache-input') {
          let request = {};
          try { request = JSON.parse(typeof event.placeholder === 'string' ? event.placeholder : '{}'); } catch (_) {}
          const receipt = !task.stopRequested && !state.stopRequested ? cacheInputTracker.read(request && request.key) : undefined;
          send(task, { type: 'extension_ui_response', id: event.id, value: JSON.stringify(receipt || {}) });
          return;
        }
        const echoRequestId = controlRequestMarker.takeFromEvent(event);
        if (echoRequestId && state.recordedControlRequests.has(echoRequestId)) return;
        if (event.type === 'queue_update') {
          for (const key of ['steering', 'followUp']) {
            if (Array.isArray(event[key])) event[key] = event[key].map(function (text) { return controlRequestMarker.strip(text); });
          }
        }
        safeAppendTranscript(state, { type: 'cindy.subagent.child_event', at: Date.now(), childId: task.childId, event: event });
        if (event.type === 'extension_ui_request') {
          if (event.method === 'setStatus' && event.statusKey === ${JSON.stringify(CINDY_PI_WINDOW_STATUS)}) {
            if (event.statusText === 'overflow') {
              windowError = 'The subagent request may exceed the context window even after shortening tool results. Retry with smaller inputs.';
            }
            return;
          }
          // The Host decides from this payload, so it must stay valid JSON:
          // pass it whole, or shorten only the long text inside it.
          const permission = event.title === 'cindy:permission';
          const payloadKey = event.method === 'input' ? 'placeholder' : 'message';
          let payload;
          if ((permission || event.title === 'cindy:turn-change-capture') && typeof event[payloadKey] === 'string') {
            payload = fitApprovalPayload(event[payloadKey], approvalBudgetBytes);
            if (payload === null && permission) {
              send(task, {
                type: 'extension_ui_response',
                id: event.id,
                ...(event.method === 'input'
                  ? { value: 'system-deny:' + ${JSON.stringify(PI_SUBAGENT_APPROVAL_TOO_LARGE)} }
                  : { confirmed: false }),
              });
              return;
            }
            if (payload === null) payload = '{}';
          }
          if (typeof event.title === 'string' && event.title.startsWith('cindy:') && !permission
            && !(event.title === 'cindy:turn-change-capture' && event.method === 'confirm')) {
            const supported = event.method === 'input' && isInternalInput(event.title);
            if (!supported || typeof event.placeholder !== 'string' || Buffer.byteLength(JSON.stringify(event.placeholder)) > approvalBudgetBytes) {
              send(task, { type: 'extension_ui_response', id: event.id,
                ...(event.method === 'input' ? { value: JSON.stringify({ error: supported ? 'Internal request too large' : 'Unsupported internal request' }) }
                  : { cancelled: true }) });
              return;
            }
            payload = event.placeholder;
          }
          const pending = {
            id: typeof event.id === 'string' ? event.id : 'approval-' + randomUUID(),
            method: typeof event.method === 'string' ? event.method : 'confirm',
            title: typeof event.title === 'string' ? event.title.slice(0, 500) : undefined,
            message: typeof event.message === 'string' ? event.message.slice(0, 32000) : undefined,
            placeholder: typeof event.placeholder === 'string' ? event.placeholder.slice(0, 32000) : undefined,
          };
          if (payload !== undefined) pending[payloadKey] = payload;
          if (isInternalInput(pending.title)) {
            if (pending.title === 'cindy:tool-lifecycle') pending.expiresAt = Date.now() + ${PI_SUBAGENT_HOOK_TIMEOUT_MS};
            if (pending.title === 'cindy:request-preferences') pending.expiresAt = Date.now() + 5000;
            if (Buffer.byteLength(JSON.stringify(pending)) + 1 > approvalBudgetBytes) {
              send(task, { type: 'extension_ui_response', id: pending.id, value: JSON.stringify({ error: 'Internal request too large' }) });
              return;
            }
          }
          // Parallel tool calls raise their approvals in the same turn, so a
          // single replacement slot silently orphaned every request but the
          // last. Queue them instead; the child is blocked on all of them.
          // A repeated id is a restatement of one request, so refresh its
          // payload rather than queueing a second response for it.
          const existing = task.pendingApprovals.findIndex(function (entry) {
            return entry.id === pending.id;
          });
          if (existing >= 0) task.pendingApprovals[existing] = pending;
          else task.pendingApprovals.push(pending);
          scheduleStatusFlushAfterTurn();
          return;
        }
        if (event.type === 'agent_start') {
          task.resultReady = false;
          scheduleStatus();
          return;
        }
        if (event.type === 'tool_execution_start') {
          task.toolUses += 1;
          scheduleStatus();
          return;
        }
        if (event.type === 'message_start' && (!event.message || event.message.role === 'assistant')) {
          const ts = event.message && typeof event.message.timestamp === 'number'
            && Number.isFinite(event.message.timestamp) && event.message.timestamp > 0
            ? event.message.timestamp
            : Date.now();
          task.lastRequestStartedAt = ts;
          return;
        }
        if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
          const text = textOf(event.message);
          task.resultReady = !windowError && event.message.stopReason !== 'toolUse'
            && !(Array.isArray(event.message.content) && event.message.content.some(function (block) {
              return block && block.type === 'toolCall';
            }));
          if (event.message.stopReason === 'error') {
            terminalError = typeof event.message.errorMessage === 'string' && event.message.errorMessage.trim()
              ? event.message.errorMessage.trim().slice(0, 4000)
              : 'PI child model request failed.';
          } else if (!windowError && text.trim()) {
            terminalError = '';
            const bounded = truncateUtf8(text, resultBudgetBytes);
            task.output = bounded.value;
            task.outputTruncated = bounded.truncated;
          }
          const requestUsage = usageOf(event.message);
          const requestedAt = typeof task.lastRequestStartedAt === 'number'
            && Number.isFinite(task.lastRequestStartedAt) && task.lastRequestStartedAt > 0
            ? task.lastRequestStartedAt
            : undefined;
          task.lastRequestStartedAt = undefined;
          addUsage(task.usage, requestUsage);
          task.usageSegments.push({
            id: task.childId + ':' + String(task.usageSegments.length + 1),
            model: typeof event.message.model === 'string' && event.message.model
              ? event.message.model
              : (task.displayModel || task.model),
            input: requestUsage.input,
            output: requestUsage.output,
            cacheRead: requestUsage.cacheRead,
            cacheWrite: requestUsage.cacheWrite,
            cost: requestUsage.cost,
            ...(requestedAt !== undefined ? { requestedAt: requestedAt } : {}),
          });
          scheduleStatus();
          return;
        }
        if (event.type === 'agent_settled') {
          agentSettled = true;
          task.inputClosed = true;
          try { child.stdin.end(); } catch (_) {}
          return;
        }
        if (event.type === 'auto_retry_start') {
          terminalError = '';
          // A failed attempt is not the generation's final answer. Pi keeps
          // stdin open during retry backoff so corrections must stay eligible.
          task.resultReady = false;
          scheduleStatus();
          return;
        }
        if (event.type === 'agent_end') {
          // agent_end can be followed by Pi's automatic retry. Keep stdin alive;
          // only agent_settled is the terminal lifecycle event.
        }
        if (event.type === 'response' && event.command === 'prompt' && event.success === false) {
          task.error = typeof event.error === 'string' ? event.error : 'PI child rejected the prompt.';
          terminateOwnedTree(child, 'SIGTERM');
        }
      }

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', function (chunk) {
        stdoutBuffer += chunk;
        for (;;) {
          const newline = stdoutBuffer.indexOf('\n');
          if (newline < 0) break;
          const line = stdoutBuffer.slice(0, newline).trim();
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          handleLine(line);
        }
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', function (chunk) {
        if (stderr.length < 16000) stderr += chunk;
        safeAppendTranscript(state, { type: 'cindy.subagent.stderr', at: Date.now(), childId: task.childId, text: String(chunk).slice(0, 4000) });
      });
      child.stdin.on('error', function () {});
      child.on('error', function (error) { settle(null, null, error); });
      child.on('close', function (code, signal) { settle(code, signal); });
      send(task, { id: stateRequestId, type: 'get_state' });
      send(task, { id: 'prompt-' + randomUUID(), type: 'prompt', message: task.task });
      for (const command of task.pendingControls.splice(0)) send(task, command);
    });
  }

  async function runAll() {
    const byStepId = new Map(tasks.map(function (task) { return [task.stepId, task]; }));
    const takeReady = function () {
      for (const task of tasks) {
        if (task.status !== 'queued' || task.scheduled) continue;
        const dependencies = task.dependsOn.map(function (id) { return byStepId.get(id); }).filter(Boolean);
        if (dependencies.some(function (dependency) { return dependency.status === 'failed' || dependency.status === 'stopped'; })) {
          task.status = 'failed';
          task.error = 'A workflow dependency failed.';
          task.endedAt = Date.now();
          scheduleStatus();
          continue;
        }
        if (!dependencies.every(function (dependency) { return dependency.status === 'completed'; })) continue;
        task.scheduled = true;
        if (dependencies.length > 0) {
          const context = dependencies.map(function (dependency) {
            return '## ' + dependency.stepId + ' (' + dependency.agent + ')\n'
              + (dependency.output || dependency.error || '(no result)');
          }).join('\n\n');
          task.task = truncateUtf8(
            task.task + '\n\nPrevious workflow results:\n\n' + context,
            64 * 1024,
          ).value;
        }
        return task;
      }
      return tasks.some(function (task) { return task.status === 'queued'; }) ? null : undefined;
    };
    const lane = async function () {
      for (;;) {
        const task = takeReady();
        if (task === undefined) return;
        if (task === null) {
          await new Promise(function (resolve) { setTimeout(resolve, 10); });
          continue;
        }
        try {
          await launchTask(task);
        } catch (error) {
          // takeReady() already marked this task scheduled. Leaving it queued
          // after a launch throw makes takeReady() return null forever, so every
          // *other* lane spins on its 10ms retry and the runner never exits —
          // the terminal status says finished while this process and its
          // children stay alive. Record the failure, then rethrow so the run
          // still fails.
          if (task.status === 'queued') {
            task.status = 'failed';
            task.error = 'Subagent launch failed: ' + String(error);
            task.endedAt = Date.now();
          }
          throw error;
        }
      }
    };
    const lanes = [];
    for (let index = 0; index < Math.min(concurrency, tasks.length); index += 1) lanes.push(lane());
    await Promise.all(lanes);
    // Validated configs are acyclic. Any residual queue here is corrupt input,
    // not permission to silently mark the workflow complete.
    for (const task of tasks) {
      if (task.status === 'queued') {
        task.status = 'failed';
        task.error = 'Workflow dependencies could not be scheduled.';
        task.endedAt = Date.now();
      }
    }
  }

  function parseElapsedSeconds(text) {
    const trimmed = String(text || '').trim();
    if (!trimmed) return null;
    const dash = trimmed.indexOf('-');
    const days = dash > 0 ? Number(trimmed.slice(0, dash)) : 0;
    const parts = (dash > 0 ? trimmed.slice(dash + 1) : trimmed).split(':').map(Number);
    if (!Number.isFinite(days) || days < 0) return null;
    if (parts.length < 2 || parts.length > 3 || parts.some(function (part) { return !Number.isFinite(part) || part < 0; })) {
      return null;
    }
    const hours = parts.length === 3 ? parts[0] : 0;
    const minutes = parts.length === 3 ? parts[1] : parts[0];
    const seconds = parts.length === 3 ? parts[2] : parts[1];
    return days * 86400 + hours * 3600 + minutes * 60 + seconds;
  }

  let windowsStartTimeProbeLoaded = false;
  let windowsStartTimeProbe = null;
  let lastFallbackStartProbeAt = 0;
  const FALLBACK_START_TIME_PROBE_INTERVAL_MS = 30000;

  function tryRequireFromRunner(specifier) {
    try { return require(specifier); } catch (_) {}
    const anchors = [];
    if (require.main && typeof require.main.filename === 'string') anchors.push(require.main.filename);
    anchors.push(path.join(path.dirname(process.execPath), '..', 'package.json'));
    anchors.push(path.join(path.dirname(process.execPath), 'resources', 'app', 'package.json'));
    anchors.push(path.join(process.cwd(), 'package.json'));
    for (let i = 0; i < anchors.length; i += 1) {
      try { return createRequire(anchors[i])(specifier); } catch (_) {}
    }
    return null;
  }

  function loadWindowsStartTimeProbe() {
    if (windowsStartTimeProbeLoaded) return windowsStartTimeProbe;
    windowsStartTimeProbeLoaded = true;
    if (process.platform !== 'win32') return null;
    try {
      const koffi = tryRequireFromRunner('koffi');
      if (koffi) {
        const kernel32 = koffi.load('kernel32.dll');
        const openProcess = kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)');
        const getProcessTimes = kernel32.func('int GetProcessTimes(uintptr_t, void *, void *, void *, void *)');
        const closeHandle = kernel32.func('int CloseHandle(uintptr_t)');
        windowsStartTimeProbe = function (pid) {
          if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 4294967295) return null;
          const handle = openProcess(0x1000, 0, pid);
          if (BigInt(handle) === 0n) return null;
          try {
            const creation = Buffer.alloc(8);
            const exit = Buffer.alloc(8);
            const kernel = Buffer.alloc(8);
            const user = Buffer.alloc(8);
            if (!getProcessTimes(handle, creation, exit, kernel, user)) return null;
            if (exit.readBigUInt64LE(0) !== 0n) return null;
            const filetime = creation.readBigUInt64LE(0);
            if (filetime <= 116444736000000000n) return null;
            const seconds = Number((filetime - 116444736000000000n + 5000000n) / 10000000n);
            return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
          } finally {
            closeHandle(handle);
          }
        };
        return windowsStartTimeProbe;
      }
    } catch (_) {}
    try {
      const addon = tryRequireFromRunner('napi-windows-process-start-time');
      if (addon && typeof addon.getProcessStartTime === 'function') {
        windowsStartTimeProbe = function (pid) {
          if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 4294967295) return null;
          const raw = addon.getProcessStartTime(pid);
          if (typeof raw !== 'string') return null;
          const match = /^win32:(\d+)$/.exec(raw);
          if (!match) return null;
          const ticks = BigInt(match[1]);
          if (ticks <= 621355968000000000n) return null;
          const seconds = Number((ticks - 621355968000000000n + 5000000n) / 10000000n);
          return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
        };
        return windowsStartTimeProbe;
      }
    } catch (_) {}
    return null;
  }

  function probeProcessStartTimeSec(pid) {
    const now = Date.now();
    try {
      if (process.platform === 'win32') {
        const nativeProbe = loadWindowsStartTimeProbe();
        if (nativeProbe) return nativeProbe(pid);
        const probe = spawnSync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          '[int64]((Get-Process -Id ' + pid + ').StartTime.ToUniversalTime() - [datetime]\'1970-01-01\').TotalSeconds',
        ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
        if (probe.error || probe.status !== 0) return null;
        const seconds = Number(String(probe.stdout || '').trim());
        return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
      }
      const probe = spawnSync('ps', ['-p', String(pid), '-o', 'etime='], { encoding: 'utf8', timeout: 5000 });
      if (probe.error || probe.status !== 0) return null;
      const elapsed = parseElapsedSeconds(probe.stdout);
      return elapsed === null ? null : Math.round(now / 1000 - elapsed);
    } catch (_) {
      return null;
    }
  }

  function parentInstanceAlive() {
    let alive = true;
    try { process.kill(config.parentPid, 0); } catch (error) { alive = error && error.code === 'EPERM'; }
    if (!alive) return false;
    if (typeof config.parentStartTimeSec !== 'number') return true;
    if (process.platform === 'win32' && !loadWindowsStartTimeProbe()) {
      const now = Date.now();
      if (lastFallbackStartProbeAt > 0 && now - lastFallbackStartProbeAt < FALLBACK_START_TIME_PROBE_INTERVAL_MS) {
        return true;
      }
      lastFallbackStartProbeAt = now;
    }
    const liveStart = probeProcessStartTimeSec(config.parentPid);
    if (liveStart === null) return true;
    return Math.abs(liveStart - config.parentStartTimeSec) <= 5;
  }

  if (config.interactiveOwner === 'extension' && Number.isFinite(config.parentPid)) {
    state.parentWatchdogTimer = setInterval(function () {
      if (!parentInstanceAlive()) {
        state.stopRequested = true;
        for (const task of tasks) requestStop(task);
        flushStatusNow();
      }
    }, 1000);
    if (state.parentWatchdogTimer && typeof state.parentWatchdogTimer.unref === 'function') state.parentWatchdogTimer.unref();
  }
  state.controlTimer = setInterval(pollControl, CONTROL_POLL_MS);
  if (state.controlTimer && typeof state.controlTimer.unref === 'function') state.controlTimer.unref();
  state.timeoutTimer = setTimeout(function () {
    state.timedOut = true;
    for (const task of tasks) requestStop(task);
    flushStatusNow();
  }, timeoutMs);
  if (state.timeoutTimer && typeof state.timeoutTimer.unref === 'function') state.timeoutTimer.unref();

  // Publishing a terminal status is a handover: the Host stops honouring stop
  // controls for this run and releases its proxy credential lease. Nothing this
  // runner owns may still be alive at that moment, so every terminal path goes
  // through these two helpers first — kill and disarm, then publish.
  function clearRunnerTimers() {
    if (state.statusTimer) clearTimeout(state.statusTimer);
    if (state.statusFlushImmediate) clearImmediate(state.statusFlushImmediate);
    if (state.controlTimer) clearInterval(state.controlTimer);
    if (state.heartbeatTimer) clearTimeout(state.heartbeatTimer);
    if (state.parentWatchdogTimer) clearInterval(state.parentWatchdogTimer);
    if (state.timeoutTimer) clearTimeout(state.timeoutTimer);
    if (state.transcriptFlushTimer) clearTimeout(state.transcriptFlushTimer);
    state.statusTimer = undefined;
    state.statusFlushImmediate = undefined;
    state.controlTimer = undefined;
    state.heartbeatTimer = undefined;
    state.parentWatchdogTimer = undefined;
    state.timeoutTimer = undefined;
    state.transcriptFlushTimer = undefined;
  }

  // Terminate every child this runner actually spawned, plus its process group.
  // A no-op on the normal path (settle() already dropped each handle); the
  // partial-failure paths are the ones that would otherwise leave a detached
  // child writing the workspace after the run reads as finished.
  function terminateOwnedChildren(reason) {
    for (const task of tasks) {
      if (task.hardKillTimer) {
        clearTimeout(task.hardKillTimer);
        task.hardKillTimer = undefined;
      }
      const child = task.child;
      if (!child) continue;
      terminateOwnedTree(child, 'SIGTERM');
      terminateOwnedTree(child, 'SIGKILL');
      task.child = undefined;
      task.stdin = undefined;
      task.inputClosed = true;
      task.pendingApprovals = [];
      if (task.status === 'running' || task.status === 'queued') {
        task.status = state.stopRequested || task.stopRequested ? 'stopped' : 'failed';
        task.error = task.error || reason;
        task.endedAt = Date.now();
      }
    }
  }

  function terminalResultPayload(stateName, extra) {
    const payload = {
      version: 1,
      runId: config.runId,
      taskId: config.taskId,
      state: stateName,
      completedAt: Date.now(),
      tasks: tasks.map(function (task) {
        return {
          childId: task.childId,
          stepId: task.stepId,
          sessionId: task.sessionId,
          agent: task.agent,
          status: task.status,
          output: task.output,
          resultReady: task.resultReady,
          outputTruncated: task.outputTruncated || undefined,
          error: task.error,
          usage: task.usage,
          usageSegments: task.usageSegments,
          toolUses: task.toolUses,
        };
      }),
    };
    if (extra) for (const key of Object.keys(extra)) payload[key] = extra[key];
    return payload;
  }

  // Last resort for an exit none of the terminal paths handled. Synchronous
  // work only. Node does NOT run 'exit' handlers when a default-disposition
  // signal kills the process, so this cannot be relied on for SIGTERM — the
  // explicit signal handlers below are what make that path real.
  process.on('exit', function () {
    flushTranscriptNow(state, true);
    for (const task of tasks) {
      if (task.child) terminateOwnedTree(task.child, 'SIGKILL');
    }
  });

  // An external stop signal. This runner holds the only real handles to its
  // children, and they were spawned into their own process groups, so nothing
  // outside this process can reap them: signalling the runner's group does not
  // reach them and a pid read from disk must never be signalled (see the file
  // header). Installing these listeners also overrides Node's default
  // disposition, which is what lets the kill + terminal publish run at all.
  let signalShutdownStarted = false;
  function shutdownFromSignal(signalName) {
    if (signalShutdownStarted) return;
    signalShutdownStarted = true;
    state.stopRequested = true;
    terminateOwnedChildren('Runner stopped by ' + signalName + ' before this child finished.');
    clearRunnerTimers();
    flushTranscriptNow(state, true);
    if (!state.terminal) {
      state.terminal = true;
      state.state = 'stopped';
      writeResultArtifact(terminalResultPayload('stopped', {
        error: 'Runner stopped by ' + signalName + '.',
      }));
      flushTerminalStatus();
    }
    process.exit(0);
  }
  process.on('SIGTERM', function () { shutdownFromSignal('SIGTERM'); });
  process.on('SIGINT', function () { shutdownFromSignal('SIGINT'); });

  pruneControlReceipts(true);
  flushStatusNow();
  runAll().then(function () {
    terminateOwnedChildren('Runner stopped this child before publishing its terminal status.');
    clearRunnerTimers();
    flushTranscriptNow(state, true);
    state.terminal = true;
    state.state = state.stopRequested
      ? 'stopped'
      : tasks.some(function (task) { return task.status === 'failed'; })
        ? 'failed'
        : tasks.some(function (task) { return task.status === 'stopped'; })
          ? 'stopped'
          : 'completed';
    writeResultArtifact(terminalResultPayload(state.state));
    flushTerminalStatus();
  }).catch(function (error) {
    // A parallel lane can reject (session dir staging, spawn) after sibling
    // lanes already launched. Publishing failed first would tell the Host the
    // run is over — stop controls ignored, proxy lease released — while those
    // detached children keep running against the workspace. Kill and disarm
    // before the handover, and report the killed children in the same status.
    terminateOwnedChildren('Runner failed before this child finished: ' + String(error));
    clearRunnerTimers();
    flushTranscriptNow(state, true);
    state.terminal = true;
    state.state = 'failed';
    writeResultArtifact(terminalResultPayload('failed', { error: String(error) }));
    flushTerminalStatus();
    fail(String(error));
  }).then(exitRunner, function (error) {
    fail('terminal publication failed: ' + String(error));
    exitRunner();
  });
}

// The terminal status is the handover, and nothing of this run is left to do
// once it is published. Exit explicitly instead of waiting for the event loop
// to drain: Desktop runs this file in an Electron utilityProcess, which does
// not end when its loop goes idle, so every finished run used to stay resident
// (~50 MB each) until Cindy quit. A Node fork (Host) would exit either way.
function exitRunner() {
  const exit = function () { process.exit(); };
  let pendingStderr = 0;
  try { pendingStderr = process.stderr.writableLength || 0; } catch (_) {}
  if (pendingStderr > 0) {
    // Let the last diagnostic line reach a piped stderr, bounded.
    process.stderr.once('drain', exit);
    setTimeout(exit, 1000);
    return;
  }
  exit();
}

try { main(); } catch (error) {
  fail(error && error.stack ? error.stack : String(error));
  exitRunner();
}
`;

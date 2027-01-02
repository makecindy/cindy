import { spawn } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { CINDY_SUBAGENT_RUNNER_SOURCE } from '../cindy-subagent-runner-source.js';
import { CONTROL_MARKER_KEY_FILENAME, createControlRequestMarker, isControlMarkerKey } from '../control-request-marker.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const CONTROL_BACKLOG_WAIT_MS = 90_000;
const CONTROL_BACKLOG_TEST_TIMEOUT_MS = 120_000;
import {
  controlPiSubagentRuns,
  isPiSubagentTerminal,
  stopPiSubagentRunsForAccountBoundary as stopForAccountBoundary,
  listPiSubagentRuns,
  readPiSubagentTranscriptPage,
  resumePiSubagentRun,
  stopAndRemovePiSubagentRuns,
} from '../pi-subagent-runs.js';

const roots: string[] = [];

async function launchRunnerWithNode(request: {
  runnerFile: string;
  configFile: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const child = spawn(process.execPath, [request.runnerFile, request.configFile], {
    cwd: request.cwd,
    env: request.env,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
}

let sharedRunnerFilePromise: Promise<string> | null = null;

function sharedRunnerFile(): Promise<string> {
  sharedRunnerFilePromise ??= (async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cindy-pi-runner-shared-'));
    const file = path.join(dir, 'runner.cjs');
    await writeFile(file, CINDY_SUBAGENT_RUNNER_SOURCE, { mode: 0o700 });
    await chmod(file, 0o700);
    return file;
  })();
  return sharedRunnerFilePromise;
}

function withoutControlMarker(text: string | undefined): string {
  return String(text ?? '').replace(/\n<<CINDY_CONTROL_REQUEST_ID:[0-9a-f-]{36}:[0-9a-f]{16}>>$/, '');
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

async function projectedContents(root: string, runId: string): Promise<string[]> {
  const page = await readPiSubagentTranscriptPage(root, runId, { limit: 200 });
  return page.entries.map((entry) => entry.content);
}

async function readCommandsIfPresent(
  file: string,
): Promise<Array<{ type?: string; message?: string; id?: string; value?: string }> | null> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  return trimmed.split('\n').map((line) => JSON.parse(line) as { type?: string; message?: string; id?: string; value?: string });
}

async function publishControlsAtomically(
  runDir: string,
  controls: Array<Record<string, unknown>>,
): Promise<void> {
  const controlsDir = path.join(runDir, 'controls');
  const stagingDir = path.join(runDir, `controls-staging-${randomUUID()}`);
  const retiredDir = path.join(runDir, `controls-retired-${randomUUID()}`);
  await mkdir(stagingDir, { recursive: true });
  for (const control of controls) {
    const requestId = randomUUID();
    await writeFile(
      path.join(stagingDir, `${requestId}.json`),
      `${JSON.stringify({ version: 1, requestId, ...control })}\n`,
      { mode: 0o600 },
    );
  }
  await rename(controlsDir, retiredDir);
  await rename(stagingDir, controlsDir);
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-pi-runner-'));
  roots.push(root);
  return root;
}

async function waitFor<T>(
  read: () => Promise<T | null>,
  timeoutMs = 30_000,
  what: string | (() => string) = 'runner state',
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== null) return value;
    if (Date.now() >= deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for ${typeof what === 'function' ? what() : what}\n${await activeFixtureDiagnostics()}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const activeFixtures: Array<{ runDir: string; stderr: () => string }> = [];

async function activeFixtureDiagnostics(): Promise<string> {
  if (activeFixtures.length === 0) return '(no live runner fixture)';
  const blocks = await Promise.all(activeFixtures.map(async (fixture, index) => {
    const parts = [`fixture[${index}] runDir=${fixture.runDir}`];
    try {
      parts.push(`  status.json: ${await readFile(path.join(fixture.runDir, 'status.json'), 'utf8')}`);
    } catch (error) {
      parts.push(`  status.json unreadable: ${String(error)}`);
    }
    const stderr = fixture.stderr().trim();
    parts.push(stderr ? `  runner stderr: ${stderr.slice(-4000)}` : '  runner stderr: (empty)');
    return parts.join('\n');
  }));
  return blocks.join('\n');
}

async function waitForClose(child: ReturnType<typeof spawn>, stderr: () => string): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    if (child.exitCode === 0) return;
    throw new Error(stderr());
  }
  await new Promise<void>((resolve, reject) => {
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error(stderr())));
  });
}

async function makeFixture(options: {
  hang?: boolean;
  tasks?: number;
  concurrency?: number;
  timeoutMs?: number;
  outputText?: string;
  chain?: boolean;
  approval?: boolean;
  cacheQueries?: boolean;
  thinkingChange?: { level: string } | { thinkingLevel: string };
  approvalIds?: string[];
  approvalMethod?: 'confirm' | 'input';
  approvalPayload?: Record<string, unknown>;
  approvalTitle?: string;
  modelError?: boolean;
  windowOverflow?: boolean;
  windowOverflowBudget?: boolean;
  retryThenSucceed?: boolean;
  retryThenHang?: boolean;
  outputThenHang?: boolean;
  commentaryThenHang?: boolean;
  hangOnMessage?: string;
  holdExitAfterInputEnd?: boolean;
  runtimeOwnerId?: string;
  poisonSessionDirIndex?: number;
  surviveStdinEnd?: boolean;
  ignoreStopControl?: boolean;
  failChildTermination?: boolean;
  transientControlReadFailures?: number;
  guestIsolation?: boolean;
  gateFinishOnPidCount?: number;
  poisonResultPath?: boolean;
  profilePrompt?: string;
  proxySessionAuth?: boolean;
  keepEventLoopAlive?: boolean;
  echoSteer?: boolean;
  legacyBridge?: boolean;
  bridgeFileMissing?: boolean;
  taskText?: string;
  exitBeforeReading?: { code: number; stderr: string };
  instrumentFs?: boolean;
  transcriptWriteFault?: 'partial' | 'zero' | 'open' | 'control' | 'partial-control' | 'idle-result';
  burstToolWaves?: { waves: number; perWave: number; intervalMs: number; toolNamePrefix?: string };
  toolLifecycleBurst?: number;
  sigtermBufferedBurst?: number;
  maxTranscriptBytesOverride?: number;
  heartbeatMsOverride?: number;
} = {}) {
  const root = await tempRoot();
  const runId = randomUUID();
  const runDir = path.join(root, runId);
  const sessions = path.join(runDir, 'sessions');
  const childConfigHome = path.join(runDir, 'pi-home');
  await mkdir(sessions, { recursive: true });
  await mkdir(childConfigHome, { recursive: true });
  await writeFile(path.join(childConfigHome, 'models.json'), '{"providers":{}}\n');
  const needsCustomRunner = Boolean(
    options.ignoreStopControl
    || options.failChildTermination
    || options.transientControlReadFailures
    || options.instrumentFs
    || options.maxTranscriptBytesOverride !== undefined
    || options.heartbeatMsOverride !== undefined,
  );
  const runnerFile = needsCustomRunner
    ? path.join(runDir, 'runner.cjs')
    : await sharedRunnerFile();
  const fakePiFile = path.join(root, 'fake-pi.cjs');
  const bridgeFile = path.join(runDir, 'cindy-bridge.ts');
  const permissionFile = path.join(runDir, 'permission.json');
  const argsFile = path.join(root, 'args.jsonl');
  const promptsFile = path.join(root, 'prompts.jsonl');
  const commandsFile = path.join(root, 'commands.jsonl');
  const stdinEndedFile = path.join(root, 'stdin-ended');
  const exitReleaseFile = path.join(root, 'release-exit');
  const tokensFile = path.join(root, 'tokens.jsonl');
  const pidsFile = path.join(root, 'child-pids.jsonl');
  const fsMetricsFile = path.join(root, 'fs-metrics.jsonl');
  const burstAckFile = path.join(root, 'burst-ack');
  const poisonedSessionDir = path.join(root, 'poisoned-session-dir');
  if (needsCustomRunner && !options.ignoreStopControl) {
    let source = CINDY_SUBAGENT_RUNNER_SOURCE;
    if (options.maxTranscriptBytesOverride !== undefined) {
      source = source.replace(
        /const MAX_TRANSCRIPT_BYTES = [^;]+;/,
        `const MAX_TRANSCRIPT_BYTES = ${options.maxTranscriptBytesOverride};`,
      );
    }
    if (options.heartbeatMsOverride !== undefined) {
      source = source.replace(
        /const HEARTBEAT_MS = \d+;/,
        `const HEARTBEAT_MS = ${options.heartbeatMsOverride};`,
      );
    }
    let preamble = '';
    if (options.failChildTermination) {
      preamble += `
const cp = require('node:child_process');
const originalSpawn = cp.spawn;
cp.spawn = function (...args) {
  const child = originalSpawn(...args);
  child.kill = function () { return false; };
  return child;
};
const originalKill = process.kill.bind(process);
process.kill = function (pid, signal) {
  if (pid < 0) throw Object.assign(new Error('injected EPERM'), { code: 'EPERM' });
  return originalKill(pid, signal);
};
`;
    }
    if (options.transientControlReadFailures) {
      preamble += `
const injectedFs = require('node:fs');
const injectedPath = require('node:path');
const originalReadFileSync = injectedFs.readFileSync.bind(injectedFs);
let remainingControlReadFailures = ${options.transientControlReadFailures};
injectedFs.readFileSync = function (file, ...rest) {
  if (remainingControlReadFailures > 0
      && typeof file === 'string'
      && injectedPath.basename(injectedPath.dirname(file)) === 'controls') {
    remainingControlReadFailures -= 1;
    throw Object.assign(new Error('EBUSY: simulated prolonged control lock'), { code: 'EBUSY' });
  }
  return originalReadFileSync(file, ...rest);
};
`;
    }
    if (options.instrumentFs) {
      preamble += `
(() => {
  const r = require('node:fs');
  const mf = process.env.CINDY_TEST_FS_METRICS;
  if (!mf) return;
  const oOpen = r.openSync.bind(r), oWrite = r.writeSync.bind(r), oWFile = r.writeFileSync.bind(r);
  const oAppend = r.appendFileSync.bind(r), oFsync = r.fsyncSync.bind(r), oRename = r.renameSync.bind(r), oClose = r.closeSync.bind(r);
  const fds = new Map();
  const log = (entry) => oAppend(mf, JSON.stringify(entry) + '\\n', 'utf8');
  let failedResultWrites = 0;
  let failedControlWrites = 0;
  let fault = ${JSON.stringify(options.transcriptWriteFault ?? '')};
  r.openSync = function (t, ...a) {
    const p = String(t);
    if (p.endsWith('transcript.jsonl') && fault === 'open') {
      fault = '';
      log({ op: 'fault_open' });
      throw Object.assign(new Error('open failed'), { code: 'EIO' });
    }
    const fd = oOpen(t, ...a);
    fds.set(fd, p);
    if (p.endsWith('transcript.jsonl')) log({ op: 'transcript_open', target: p });
    return fd;
  };
  r.writeSync = function (fd, ...a) {
    const p = fds.get(fd);
    if (!p || !p.endsWith('transcript.jsonl')) return oWrite(fd, ...a);
    log({ op: 'transcript_write', target: p });
    if (fault === 'idle-result' && a[0].includes('tool_execution_end') && failedResultWrites++ < 2) {
      log({ op: 'fault_result' });
      throw Object.assign(new Error('tool result unavailable'), { code: 'EIO' });
    }
    if (fault === 'partial-control' && a[0].includes('cindy.subagent.control')) {
      const [buffer, offset] = a;
      fault = 'control';
      log({ op: 'started_control' });
      return oWrite(fd, buffer, offset, buffer.indexOf('cindy.subagent.control') + 1 - offset);
    }
    if (fault === 'control' && a[0].includes('cindy.subagent.control') && failedControlWrites++ < 2) {
      log({ op: 'fault_control' });
      throw Object.assign(new Error('transcript unavailable'), { code: 'EIO' });
    }
    if (fault === 'zero') {
      fault = '';
      log({ op: 'fault_zero' });
      return 0;
    }
    if (fault === 'partial') {
      const [buffer, offset, length] = a;
      const split = buffer.subarray(offset, offset + length).findIndex(byte => byte >= 0xc0);
      if (split >= 0) {
        fault = 'eio';
        return oWrite(fd, buffer, offset, split + 1);
      }
    } else if (fault === 'eio') {
      fault = '';
      log({ op: 'fault_partial' });
      throw Object.assign(new Error('write failed'), { code: 'EIO' });
    }
    return oWrite(fd, ...a);
  };
  r.writeFileSync = function (t, d, ...a) {
    const bytes = typeof d === 'string' ? Buffer.byteLength(d, 'utf8') : Buffer.isBuffer(d) ? d.byteLength : 0;
    if (typeof t === 'string' && t.endsWith('heartbeat.json')) log({ op: 'heartbeat_write', target: t, bytes });
    else if (typeof t === 'number' && (fds.get(t) || '').includes('status.json.tmp-')) log({ op: 'status_bytes', target: fds.get(t), bytes });
    return oWFile(t, d, ...a);
  };
  r.appendFileSync = function (t, ...a) { const p = String(t); if (p.endsWith('transcript.jsonl')) log({ op: 'transcript_append', target: p }); return oAppend(t, ...a); };
  r.fsyncSync = function (fd) { log({ op: 'fsync', target: fds.get(fd) || null }); return oFsync(fd); };
  r.renameSync = function (f, t) { log({ op: 'rename', from: String(f), to: String(t) }); return oRename(f, t); };
  r.closeSync = function (fd) { const p = fds.get(fd); if (p && p.endsWith('transcript.jsonl')) log({ op: 'transcript_close', target: p }); fds.delete(fd); return oClose(fd); };
})();
`;
    }
    await writeFile(runnerFile, preamble + source, { mode: 0o700 });
    await chmod(runnerFile, 0o700);
  }
  if (options.ignoreStopControl) {
    await writeFile(runnerFile, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const config = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
function publish() {
  const now = Date.now();
  fs.writeFileSync(path.join(config.runDir, 'status.json'), JSON.stringify({
    version: 1,
    runId: config.runId,
    taskId: config.taskId,
    parentSessionId: config.parentSessionId,
    runtimeOwnerId: config.runtimeOwnerId,
    runnerInstanceId: 'wedged-runner',
    runnerPid: process.pid,
    runnerScript: process.argv[1],
    state: 'running',
    startedAt: now,
    updatedAt: now,
    tasks: config.tasks.map((task) => ({
      childId: task.childId, sessionId: task.sessionId, agent: task.agent, status: 'running',
    })),
  }) + '\\n');
}
publish();
setInterval(publish, 1000);
setTimeout(() => process.exit(0), 60000).unref();
`, { mode: 0o700 });
    await chmod(runnerFile, 0o700);
  }
  if (!options.bridgeFileMissing) {
    await writeFile(bridgeFile, options.legacyBridge
      ? 'export default function () {}\n'
      : 'export default function () {}\nconst controlRequestMarker = { token: "CINDY_CONTROL_REQUEST_ID" };\n');
  }
  await writeFile(permissionFile, '{"mode":"ask"}\n');
  const fixtureOutput = JSON.stringify(options.outputText ?? 'fixture result');
  const approvalMethod = options.approvalMethod ?? 'confirm';
  const approvalIds = options.approvalIds ?? (options.approval ? ['approval-1'] : []);
  const fixtureLifecycle = options.commentaryThenHang
    ? `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse', content: [{ type: 'text', text: 'Inspecting the files now' }, { type: 'toolCall', id: 'inspect', name: 'read', arguments: { path: 'a.txt' } }] } }) + '\\n');`
    : options.transcriptWriteFault === 'idle-result'
    ? `const statusPath = path.join(subagentRunDir, 'status.json');
      const finishFirstTool = () => {
        if (JSON.parse(fs.readFileSync(statusPath, 'utf8')).tasks[0]?.toolUses !== 2) return;
        fs.unwatchFile(statusPath, finishFirstTool);
        process.stdout.write(JSON.stringify({
          type: 'tool_execution_end', toolName: 'burst-tool-1',
          result: { content: [{ type: 'text', text: 'first result' }] },
        }) + '\\n');
      };
      fs.watchFile(statusPath, { interval: 50 }, finishFirstTool);
      finishFirstTool();`
    : options.outputThenHang
    ? `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: ${fixtureOutput} }], usage: { input: 3, output: 2, cost: { total: 0.01 } } } }) + '\\n');`
    : options.hang
      ? ''
    : options.windowOverflow
      ? `process.stdout.write(JSON.stringify({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'cindy:request-window', statusText: 'overflow' }) + '\\n');
      ${options.windowOverflowBudget ? `process.stdout.write(JSON.stringify({ type: 'extension_ui_request', method: 'setStatus', statusKey: 'cindy:request-window', statusText: 'budget:300000:272000:4096' }) + '\\n');` : ''}
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: 'partial' }] } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');`
    : options.modelError
      ? `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'socket closed before response', usage: { input: 0, output: 0 } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');`
      : options.retryThenSucceed || options.retryThenHang
        ? `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'temporary socket failure', usage: { input: 1, output: 0 } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 0, errorMessage: 'temporary socket failure' }) + '\\n');
      ${options.retryThenHang ? '' : `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: ${fixtureOutput} }], usage: { input: 3, output: 2, cost: { total: 0.01 } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');`}`
        : `process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: ${fixtureOutput} }], usage: { input: 3, output: 2, cost: { total: 0.01 } } } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');`;
  await writeFile(fakePiFile, `
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createHmac } = require('node:crypto');
const createControlRequestMarker = ${createControlRequestMarker.toString()};
const isControlMarkerKey = ${isControlMarkerKey.toString()};
let controlMarkerKey;
const controlRequestMarker = createControlRequestMarker({
  key: () => {
    if (!controlMarkerKey) {
      try {
        controlMarkerKey = isControlMarkerKey(fs.readFileSync(path.join(process.env.CINDY_PI_SUBAGENT_RUN_DIR, ${JSON.stringify(CONTROL_MARKER_KEY_FILENAME)}), 'utf8').trim());
      } catch (_) {}
    }
    return controlMarkerKey;
  },
  sign: (key, requestId) => createHmac('sha256', key).update(requestId).digest('hex').slice(0, 16),
});
if (!process.env.PI_CODING_AGENT_DIR || !fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR, 'models.json'))) {
  process.exit(9);
}
${options.exitBeforeReading
    ? `fs.writeSync(2, ${JSON.stringify(options.exitBeforeReading.stderr)});\nprocess.exit(${options.exitBeforeReading.code});`
    : ''}
if (process.env.CINDY_PI_TASK_SYSTEM_PROMPT_FILE) process.exit(14);
if (Object.keys(process.env).some((key) => key.startsWith('CINDY_PI_REMOTE_MCP_SECRET_'))) {
  process.exit(10);
}
if (Object.keys(process.env).some((key) =>
  key.startsWith('CINDY_PI_SUBAGENT_') && key !== 'CINDY_PI_SUBAGENT_RUN_DIR')) {
  process.exit(11);
}
if (!process.env.PI_CODING_AGENT_DIR ||
    process.env.CINDY_PI_BASH_PACKAGE_HOME !== path.posix.join(process.env.PI_CODING_AGENT_DIR, 'bash-package-home')) {
  process.exit(13);
}
const subagentRunDir = process.env.CINDY_PI_SUBAGENT_RUN_DIR;
// A resumed run may reach this same fixture root through a directory link when
// the host-side test models two Cindy instances. Compare filesystem identity,
// not the spelling of the path: a Windows junction keeps the alias in the env
// value even though it points at this exact directory.
let canonicalSubagentRoot = null;
try {
  canonicalSubagentRoot = subagentRunDir ? fs.realpathSync(path.dirname(subagentRunDir)) : null;
} catch (_) { /* rejected by the validation below */ }
if (!subagentRunDir || canonicalSubagentRoot !== fs.realpathSync(${JSON.stringify(root)}) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(path.basename(subagentRunDir))) {
  process.exit(12);
}
fs.appendFileSync(process.env.CINDY_TEST_PI_ARGS, JSON.stringify(process.argv.slice(2)) + '\\n');
if (process.env.CINDY_TEST_PI_PIDS) {
  fs.appendFileSync(process.env.CINDY_TEST_PI_PIDS, String(process.pid) + '\\n');
}
${options.surviveStdinEnd
    ? "process.stdout.on('error', () => {});\nprocess.stderr.on('error', () => {});"
    : ''}
if (process.env.CINDY_TEST_PI_TOKENS) {
  fs.appendFileSync(process.env.CINDY_TEST_PI_TOKENS, JSON.stringify(process.env.CINDY_PI_SESSION_TOKEN || null) + '\\n');
}
// Block this child's turn until \`count\` children have recorded their pid.
// Synchronous on purpose: this process has nothing else to do, and the caller
// needs the guarantee *before* it answers the prompt. Bounded so a sibling that
// never starts turns into the case's own readable assertion failure instead of
// a hang.
function waitForPidCount(count) {
  const deadline = Date.now() + 20000;
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    let seen = 0;
    try {
      seen = fs.readFileSync(process.env.CINDY_TEST_PI_PIDS, 'utf8').split('\\n').filter(Boolean).length;
    } catch (_) { /* not created yet */ }
    if (seen >= count || Date.now() >= deadline) return;
    Atomics.wait(sleeper, 0, 0, 20);
  }
}
let buffer = '';
const expectedApprovals = ${JSON.stringify(approvalIds)};
const answeredApprovals = new Set();
let allowedApprovals = 0;
${options.cacheQueries ? `let cacheQueryStage = 0;
function cacheQuery(kind) {
  const message = { role: 'user', content: [{ type: 'text', text: kind }], timestamp: 123 };
  const key = require('node:crypto').createHash('sha256').update(JSON.stringify(message)).digest('hex');
  const emit = event => process.stdout.write(JSON.stringify(event) + '\\n');
  emit({ type: 'queue_update', steering: kind === 'steer' ? [kind] : [], followUp: kind === 'followUp' ? [kind] : [] });
  emit({ type: 'queue_update', steering: [], followUp: [] });
  emit({ type: 'message_start', message });
  emit({ type: 'extension_ui_request', id: 'cache-query', method: 'input', title: 'cindy:cache-input', placeholder: JSON.stringify({ key, direct: false }) });
}` : ''}
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\\n');
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const command = JSON.parse(line);
    fs.appendFileSync(process.env.CINDY_TEST_PI_COMMANDS, JSON.stringify(command) + '\\n');
    ${options.echoSteer ? `if (command.type === 'steer' || command.type === 'follow_up') {
      const messageWithMarker = { role: 'user', content: [{ type: 'text', text: command.message }], timestamp: 123 };
      process.stdout.write(JSON.stringify({ type: 'message_start', message: messageWithMarker }) + '\\n');
      const finalizedEchoMessage = controlRequestMarker.finalizeEchoMessage(messageWithMarker) || messageWithMarker;
      process.stdout.write(JSON.stringify({ type: 'message_end', message: finalizedEchoMessage }) + '\\n');
      const eventAfterEcho = { type: 'tool_execution_start', toolName: 'read', toolCallId: 'echo-signal' };
      process.stdout.write(JSON.stringify(eventAfterEcho) + '\\n');
    }` : ''}
    if (command.type === 'get_state') {
      process.stdout.write(JSON.stringify({
        type: 'response', id: command.id, command: 'get_state', success: true,
        data: { thinkingLevel: 'low', systemPrompt: 'PRIVATE_STATE_FIXTURE' },
      }) + '\\n');
      const change = ${JSON.stringify(options.thinkingChange ?? null)};
      if (change) process.stdout.write(JSON.stringify({ type: 'thinking_level_changed', ...change }) + '\\n');
    }
    if (command.type === 'prompt') {
      fs.appendFileSync(process.env.CINDY_TEST_PI_PROMPTS, JSON.stringify(command.message) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'response', command: 'prompt', success: true }) + '\\n');
      ${options.cacheQueries ? `cacheQuery('steer'); continue;` : ''}
      ${options.burstToolWaves
    ? `const burst = ${JSON.stringify(options.burstToolWaves)};
      let emitted = 0;
      const emitWave = () => {
        for (let i = 0; i < burst.perWave; i += 1) {
          emitted += 1;
          process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: ${JSON.stringify(options.burstToolWaves.toolNamePrefix ?? 'burst-tool-')} + emitted }) + '\\n');
        }
      };
      if (burst.intervalMs <= 0) {
        for (let w = 0; w < burst.waves; w += 1) emitWave();
        ${fixtureLifecycle}
      } else {
        let wave = 0;
        const timer = setInterval(() => {
          emitWave();
          wave += 1;
          if (wave >= burst.waves) {
            clearInterval(timer);
            ${fixtureLifecycle}
          }
        }, burst.intervalMs);
      }`
    : options.toolLifecycleBurst
    ? `const lifecycleRequests = [];
      for (let i = 1; i <= ${options.toolLifecycleBurst}; i += 1) {
        lifecycleRequests.push(JSON.stringify({
          type: 'extension_ui_request', id: 'lifecycle-' + i, method: 'input',
          title: 'cindy:tool-lifecycle',
          placeholder: JSON.stringify({ phase: 'call', toolName: 'read', toolCallId: 'call-' + i, input: { path: 'file-' + i + '.txt' } }),
        }) + '\\n');
      }
      process.stdout.write(lifecycleRequests.join(''));`
    : approvalIds.length > 0
    ? `for (const id of expectedApprovals) {
        process.stdout.write(JSON.stringify({ type: 'extension_ui_request', id, method: ${JSON.stringify(approvalMethod)}, title: ${JSON.stringify(options.approvalTitle ?? 'cindy:permission')}, ${approvalMethod === 'input' ? 'placeholder' : 'message'}: ${JSON.stringify(JSON.stringify(options.approvalPayload ?? { toolName: 'write', input: { path: 'a.txt' } }))} }) + '\\n');
      }`
    : `${options.hangOnMessage ? `if (command.message !== ${JSON.stringify(options.hangOnMessage)}) {` : ''}
      ${options.gateFinishOnPidCount ? `waitForPidCount(${options.gateFinishOnPidCount});` : ''}
      process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'read' }) + '\\n');
      ${fixtureLifecycle}
      ${options.hangOnMessage ? '}' : ''}`}
    }
    ${options.sigtermBufferedBurst ? `if (command.type === 'steer') {
      for (let i = 1; i <= ${options.sigtermBufferedBurst}; i += 1) {
        process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'sigterm-burst-' + i }) + '\\n');
      }
      process.stdout.write(JSON.stringify({
        type: 'extension_ui_request', id: 'sigterm-burst-ack', method: 'input', title: 'cindy:cache-input', placeholder: '{}',
      }) + '\\n');
    }
    if (command.type === 'extension_ui_response' && command.id === 'sigterm-burst-ack') {
      if (process.env.CINDY_TEST_PI_BURST_ACK) fs.writeFileSync(process.env.CINDY_TEST_PI_BURST_ACK, '1');
    }` : ''}
    ${options.cacheQueries ? `if (command.type === 'extension_ui_response' && command.id === 'cache-query') {
      const receipt = JSON.parse(command.value);
      if (receipt.followUp !== (cacheQueryStage === 1)) process.exit(14);
      cacheQueryStage++;
      if (cacheQueryStage === 1) cacheQuery('followUp');
      else { ${fixtureLifecycle} }
    }` : ''}
    if (command.type === 'extension_ui_response' && expectedApprovals.includes(command.id)) {
      answeredApprovals.add(command.id);
      if (command.confirmed || command.value === 'allow') allowedApprovals += 1;
      if (answeredApprovals.size === expectedApprovals.length) {
        if (allowedApprovals === expectedApprovals.length) {
          process.stdout.write(JSON.stringify({ type: 'tool_execution_start', toolName: 'write' }) + '\\n');
          process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: ${fixtureOutput} }], usage: { input: 3, output: 2, cost: { total: 0.01 } } } }) + '\\n');
        }
        process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      }
    }
  }
});
process.stdin.on('end', () => {
  if (process.env.CINDY_TEST_PI_STDIN_ENDED) {
    fs.writeFileSync(process.env.CINDY_TEST_PI_STDIN_ENDED, '1');
  }
  ${options.holdExitAfterInputEnd
    ? `const releaseExit = () => {
      if (!process.env.CINDY_TEST_PI_EXIT_RELEASE || !fs.existsSync(process.env.CINDY_TEST_PI_EXIT_RELEASE)) return;
      clearInterval(releaseExitInterval);
      process.exit(0);
    };
    const releaseExitInterval = setInterval(releaseExit, 10);
    releaseExit();`
    : options.surviveStdinEnd
      ? 'setInterval(() => {}, 1000);'
      : 'process.exit(0);'}
});
`, { mode: 0o700 });
  await chmod(fakePiFile, 0o700);
  const count = options.tasks ?? 1;
  const config = {
    version: 1,
    runId,
    taskId: 'tool-fixture',
    parentSessionId: path.basename(root),
    ...(options.runtimeOwnerId ? { runtimeOwnerId: options.runtimeOwnerId } : {}),
    ...(options.guestIsolation ? { guestIsolation: true } : {}),
    runDir,
    cwd: root,
    binary: process.execPath,
    binaryPrefixArgs: [fakePiFile],
    childConfigHome,
    bridgeExtension: bridgeFile,
    permissionFile,
    depth: 1,
    mode: options.chain ? 'chain' : count > 1 ? 'parallel' : 'single',
    context: 'fresh',
    title: 'fixture',
    description: 'runner fixture',
    concurrency: options.concurrency ?? 4,
    timeoutMs: options.timeoutMs ?? 10_000,
    tasks: Array.from({ length: count }, (_, index) => ({
      childId: `${runId}-${index + 1}`,
      stepId: `step-${index + 1}`,
      dependsOn: options.chain && index > 0 ? [`step-${index}`] : [],
      sessionId: `${runId}-${index + 1}`,
      sessionDir: options.poisonSessionDirIndex === index ? poisonedSessionDir : sessions,
      agent: 'scout',
      title: `scout ${index + 1}`,
      task: options.taskText ?? `task ${index + 1}`,
      tools: 'read,grep,find,ls',
      profilePrompt: options.profilePrompt ?? 'fixture prompt',
      provider: 'fixture',
      ...(options.proxySessionAuth ? { proxySessionAuth: true } : {}),
      model: 'fixture-model',
      thinking: 'high',
      cwd: root,
    })),
  };
  const configPath = path.join(runDir, 'config.json');
  await writeFile(configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
  if (options.poisonSessionDirIndex !== undefined) {
    await writeFile(poisonedSessionDir, 'not a directory\n', { mode: 0o600 });
  }
  if (options.poisonResultPath) await mkdir(path.join(runDir, 'result.json'), { recursive: true });
  const preload: string[] = [];
  if (options.keepEventLoopAlive) {
    const keepAliveFile = path.join(root, 'keep-event-loop-alive.cjs');
    await writeFile(keepAliveFile, 'setInterval(() => {}, 60_000);\n');
    preload.push('--require', keepAliveFile);
  }
  const child = spawn(process.execPath, [...preload, runnerFile, configPath], {
    cwd: root,
    env: {
      ...process.env,
      CINDY_TEST_PI_PIDS: pidsFile,
      CINDY_TEST_PI_ARGS: argsFile,
      CINDY_TEST_PI_PROMPTS: promptsFile,
      CINDY_TEST_PI_COMMANDS: commandsFile,
      CINDY_TEST_PI_STDIN_ENDED: stdinEndedFile,
      CINDY_TEST_PI_EXIT_RELEASE: exitReleaseFile,
      CINDY_TEST_PI_TOKENS: tokensFile,
      CINDY_TEST_FS_METRICS: fsMetricsFile,
      CINDY_TEST_PI_BURST_ACK: burstAckFile,
      CINDY_PI_SESSION_TOKEN: 'parent-session-token-must-not-reach-direct-child',
      CINDY_PI_REMOTE_MCP_SECRET_FIXTURE: 'must-not-reach-child',
      CINDY_PI_TASK_SYSTEM_PROMPT_FILE: path.join(root, 'parent-task-system-prompt.md'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const fixture = {
    root, runId, runDir, runnerFile, argsFile, promptsFile, commandsFile, stdinEndedFile, exitReleaseFile,
    tokensFile, pidsFile, fsMetricsFile, burstAckFile,
    child, stderr: () => stderr,
  };
  activeFixtures.push(fixture);
  return fixture;
}

afterEach(async () => {
  activeFixtures.splice(0);
  await Promise.all(roots.splice(0).map((root) => rm(root, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  })));
});

describe('Cindy durable PI Subagent runner', () => {
  describe('result artifact failures', () => {
    it('publishes the real terminal state when the result artifact cannot be written', async () => {
      const fixture = await makeFixture({ poisonResultPath: true });

      const completed = await waitFor(
        async () => {
          const [run] = await listPiSubagentRuns(fixture.root);
          return run?.state === 'completed' ? run : null;
        },
        undefined,
        'the run to publish completed despite the unwritable result artifact',
      );
      expect(completed.tasks[0]).toMatchObject({ status: 'completed', output: 'fixture result' });
      expect(completed.resultPath).toBeUndefined();
      await waitFor(
        async () => (/result artifact write failed/.test(fixture.stderr()) ? true : null),
        undefined,
        'the runner to report the artifact failure on stderr',
      );
    });

    it('still advertises the artifact on the normal path', async () => {
      const fixture = await makeFixture();
      const completed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      });
      expect(completed.resultPath).toBe(path.join(fixture.runDir, 'result.json'));
      expect(JSON.parse(await readFile(completed.resultPath!, 'utf8'))).toMatchObject({
        state: 'completed',
      });
      await waitForClose(fixture.child, fixture.stderr);
    });
  });

  it('recovers account teardown from a real terminal receipt after status corruption', async () => {
    const fixture = await makeFixture();
    await waitForClose(fixture.child, fixture.stderr);
    const files = ['result.json', 'transcript.jsonl', 'config.json'];
    const before = await Promise.all(files.map(file => readFile(path.join(fixture.runDir, file))));
    await writeFile(path.join(fixture.runDir, 'status.json'), Buffer.alloc(72_506));
    await waitFor(async () => await stopForAccountBoundary(fixture.root, { timeoutMs: 0 }) ? true : null,
      undefined, 'the independent process inventory to confirm the completed runner exited');
    expect(await Promise.all(files.map(file => readFile(path.join(fixture.runDir, file)))))
      .toEqual(before);
  });

  it('keeps a real terminal receipt in scope while its native session is still running', async () => {
    const fixture = await makeFixture();
    await waitForClose(fixture.child, fixture.stderr);
    const config = JSON.parse(await readFile(path.join(fixture.runDir, 'config.json'), 'utf8'));
    await writeFile(path.join(fixture.runDir, 'status.json'), Buffer.alloc(72_506));
    const child = spawn(process.execPath, [
      '-e', 'process.stdin.resume(); process.stdout.write("ready");',
      '--', '--session-id', config.tasks[0].sessionId,
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr += data.toString(); });
    try {
      await new Promise<void>((resolve, reject) => {
        child.stdout.once('data', () => resolve());
        child.once('error', reject);
        child.once('exit', () => reject(new Error('session fixture exited before ready: ' + stderr)));
      });
      await expect(stopForAccountBoundary(fixture.root, { timeoutMs: 0 })).resolves.toBe(false);
    } finally {
      const closed = waitForClose(child, () => stderr);
      child.stdin.end();
      await closed;
    }
    await expect(stopForAccountBoundary(fixture.root, { timeoutMs: 0 })).resolves.toBe(true);
  });

  it.skipIf(process.platform === 'win32')('refuses a real signal receipt until the orphan child has exited', async () => {
    const fixture = await makeFixture({ hang: true, surviveStdinEnd: true, failChildTermination: true });
    const childPid = await waitFor(async () => {
      const content = await readFile(fixture.pidsFile, 'utf8').catch(() => '');
      const pid = Number(content.trim().split('\n')[0]);
      return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    });
    try {
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'running' && run.tasks[0]?.toolUses === 1 ? true : null;
      }, undefined, 'the runner to receive the hanging child startup output');
      fixture.child.kill('SIGTERM');
      await waitForClose(fixture.child, fixture.stderr);
      await waitFor(async () => readFile(fixture.stdinEndedFile, 'utf8').catch(() => null),
        undefined, 'the orphan to observe stdin closing and remain alive');
      const receipt = JSON.parse(await readFile(path.join(fixture.runDir, 'result.json'), 'utf8'));
      expect(receipt.state).toBe('stopped');
      expect(receipt.tasks[0].status).toBe('stopped');
      expect(process.kill(childPid, 0)).toBe(true);
      await writeFile(path.join(fixture.runDir, 'status.json'), Buffer.alloc(72_506));
      await expect(stopForAccountBoundary(fixture.root, { timeoutMs: 0 })).resolves.toBe(false);
      expect(process.kill(childPid, 0)).toBe(true);
    } finally {
      try { process.kill(childPid, 'SIGKILL'); } catch { }
    }
    await waitFor(async () => await stopForAccountBoundary(fixture.root, { timeoutMs: 0 }) ? true : null,
      undefined, 'the independent process inventory to confirm the orphan exited');
  });

  it('fails a task closed when its profile prompt exceeds the spawn argv budget', async () => {
    const fixture = await makeFixture({
      profilePrompt: 'profile prompt. '.repeat(process.platform === 'win32' ? 3000 : 9000),
    });
    const failed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'failed' ? run : null;
    });
    expect(failed.tasks[0]?.status).toBe('failed');
    expect(failed.tasks[0]?.error).toMatch(/spawn budget/i);
    expect(await readCommandsIfPresent(fixture.commandsFile)).toBeNull();
  });

  it('measures argv in characters on Windows and in UTF-8 bytes on POSIX', async () => {
    const oversized = await makeFixture({
      profilePrompt: '中文提示词'.repeat(9000),
    });
    const failed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(oversized.root);
      return run?.state === 'failed' ? run : null;
    });
    expect(failed.tasks[0]?.error).toMatch(/spawn budget/i);
    expect(await readCommandsIfPresent(oversized.commandsFile)).toBeNull();

    const fits = await makeFixture({ profilePrompt: '中文'.repeat(9000) });
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fits.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.status).toBe('completed');
  });

  it.each([
    { state: 'completed', options: {}, exitCode: 0 },
    { state: 'failed', options: { poisonSessionDirIndex: 0 }, exitCode: 1 },
  ])('exits after a $state terminal even when its event loop never drains', async ({ state, options, exitCode }) => {
    const fixture = await makeFixture({ ...options, keepEventLoopAlive: true });
    await waitFor(
      async () => (fixture.child.exitCode !== null || fixture.child.signalCode !== null ? true : null),
      undefined,
      'the runner to exit after publishing its terminal status',
    );
    expect({ exitCode: fixture.child.exitCode, signal: fixture.child.signalCode }).toEqual({ exitCode, signal: null });
    const [run] = await listPiSubagentRuns(fixture.root);
    expect(run?.state).toBe(state);
  });

  it.each([{ level: 'high' }, { thinkingLevel: 'high' }])(
    'persists a change from low to high after get_state for %j',
    async (thinkingChange) => {
      const fixture = await makeFixture({ thinkingChange });
      const completed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      });
      expect(completed.tasks[0]?.observedThinking).toBe('high');
    },
  );

  it('uses unique exact child session ids and persists terminal output/usage', async () => {
    const fixture = await makeFixture({ tasks: 2 });
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks).toHaveLength(2);
    expect(completed.tasks.map(task => task.observedThinking)).toEqual(['low', 'low']);
    expect(new Set(completed.tasks.map((task) => task.sessionId)).size).toBe(2);
    expect(completed.tasks.every((task) => task.output === 'fixture result')).toBe(true);
    expect(completed.totalTokens).toBe(10);
    const argLines = (await readFile(fixture.argsFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    expect(argLines).toHaveLength(2);
    for (const args of argLines) {
      expect(args).toContain('--session-id');
      expect(args).not.toContain('--session');
      expect(args).toContain('--provider');
      expect(args).toContain('fixture');
      expect(args).toContain('--model');
      expect(args).toContain('fixture-model');
      expect(args).toContain('--thinking');
      expect(args).toContain('high');
    }
    expect(await readFile(path.join(fixture.runDir, 'result.json'), 'utf8')).toContain('fixture result');
    const transcript = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
    expect(transcript).toContain('child_event');
    expect(transcript).not.toContain('PRIVATE_STATE_FIXTURE');
    expect(
      (await readFile(fixture.tokensFile, 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([null, null]);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it.each([false, true])('disables implicit context files and skills only for shared-user children (guest: %s)', async (guest) => {
    const fixture = await makeFixture({ guestIsolation: guest });
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    const [args] = (await readFile(fixture.argsFile, 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as string[]);
    expect(args).toContain('--no-extensions');
    for (const flag of ['--no-context-files', '--no-skills']) {
      if (guest) expect(args).toContain(flag);
      else expect(args).not.toContain(flag);
    }
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('records a zero-exit model failure as failed instead of completed with empty usage', async () => {
    const fixture = await makeFixture({ modelError: true });
    const failed = await waitFor(
      async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'failed' ? run : null;
      },
      undefined,
      'the zero-exit model failure to be recorded as failed',
    );
    expect(failed.tasks[0]).toMatchObject({
      status: 'failed',
      error: 'socket closed before response',
    });
    expect(failed.tasks[0]?.output).toBe('');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it.each([false, true])('reports preflight overflow as a failed child after an aborted message and clean exit (budget included: %s)', async windowOverflowBudget => {
    const fixture = await makeFixture({ windowOverflow: true, windowOverflowBudget });
    await waitForClose(fixture.child, fixture.stderr);
    const [run] = await listPiSubagentRuns(fixture.root);
    expect(run?.state).toBe('failed');
    expect(run?.tasks[0]).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('context window'),
      resultReady: false,
      output: '',
    });
  });

  it('reports why a child exited before reading a large task and lets the runner finish', async () => {
    const fixture = await makeFixture({
      taskText: 'x'.repeat(1024 * 1024),
      exitBeforeReading: { code: 7, stderr: 'fixture provider is not signed in\n' },
    });
    await waitFor(
      async () => (fixture.child.exitCode !== null || fixture.child.signalCode !== null ? true : null),
      undefined,
      'the runner to exit after its child stopped reading',
    );
    const [run] = await listPiSubagentRuns(fixture.root);
    expect(run?.state).toBe('failed');
    expect(run?.tasks[0]).toMatchObject({ status: 'failed', error: 'fixture provider is not signed in' });
    expect(fixture.stderr()).not.toMatch(/EPIPE|EOF/);
  });

  it('waits through agent_end and completes after a successful automatic retry', async () => {
    const fixture = await makeFixture({ retryThenSucceed: true });
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]).toMatchObject({
      status: 'completed',
      output: 'fixture result',
    });
    expect(completed.totalTokens).toBe(6);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('accepts steering while a child is backing off for automatic retry', async () => {
    const fixture = await makeFixture({ retryThenHang: true });
    try {
      const retrying = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        if (run?.totalTokens !== 1 || run.state !== 'running'
          || run.tasks[0]?.resultReady !== false) return null;
        const transcript = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
        return transcript.includes('auto_retry_start') ? run : null;
      });
      expect(retrying.tasks[0]?.resultReady).toBe(false);
      await expect(controlPiSubagentRuns(fixture.root, retrying.runId, 'steer', {
        childId: retrying.tasks[0]?.childId, message: 'Use the corrected request after retry',
      })).resolves.toBe(1);
      await waitFor(async () => {
        const commands = await readCommandsIfPresent(fixture.commandsFile);
        return commands?.some(command => command.type === 'steer'
          && withoutControlMarker(command.message) === 'Use the corrected request after retry') ? true : null;
      });
    } finally {
      await controlPiSubagentRuns(fixture.root, fixture.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  });

  it('rejects controls after the child RPC input has closed but before process exit', async () => {
    const fixture = await makeFixture({ holdExitAfterInputEnd: true });
    try {
      await waitFor(async () => {
        try {
          await readFile(fixture.stdinEndedFile, 'utf8');
          return true;
        } catch {
          return null;
        }
      });
      const closing = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run ?? null;
      }, undefined, 'readable status after child RPC input closes');
      expect(closing.state !== 'completed' && closing.state !== 'failed').toBe(true);
      await expect(controlPiSubagentRuns(fixture.root, closing.runId, 'follow_up', {
        message: 'too late for this generation',
      })).resolves.toBe(0);
      await writeFile(fixture.exitReleaseFile, '1');
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);
    } finally {
      await writeFile(fixture.exitReleaseFile, '1').catch(() => undefined);
    }
  });

  it('feeds each durable chain result into the next isolated child', async () => {
    const fixture = await makeFixture({ tasks: 2, concurrency: 2, chain: true });
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    const prompts = (await readFile(fixture.promptsFile, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as string);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe('task 1');
    expect(prompts[1]).toContain('Previous workflow results:');
    expect(prompts[1]).toContain('fixture result');
    expect(completed.tasks[1]?.task).toBe('task 2');
    await waitForClose(fixture.child, fixture.stderr);
  });

  describe('cross-process resume claim', () => {
    async function resumableFixture(options: Parameters<typeof makeFixture>[0] = {}) {
      const fixture = await makeFixture(options);
      const first = await waitFor(async () => {
        const runs = await listPiSubagentRuns(fixture.root);
        return runs.find((run) => run.runId === fixture.runId && run.state === 'completed') ?? null;
      });
      await waitForClose(fixture.child, fixture.stderr);
      return { fixture, first };
    }

    function resumeLaunch(fixture: Awaited<ReturnType<typeof makeFixture>>) {
      return {
        launchRunner: launchRunnerWithNode,
        runtimeOwnerId: 'resume-owner',
        runnerFallbackFile: fixture.runnerFile,
        env: {
          ...process.env,
          CINDY_TEST_PI_ARGS: fixture.argsFile,
          CINDY_TEST_PI_PROMPTS: fixture.promptsFile,
          CINDY_TEST_PI_COMMANDS: fixture.commandsFile,
        },
        permissionSnapshot: { mode: 'ask' as const, readOnlyRoots: [] as string[] },
        runtimeSnapshot: {
          modelsJson: Buffer.from('{"providers":{}}\n'),
          bridgeSource: Buffer.from('export default function bridge() {}\n'),
          runnerSource: Buffer.from(CINDY_SUBAGENT_RUNNER_SOURCE),
        },
      };
    }

    it('freezes cache route rules into a resumed generation and rejects oversized artifacts', async () => {
      const { fixture, first } = await resumableFixture();
      const sourceFile = path.join(fixture.root, first.runId, 'pi-home', 'pi-cache-compatibility.json');
      const shellSettings = { shellPath: '/fixture/legacy shell', shellCommandPrefix: ' export PREFIX=legacy\n' };
      await writeFile(path.join(fixture.root, first.runId, 'pi-home', 'settings.json'), JSON.stringify({ ...shellSettings, extensions: ['must-not-load'] }));
      const rules = JSON.stringify([{ provider: 'fixture', id: 'wire', routeKey: 'a'.repeat(64) }]);
      await writeFile(sourceFile, rules);
      const launchRunner = vi.fn(async () => {});
      const id = await resumePiSubagentRun(fixture.root, first.runId, 'continue', { ...resumeLaunch(fixture), runtimeSnapshot: undefined, launchRunner });
      if (!id) throw new Error('Expected a resumed generation');
      expect(await readFile(path.join(fixture.root, id, 'pi-home', 'pi-cache-compatibility.json'), 'utf8')).toBe(rules);
      expect(JSON.parse(await readFile(path.join(fixture.root, id, 'pi-home', 'settings.json'), 'utf8'))).toEqual(shellSettings);
      expect(launchRunner).toHaveBeenCalledOnce();
      await rm(path.join(fixture.root, id), { recursive: true, force: true });
      await writeFile(sourceFile, 'x'.repeat(256 * 1024 + 1));
      await expect(resumePiSubagentRun(fixture.root, first.runId, 'continue', { ...resumeLaunch(fixture), runtimeSnapshot: undefined, launchRunner }))
        .rejects.toThrow('cache rules escaped');
      expect(launchRunner).toHaveBeenCalledOnce();
    });

    it.each([true, false])('keeps resumed cache rules in the current model generation (rules present: %s)', async hasRules => {
      const { fixture, first } = await resumableFixture();
      const rules = (endpoint: string, digest: string) => JSON.stringify([{
        provider: 'fixture', id: 'wire', api: 'openai-completions', providerId: 'connection',
        baseUrl: endpoint, routeKey: digest.repeat(64),
      }]);
      await writeFile(path.join(fixture.root, first.runId, 'pi-home', 'pi-cache-compatibility.json'), rules('https://old.invalid/v1', 'a'));
      const currentRules = Buffer.from(rules('https://current.invalid/v1', 'b'));
      const launch = resumeLaunch(fixture);
      const currentModels = Buffer.from('{"providers":{"fixture":{"baseUrl":"https://current.invalid/v1"}}}');
      await writeFile(path.join(fixture.root, first.runId, 'pi-home', 'settings.json'), JSON.stringify({ shellCommandPrefix: 'old-prefix' }));
      const shellSettings = hasRules ? { shellPath: '/fixture/current shell', shellCommandPrefix: ' export PREFIX=current\n' } : {};
      const runtimeSnapshot = { ...launch.runtimeSnapshot, modelsJson: currentModels, cacheRulesJson: hasRules ? currentRules : undefined,
        settingsJson: Buffer.from(JSON.stringify({ ...shellSettings, ...(hasRules ? {} : { shellPath: 7, shellCommandPrefix: '  ' }), extensions: ['must-not-load'], apiKey: 'not-a-real-secret' })) };

      const id = await resumePiSubagentRun(fixture.root, first.runId, 'continue', {
        ...launch, runtimeSnapshot, launchRunner: vi.fn(async () => {}),
      });
      if (!id) throw new Error('Expected a resumed generation');
      await expect(readFile(path.join(fixture.root, id, 'pi-home', 'models.json'))).resolves.toEqual(currentModels);
      expect(JSON.parse(await readFile(path.join(fixture.root, id, 'pi-home', 'settings.json'), 'utf8'))).toEqual(shellSettings);
      const savedRules = readFile(path.join(fixture.root, id, 'pi-home', 'pi-cache-compatibility.json'));
      if (hasRules) await expect(savedRules).resolves.toEqual(currentRules);
      else await expect(savedRules).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it.for(['linked', 'oversized'] as const)('rejects %s shell settings before launching a resumed child', async (kind, context) => {
      const { fixture, first } = await resumableFixture();
      const sourceFile = path.join(fixture.root, first.runId, 'pi-home', 'settings.json');
      if (kind === 'linked') {
        const outside = path.join(fixture.root, 'outside-settings.json');
        await writeFile(outside, '{}');
        try {
          await symlink(outside, sourceFile, 'file');
        } catch (error) {
          if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) return context.skip();
          throw error;
        }
      } else {
        await writeFile(sourceFile, 'x'.repeat(2 * 1024 * 1024 + 1));
      }
      const launchRunner = vi.fn(async () => {});
      const launch = { ...resumeLaunch(fixture), runtimeSnapshot: undefined, launchRunner };
      await expect(resumePiSubagentRun(fixture.root, first.runId, 'continue', launch)).rejects.toThrow('settings escaped');
      expect(launchRunner).not.toHaveBeenCalled();
    });

    it('refuses when a live instance already holds the claim', async () => {
      const { fixture, first } = await resumableFixture();
      await writeFile(
        path.join(fixture.root, first.runId, 'resume.claim'),
        `${JSON.stringify({ version: 1, hostPid: process.ppid, claimedAt: Date.now() })}\n`,
        { mode: 0o600 },
      );

      await expect(resumePiSubagentRun(
        fixture.root, first.runId, 'continue', resumeLaunch(fixture),
      )).rejects.toThrow(/already resuming this Subagent generation/i);
    });

    it('takes over a claim whose pid is live but belongs to another process', async () => {
      const { fixture, first } = await resumableFixture();
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const childPid = child.pid;
      try {
        if (!Number.isSafeInteger(childPid) || !childPid) {
          throw new Error('failed to spawn a live foreign process for the claim');
        }
        const claimPath = path.join(fixture.root, first.runId, 'resume.claim');
        await writeFile(
          claimPath,
          `${JSON.stringify({
            version: 1,
            hostPid: childPid,
            hostStartTimeSec: 1,
            claimedAt: Date.now(),
          })}\n`,
          { mode: 0o600 },
        );

        const resumedRunId = await resumePiSubagentRun(
          fixture.root, first.runId, 'continue', resumeLaunch(fixture),
        );
        expect(typeof resumedRunId).toBe('string');
        await waitFor(
          async () => {
            const runs = await listPiSubagentRuns(fixture.root);
            return runs.find((run) => run.runId === resumedRunId && isPiSubagentTerminal(run.state)) ?? null;
          },
          undefined,
          'the resumed generation to settle',
        );
      } finally {
        child.kill();
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 2_000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    });

    it('takes over a claim left behind by a dead instance', async () => {
      const { fixture, first } = await resumableFixture();
      const claimPath = path.join(fixture.root, first.runId, 'resume.claim');
      await writeFile(
        claimPath,
        `${JSON.stringify({ version: 1, hostPid: 4_194_303, claimedAt: 1 })}\n`,
        { mode: 0o600 },
      );

      const resumedRunId = await resumePiSubagentRun(
        fixture.root, first.runId, 'continue', resumeLaunch(fixture),
      );
      expect(typeof resumedRunId).toBe('string');
      await waitFor(
        async () => {
          const runs = await listPiSubagentRuns(fixture.root);
          return runs.find((run) => run.runId === resumedRunId && isPiSubagentTerminal(run.state)) ?? null;
        },
        undefined,
        'the resumed generation to settle',
      );
      await expect(readFile(claimPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('does not take over a claim that has been created but not written yet', async () => {
      const { fixture, first } = await resumableFixture();
      const claimPath = path.join(fixture.root, first.runId, 'resume.claim');
      await writeFile(claimPath, '', { mode: 0o600 });

      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        const attempt = Promise.allSettled([
          resumePiSubagentRun(
            fixture.root,
            first.runId,
            'continue',
            resumeLaunch(fixture),
          ),
        ]);
        await vi.waitFor(() => expect(vi.getTimerCount()).toBeGreaterThan(0), { interval: 10, timeout: 30_000 });
        await writeFile(
          claimPath,
          `${JSON.stringify({ version: 1, hostPid: process.ppid, claimedAt: Date.now() })}\n`,
          { mode: 0o600 },
        );
        await vi.runOnlyPendingTimersAsync();

        const [outcome] = await attempt;
        expect(outcome.status).toBe('rejected');
        if (outcome.status === 'rejected') {
          expect(() => {
            throw outcome.reason;
          }).toThrow(/already resuming this Subagent generation/i);
        }
      } finally {
        vi.useRealTimers();
      }
      const runs = await listPiSubagentRuns(fixture.root);
      expect(runs.filter((run) => run.taskId === first.taskId)).toHaveLength(1);
    });

    it('takes over a claim that stays unreadable past the budget', async () => {
      const { fixture, first } = await resumableFixture();
      const claimPath = path.join(fixture.root, first.runId, 'resume.claim');
      await writeFile(claimPath, '', { mode: 0o600 });

      const resumedRunId = await resumePiSubagentRun(
        fixture.root, first.runId, 'continue', resumeLaunch(fixture),
      );
      expect(typeof resumedRunId).toBe('string');
      await waitFor(
        async () => {
          const runs = await listPiSubagentRuns(fixture.root);
          return runs.find((run) => run.runId === resumedRunId && isPiSubagentTerminal(run.state)) ?? null;
        },
        undefined,
        'the resumed generation to settle',
      );
      await expect(readFile(claimPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('lets exactly one of two concurrent instances resume a generation', async () => {
      const { fixture, first } = await resumableFixture({ hangOnMessage: 'continue' });
      const aliasRoot = path.join(path.dirname(fixture.root), `alias-${randomUUID()}`);
      await symlink(fixture.root, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
      roots.push(aliasRoot);

      const settled = await Promise.allSettled([
        resumePiSubagentRun(fixture.root, first.runId, 'continue', resumeLaunch(fixture)),
        resumePiSubagentRun(aliasRoot, first.runId, 'continue', resumeLaunch(fixture)),
      ]);
      const started = settled.filter(
        (outcome) => outcome.status === 'fulfilled' && typeof outcome.value === 'string',
      );
      const describeOutcomes = (): string => JSON.stringify(settled.map((outcome) => (
        outcome.status === 'fulfilled'
          ? { fulfilled: outcome.value }
          : { rejected: String((outcome.reason as Error)?.stack ?? outcome.reason) }
      )), null, 2);
      const refusedTheResume = settled.filter((outcome) => (
        (outcome.status === 'fulfilled' && outcome.value === null)
        || (
          outcome.status === 'rejected'
          && /already resuming this Subagent generation/i.test(String(outcome.reason?.message ?? ''))
        )
      ));
      const unexpectedRejections = settled.filter((outcome) => (
        outcome.status === 'rejected'
        && !/already resuming this Subagent generation/i.test(String(outcome.reason?.message ?? ''))
      ));
      const startedRunIds = started.map((outcome) => (
        (outcome as PromiseFulfilledResult<string>).value
      ));
      try {
        expect(unexpectedRejections, `resume outcomes: ${describeOutcomes()}`).toHaveLength(0);
        expect(started, `resume outcomes: ${describeOutcomes()}`).toHaveLength(1);
        expect(refusedTheResume, `resume outcomes: ${describeOutcomes()}`).toHaveLength(1);
        const runs = await waitFor(async () => {
          const current = await listPiSubagentRuns(fixture.root);
          return startedRunIds.every(id => current.some(run => run.runId === id)) ? current : null;
        }, undefined, 'the winning resumed generation to become observable');
        const resumedRuns = runs.filter((run) => run.taskId === first.taskId && run.runId !== first.runId);
        expect(resumedRuns).toHaveLength(started.length);

      } finally {
        await Promise.all(startedRunIds.map(async (resumedRunId) => {
          await controlPiSubagentRuns(fixture.root, resumedRunId, 'stop');
          await waitFor(
            async () => {
              const settledRuns = await listPiSubagentRuns(fixture.root);
              const resumed = settledRuns.find((run) => run.runId === resumedRunId);
              return resumed && isPiSubagentTerminal(resumed.state) ? resumed : null;
            },
            undefined,
            'the hung resumed generation to stop',
          );
        }));
      }
    });
  });

  it('resumes a terminal generation with the same PI child session id', async () => {
    const fixture = await makeFixture();
    const first = await waitFor(
      async () => {
        const runs = await listPiSubagentRuns(fixture.root);
        return runs.find((run) => run.runId === fixture.runId && run.state === 'completed') ?? null;
      },
      undefined,
      'the first generation to complete',
    );
    await waitForClose(fixture.child, fixture.stderr);
    const resumeTokenCanary = 'resume-parent-token-canary-1234567890';
    const priorConfigPath = path.join(fixture.runDir, 'config.json');
    const priorConfig = JSON.parse(await readFile(priorConfigPath, 'utf8')) as {
      tasks: Array<Record<string, unknown>>;
    };
    Object.assign(priorConfig.tasks[0]!, {
      proxySessionAuth: true,
      sourceProviderId: 'fixture',
    });
    await writeFile(priorConfigPath, `${JSON.stringify(priorConfig)}\n`, { mode: 0o600 });
    const currentModelsJson = Buffer.from('{"providers":{"current-parent":{}}}\n');
    const currentBridgeSource = Buffer.from('export default function currentParentBridge() {}\n');
    const currentRunnerSource = Buffer.from(CINDY_SUBAGENT_RUNNER_SOURCE);
    const resumedRunId = await resumePiSubagentRun(
      fixture.root,
      first.runId,
      'continue from the prior result',
      {
        launchRunner: launchRunnerWithNode,
        runtimeOwnerId: 'resume-owner',
        runnerFallbackFile: fixture.runnerFile,
        env: {
          ...process.env,
          CINDY_PI_SESSION_TOKEN: resumeTokenCanary,
          CINDY_TEST_PI_ARGS: fixture.argsFile,
          CINDY_TEST_PI_PROMPTS: fixture.promptsFile,
          CINDY_TEST_PI_COMMANDS: fixture.commandsFile,
        },
        permissionSnapshot: { mode: 'ask', readOnlyRoots: ['/current-parent'] },
        runtimeSnapshot: {
          modelsJson: currentModelsJson,
          bridgeSource: currentBridgeSource,
          runnerSource: currentRunnerSource,
        },
      },
    );
    expect(resumedRunId).toEqual(expect.any(String));
    const resumed = await waitFor(async () => {
      const runs = await listPiSubagentRuns(fixture.root);
      return runs.find((run) => run.runId === resumedRunId && run.state === 'completed') ?? null;
    });
    expect(resumed.tasks[0]?.sessionId).toBe(first.tasks[0]?.sessionId);
    expect(resumed.runtimeOwnerId).toBe('resume-owner');
    await expect(readFile(path.join(fixture.root, resumedRunId!, 'permission.json'), 'utf8'))
      .resolves.toContain('/current-parent');
    await expect(readFile(path.join(fixture.root, resumedRunId!, 'pi-home', 'settings.json'), 'utf8')).resolves.toBe('{}\n');
    await expect(readFile(path.join(fixture.root, resumedRunId!, 'pi-home', 'models.json')))
      .resolves.toEqual(currentModelsJson);
    await expect(readFile(path.join(fixture.root, resumedRunId!, 'cindy-bridge.ts')))
      .resolves.toEqual(currentBridgeSource);
    await expect(readFile(path.join(fixture.root, resumedRunId!, 'runner.cjs')))
      .resolves.toEqual(currentRunnerSource);
    const durableResumeFiles = await Promise.all([
      'config.json',
      'status.json',
      'permission.json',
      path.join('pi-home', 'models.json'),
    ].map((relative) => readFile(path.join(fixture.root, resumedRunId!, relative), 'utf8')));
    expect(durableResumeFiles.every((text) => !text.includes(resumeTokenCanary))).toBe(true);
    const prompts = (await readFile(fixture.promptsFile, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as string);
    expect(prompts.at(-1)).toBe('continue from the prior result');

    const secondResumedRunId = await resumePiSubagentRun(
      fixture.root,
      resumedRunId!,
      'continue for a second resumed generation',
      {
        launchRunner: launchRunnerWithNode,
        runtimeOwnerId: 'resume-owner',
        runnerFallbackFile: fixture.runnerFile,
        env: {
          ...process.env,
          CINDY_PI_SESSION_TOKEN: resumeTokenCanary,
          CINDY_TEST_PI_ARGS: fixture.argsFile,
          CINDY_TEST_PI_PROMPTS: fixture.promptsFile,
          CINDY_TEST_PI_COMMANDS: fixture.commandsFile,
        },
        permissionSnapshot: { mode: 'ask', readOnlyRoots: ['/current-parent'] },
        runtimeSnapshot: {
          modelsJson: currentModelsJson,
          bridgeSource: currentBridgeSource,
          runnerSource: currentRunnerSource,
        },
      },
      resumed.tasks[0]!.childId,
    );
    const secondResumed = await waitFor(async () => {
      const runs = await listPiSubagentRuns(fixture.root);
      return runs.find((run) => run.runId === secondResumedRunId && run.state === 'completed') ?? null;
    });
    expect(secondResumed.tasks[0]?.sessionId).toBe(first.tasks[0]?.sessionId);
    const resumedPrompts = (await readFile(fixture.promptsFile, 'utf8'))
      .trim().split('\n').map((line) => JSON.parse(line) as string);
    expect(resumedPrompts.at(-1)).toBe('continue for a second resumed generation');
  });

  it('refuses a resume catalog redirected through a symlink', async () => {
    const fixture = await makeFixture();
    const first = await waitFor(async () => {
      const runs = await listPiSubagentRuns(fixture.root);
      return runs.find((run) => run.runId === fixture.runId && run.state === 'completed') ?? null;
    });
    await waitForClose(fixture.child, fixture.stderr);
    const outside = path.join(fixture.root, 'outside-pi-home');
    await mkdir(outside);
    await writeFile(path.join(outside, 'models.json'), '{"providers":{"redirected":{}}}\n');
    await rm(path.join(fixture.runDir, 'pi-home'), { recursive: true });
    await symlink(
      outside,
      path.join(fixture.runDir, 'pi-home'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(resumePiSubagentRun(
      fixture.root,
      first.runId,
      'continue from redirected catalog',
      {
        launchRunner: launchRunnerWithNode,
        runtimeOwnerId: 'resume-owner',
        runnerFallbackFile: fixture.runnerFile,
        env: process.env,
        permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
      },
    )).rejects.toThrow(/runtime artifacts escaped/);
    expect((await listPiSubagentRuns(fixture.root)).map((run) => run.runId)).toEqual([first.runId]);
  });

  it('removes a partially staged resume generation when a private snapshot cannot be serialized', async () => {
    const fixture = await makeFixture();
    const first = await waitFor(async () => {
      const runs = await listPiSubagentRuns(fixture.root);
      return runs.find((run) => run.runId === fixture.runId && run.state === 'completed') ?? null;
    });
    await waitForClose(fixture.child, fixture.stderr);

    await expect(resumePiSubagentRun(
      fixture.root,
      first.runId,
      'continue without leaving partial staging',
      {
        launchRunner: launchRunnerWithNode,
        runtimeOwnerId: 'resume-owner',
        runnerFallbackFile: fixture.runnerFile,
        env: process.env,
        permissionSnapshot: { unserializable: 1n },
      },
    )).rejects.toThrow(/BigInt/);
    const runDirectories = (await readdir(fixture.root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && /^[0-9a-f-]{36}$/i.test(entry.name))
      .map((entry) => entry.name);
    expect(runDirectories).toEqual([first.runId]);
  });

  it('serializes concurrent resume requests and refuses a second active generation', async () => {
    const followUp = 'hold this resumed generation';
    const fixture = await makeFixture({ hangOnMessage: followUp });
    const first = await waitFor(async () => {
      const runs = await listPiSubagentRuns(fixture.root);
      return runs.find((run) => run.runId === fixture.runId && run.state === 'completed') ?? null;
    });
    await waitForClose(fixture.child, fixture.stderr);
    const launch = {
      launchRunner: launchRunnerWithNode,
      runtimeOwnerId: 'resume-owner',
      runnerFallbackFile: fixture.runnerFile,
      env: {
        ...process.env,
        CINDY_TEST_PI_ARGS: fixture.argsFile,
        CINDY_TEST_PI_PROMPTS: fixture.promptsFile,
        CINDY_TEST_PI_COMMANDS: fixture.commandsFile,
      },
      permissionSnapshot: { mode: 'ask', readOnlyRoots: [] },
    };

    const results = await Promise.all([
      resumePiSubagentRun(fixture.root, first.runId, followUp, launch),
      resumePiSubagentRun(fixture.root, first.taskId, followUp, launch),
    ]);
    const resumedRunId = results.find((value): value is string => typeof value === 'string');
    expect(results.filter((value) => value === null)).toHaveLength(1);
    expect(resumedRunId).toEqual(expect.any(String));
    await waitFor(async () => {
      const run = (await listPiSubagentRuns(fixture.root)).find((entry) => entry.runId === resumedRunId);
      return run?.state === 'running' ? run : null;
    });
    await expect(controlPiSubagentRuns(fixture.root, resumedRunId!, 'stop')).resolves.toBe(1);
    await waitFor(async () => {
      const run = (await listPiSubagentRuns(fixture.root)).find((entry) => entry.runId === resumedRunId);
      return run && (run.state === 'stopped' || run.state === 'failed') ? run : null;
    });
  });

  it('bounds terminal output by UTF-8 bytes before writing status and result files', async () => {
    const fixture = await makeFixture({ outputText: '界'.repeat(200_000) });
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.outputTruncated).toBe(true);
    expect(Buffer.byteLength(completed.tasks[0]?.output ?? '', 'utf8')).toBeLessThanOrEqual(256 * 1024);
    expect((completed.tasks[0]?.output ?? '').endsWith('\ud800')).toBe(false);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('does not launch queued children after the run timeout fires', async () => {
    const fixture = await makeFixture({
      hang: true,
      tasks: 2,
      concurrency: 1,
      timeoutMs: 200,
    });
    const failed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'failed' ? run : null;
    });
    expect(failed.tasks.map((task) => task.status)).toEqual(['failed', 'failed']);
    expect(failed.tasks[1]?.error).toBe('Timed out before launch.');
    const argLines = (await readFile(fixture.argsFile, 'utf8')).trim().split('\n');
    expect(argLines).toHaveLength(1);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('answers cache provenance privately for consumed steer and followUp in the real runner', async () => {
    const fixture = await makeFixture({ cacheQueries: true });
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.output).toBe('fixture result');
    expect(completed.tasks[0]?.pendingApproval).toBeUndefined();
    const commands = (await readFile(fixture.commandsFile, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const replies = commands.filter(command => command.id === 'cache-query');
    expect(replies).toHaveLength(2);
    expect(replies.map(command => JSON.parse(command.value).followUp)).toEqual([false, true]);
    expect(await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8')).not.toContain('cindy:cache-input');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('forwards a child approval response through runner-owned RPC stdin', async () => {
    const fixture = await makeFixture({ approval: true });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval ? run : null;
    });
    expect(pending.tasks[0]?.pendingApproval).toMatchObject({
      id: 'approval-1', method: 'confirm', title: 'cindy:permission',
    });
    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
      childId: pending.tasks[0]?.childId,
      approvalId: 'approval-1',
      confirmed: true,
    })).resolves.toBe(1);
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.output).toBe('fixture result');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('honours a stop that shares a batch with an earlier approval', async () => {
    const fixture = await makeFixture({ approval: true });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval ? run : null;
    });
    await publishControlsAtomically(fixture.runDir, [
      {
        seq: 1,
        requestedAt: 1,
        action: 'approval',
        childId: pending.tasks[0]?.childId,
        approvalId: 'approval-1',
        confirmed: true,
      },
      { seq: 2, requestedAt: 2, action: 'stop' },
    ]);

    const stopped = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });

    expect(stopped.tasks[0]?.output ?? '').toBe('');
    const commands = (await readCommandsIfPresent(fixture.commandsFile)) ?? [];
    expect(commands).not.toContainEqual(
      expect.objectContaining({ type: 'extension_ui_response', id: 'approval-1' }),
    );
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('refuses to forward an approval once a stop is already waiting', async () => {
    const fixture = await makeFixture({ approval: true });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval ? run : null;
    });
    await publishControlsAtomically(fixture.runDir, [
      { seq: 2, requestedAt: 2, action: 'stop' },
      {
        seq: 1,
        requestedAt: 1,
        action: 'approval',
        childId: pending.tasks[0]?.childId,
        approvalId: 'approval-1',
        confirmed: true,
      },
    ]);

    const stopped = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });

    expect(stopped.tasks[0]?.output ?? '').toBe('');
    const commands = (await readCommandsIfPresent(fixture.commandsFile)) ?? [];
    expect(commands).not.toContainEqual(
      expect.objectContaining({ type: 'extension_ui_response', id: 'approval-1' }),
    );
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('expires unanswered child hooks and clears the pending batch', { timeout: 15000 }, async () => {
    const fixture = await makeFixture({
      approval: true, approvalMethod: 'input', approvalTitle: 'cindy:tool-lifecycle', timeoutMs: 12000,
    });
    const request = await waitFor(async () => (await listPiSubagentRuns(fixture.root))[0]?.tasks[0]?.pendingInternalRequests?.[0] ?? null);
    expect(request.expiresAt).toBeGreaterThan(Date.now());
    await waitForClose(fixture.child, fixture.stderr);
    expect(await readCommandsIfPresent(fixture.commandsFile)).toContainEqual({
      type: 'extension_ui_response', id: 'approval-1', value: '{"error":"Internal request expired"}',
    });
    expect((await listPiSubagentRuns(fixture.root))[0]?.tasks[0]?.pendingInternalRequests).toBeUndefined();
  });

  it('publishes complete internal requests in batches within the shared budget', async () => {
    const approvalPayload = { phase: 'result', toolName: 'read', input: {}, result: 'x'.repeat(280000) };
    const fixture = await makeFixture({ approvalIds: ['one', 'two'], approvalTitle: 'cindy:tool-lifecycle', approvalMethod: 'input', approvalPayload });
    for (const id of ['one', 'two']) {
      const task = await waitFor(async () => {
        const t = (await listPiSubagentRuns(fixture.root))[0]?.tasks[0];
        return t?.pendingInternalRequests?.[0]?.id === id || t?.pendingApproval ? t : null;
      });
      expect(task.pendingApproval?.id).toBeUndefined();
      expect(task.pendingInternalRequests).toHaveLength(1);
      expect(task.pendingInternalRequests![0]!.placeholder === JSON.stringify(approvalPayload)).toBe(true);
      expect(await controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', { approvalId: id, value: '{}' })).toBe(1);
    }
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('rejects oversized tool hooks without publishing a partial request', async () => {
    const fixture = await makeFixture({
      approval: true, approvalMethod: 'input', approvalTitle: 'cindy:tool-lifecycle',
      approvalPayload: { phase: 'call', toolName: 'read', toolCallId: 'call', input: { path: 'x'.repeat(600000) } },
    });
    await waitForClose(fixture.child, fixture.stderr);
    expect(await readCommandsIfPresent(fixture.commandsFile)).toContainEqual({
      type: 'extension_ui_response', id: 'approval-1', value: '{"error":"Internal request too large"}',
    });
  });

  it('cancels oversized ordinary answers through the host mailbox', async () => {
    const fixture = await makeFixture({ approval: true, approvalMethod: 'input', approvalTitle: '请描述需求' });
    const pending = await waitFor(async () => (await listPiSubagentRuns(fixture.root))[0]?.tasks[0]?.pendingApproval ?? null);
    expect(await controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
      approvalId: pending.id, value: 'x'.repeat(1024 * 1024 + 1),
    })).toBe(1);
    await waitForClose(fixture.child, fixture.stderr);
    expect(await readCommandsIfPresent(fixture.commandsFile)).toContainEqual({
      type: 'extension_ui_response', id: pending.id, cancelled: true,
    });
  });

  it.each([
    ['cindy:permission', 'user-deny:' + '拒'.repeat(240), true],
    ['cindy:permission', 'allow:invalid', false],
    ['cindy:permission', '任意文本'.repeat(1000), false],
    ['请描述需求', '中文回答\n'.repeat(100), true],
    ['cindy:tool-lifecycle', JSON.stringify({ input: { path: 'x'.repeat(40000) } }), true],
    ['cindy:tool-lifecycle', 'x'.repeat(1048577), false],
  ] as const)('finishes a bounded mailbox reply for %s (#%#)', async (approvalTitle, value, valid) => {
    const approvalPayload = approvalTitle === '请描述需求' ? {} : { phase: 'call', toolName: 'read', toolCallId: 'read', input: { path: 'p'.repeat(40000) } };
    const fixture = await makeFixture({ approval: true, approvalMethod: 'input', approvalTitle, approvalPayload });
    const pending = await waitFor(async () => {
      const task = (await listPiSubagentRuns(fixture.root))[0]?.tasks[0];
      return task?.pendingApproval ?? task?.pendingInternalRequests?.[0] ?? null;
    });
    expect(pending.placeholder === JSON.stringify(approvalPayload)).toBe(true);
    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', { approvalId: pending.id, value })).resolves.toBe(1);
    await waitForClose(fixture.child, fixture.stderr);
    const commands = await readCommandsIfPresent(fixture.commandsFile);
    expect(commands?.find(command => command.type === 'extension_ui_response')?.value).toEqual(
      valid ? value : approvalTitle === 'cindy:permission' ? 'system-deny' : '{"error":"Invalid internal response"}',
    );
  });

  it('forwards a source-aware child approval value through the durable mailbox', async () => {
    const fixture = await makeFixture({ approval: true, approvalMethod: 'input' });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval ? run : null;
    });
    expect(pending.tasks[0]?.pendingApproval).toMatchObject({
      id: 'approval-1',
      method: 'input',
      title: 'cindy:permission',
      placeholder: expect.stringContaining('"toolName":"write"'),
    });
    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
      childId: pending.tasks[0]?.childId,
      approvalId: 'approval-1',
      value: 'allow',
    })).resolves.toBe(1);
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.output).toBe('fixture result');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it.each([
    ['write', { path: 'a.txt', content: '界"\n'.repeat(15_000) }],
    ['bash', { command: `echo done #${'x'.repeat(40_000)}` }],
  ] as const)('publishes a large %s request in full', async (toolName, input) => {
    const approvalPayload = { toolName, input, resolvedCredentialPaths: [], controlPlaneWrite: true };
    const fixture = await makeFixture({ approval: true, approvalMethod: 'input', approvalPayload });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval ?? null;
    });
    expect(JSON.parse(pending.placeholder!)).toEqual(approvalPayload);
    await controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', { approvalId: 'approval-1', value: 'allow' });
    await waitForClose(fixture.child, fixture.stderr);
  });

  it.each(['cindy:permission', 'cindy:turn-change-capture'])('keeps an oversized %s request readable and the run status within its limit', async (approvalTitle) => {
    const fixture = await makeFixture({
      approval: true, approvalTitle, tasks: 4,
      approvalPayload: { toolName: 'write', input: { path: 'a.txt', content: '\u0001'.repeat(1_000_000) }, controlPlaneWrite: true },
    });
    const run = await waitFor(async () => {
      const [status] = await listPiSubagentRuns(fixture.root);
      return status?.tasks.length === 4 && status.tasks.every((task) => task.pendingApproval) ? status : null;
    });
    for (const task of run.tasks) {
      expect(JSON.parse(task.pendingApproval!.message!)).toMatchObject({
        toolName: 'write',
        input: { path: 'a.txt', content: expect.stringMatching(/^\[Content omitted: showing the first \d+ of 1000000 characters\]/) },
        controlPlaneWrite: true,
      });
      await controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
        childId: task.childId, approvalId: 'approval-1', confirmed: true,
      });
    }
    await waitForClose(fixture.child, fixture.stderr);
  });

  it.each(['input', 'confirm'] as const)('denies a request it cannot present, without publishing it (%s)', async (approvalMethod) => {
    const fixture = await makeFixture({
      approval: true, approvalMethod,
      approvalPayload: { toolName: 'write', input: { path: 'p'.repeat(600_000) } },
    });
    await waitForClose(fixture.child, fixture.stderr);
    const commands = (await readCommandsIfPresent(fixture.commandsFile)) ?? [];
    expect(commands.filter((command) => command.type === 'extension_ui_response')).toEqual([{
      type: 'extension_ui_response', id: 'approval-1',
      ...(approvalMethod === 'input'
        ? { value: 'system-deny:Request too large; split it into smaller operations.' }
        : { confirmed: false }),
    }]);
  });

  it('queues concurrent child approvals instead of overwriting the earlier request', async () => {
    const fixture = await makeFixture({ approvalIds: ['approval-1', 'approval-2'] });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval ? run : null;
    });
    expect(pending.tasks[0]?.pendingApproval?.id).toBe('approval-1');

    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
      childId: pending.tasks[0]?.childId,
      approvalId: 'approval-1',
      confirmed: true,
    })).resolves.toBe(1);

    const second = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval?.id === 'approval-2' ? run : null;
    });
    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
      childId: second.tasks[0]?.childId,
      approvalId: 'approval-2',
      confirmed: true,
    })).resolves.toBe(1);

    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.output).toBe('fixture result');
    const commands = (await readCommandsIfPresent(fixture.commandsFile)) ?? [];
    expect(commands
      .filter((command) => command.type === 'extension_ui_response')
      .map((command) => command.id))
      .toEqual(['approval-1', 'approval-2']);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('accepts an answer for a queued request that is no longer the published head', async () => {
    const fixture = await makeFixture({ approvalIds: ['approval-1', 'approval-2'] });
    const pending = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.pendingApproval?.id === 'approval-1' ? run : null;
    });
    await publishControlsAtomically(fixture.runDir, [
      {
        requestedAt: 1,
        action: 'approval',
        childId: pending.tasks[0]?.childId,
        approvalId: 'approval-2',
        confirmed: true,
      },
    ]);

    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'approval', {
      childId: pending.tasks[0]?.childId,
      approvalId: 'approval-1',
      confirmed: true,
    })).resolves.toBe(1);
    const completed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'completed' ? run : null;
    });
    expect(completed.tasks[0]?.output).toBe('fixture result');
    const commands = (await readCommandsIfPresent(fixture.commandsFile)) ?? [];
    expect(commands
      .filter((command) => command.type === 'extension_ui_response')
      .map((command) => command.id)
      .sort())
      .toEqual(['approval-1', 'approval-2']);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('fails closed at the run timeout when no host approval resolver ever responds', async () => {
    const fixture = await makeFixture({ approval: true, timeoutMs: 200 });
    const failed = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'failed' ? run : null;
    });
    expect(failed.timedOut).toBe(true);
    expect(failed.tasks[0]).toMatchObject({ status: 'failed' });
    expect(failed.tasks[0]?.error).toMatch(/timed out/i);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('discards one corrupt mailbox entry without blocking later controls', async () => {
    const fixture = await makeFixture({ hang: true });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    const controlsDir = path.join(fixture.runDir, 'controls');
    await mkdir(controlsDir, { recursive: true });
    await writeFile(path.join(controlsDir, `${randomUUID()}.json`), '{not-json', { mode: 0o600 });

    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
      message: 'still deliver this',
    })).resolves.toBe(1);
    await waitFor(async () => {
      const commands = await readCommandsIfPresent(fixture.commandsFile);
      return commands?.some((command) => command.type === 'steer' && withoutControlMarker(command.message) === 'still deliver this')
        ? true
        : null;
    });
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop')).resolves.toBe(1);
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('accepts a correction after commentary while the child is still executing tools', async () => {
    const fixture = await makeFixture({ commentaryThenHang: true });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.output === 'Inspecting the files now' ? run : null;
    });
    try {
      expect(running.tasks[0]?.resultReady).toBe(false);
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
        childId: running.tasks[0]?.childId, message: 'Inspect billing only',
      })).resolves.toBe(1);
      await waitFor(async () => {
        const commands = await readCommandsIfPresent(fixture.commandsFile);
        return commands?.some(command => command.type === 'steer' && withoutControlMarker(command.message) === 'Inspect billing only') ? true : null;
      });
    } finally {
      await controlPiSubagentRuns(fixture.root, running.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  });

  it('keeps completed output immutable and requires follow-up instead of late steer', async () => {
    const fixture = await makeFixture({ outputThenHang: true });
    const running = await waitFor(
      async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        if (run?.state !== 'running') return null;
        return run.tasks[0]?.output === 'fixture result' ? run : null;
      },
      undefined,
      'the child result to land in durable status while the run is still live',
    );
    expect(running.tasks[0]?.output).toBe('fixture result');
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
      childId: running.tasks[0]?.childId,
      message: 'late correction',
    })).resolves.toBe(0);
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'follow_up', {
      childId: running.tasks[0]?.childId,
      message: 'continue from the completed result',
    })).resolves.toBe(1);
    const commands = await waitFor(
      async () => {
        const parsed = await readCommandsIfPresent(fixture.commandsFile);
        return parsed?.some((command) => (
          command.type === 'follow_up' && withoutControlMarker(command.message) === 'continue from the completed result'
        ))
          ? parsed
          : null;
      },
      undefined,
      'the exact follow-up command to reach the child',
    );
    expect(commands).not.toContainEqual(expect.objectContaining({ type: 'steer', message: 'late correction' }));
    expect(commands.some((command) => (
      command.type === 'follow_up' && withoutControlMarker(command.message) === 'continue from the completed result'
    ))).toBe(true);
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop')).resolves.toBe(1);
    const stopped = await waitFor(
      async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'stopped' ? run : null;
      },
      undefined,
      'the stop request to land the run in a stopped state',
    );
    expect(stopped.tasks[0]?.output).toBe('fixture result');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it.skipIf(process.platform === 'win32')('bounds control dedupe and abandoned receipts without replaying the legacy mailbox', async () => {
    const fixture = await makeFixture({ hang: true, timeoutMs: CONTROL_BACKLOG_TEST_TIMEOUT_MS });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    const legacyRequestId = randomUUID();
    await writeFile(path.join(fixture.runDir, 'control.json'), `${JSON.stringify({
      version: 1,
      seq: Date.now() * 1000,
      requestId: legacyRequestId,
      action: 'steer',
      message: 'legacy direction once',
      requestedAt: Date.now(),
    })}\n`, { mode: 0o600 });
    await waitFor(async () => {
      const commands = await readCommandsIfPresent(fixture.commandsFile);
      return commands?.some((command) => command.type === 'steer' && withoutControlMarker(command.message) === 'legacy direction once')
        ? true
        : null;
    });

    const controlsDir = path.join(fixture.runDir, 'controls');
    await Promise.all(Array.from({ length: 513 }, async () => {
      const requestId = randomUUID();
      const controlFile = path.join(controlsDir, `${requestId}.json`);
      const stagedControl = `${controlFile}.tmp`;
      await writeFile(stagedControl, `${JSON.stringify({
        version: 1,
        seq: Date.now() * 1000,
        requestId,
        action: 'unsupported',
        acknowledge: true,
        requestedAt: Date.now(),
      })}\n`, { mode: 0o600 });
      await rename(stagedControl, controlFile);
    }));
    await waitFor(
      async () => (await readdir(controlsDir)).length === 0 ? true : null,
      CONTROL_BACKLOG_WAIT_MS,
      'the runner to drain every queued control request',
    );
    const receiptsDir = path.join(fixture.runDir, 'control-receipts');
    const countReceipts = async (): Promise<number> =>
      (await readdir(receiptsDir)).filter((file) => /^[0-9a-f-]{36}\.json$/i.test(file)).length;
    let lastReceiptCount = -1;
    await waitFor(
      async () => {
        lastReceiptCount = await countReceipts();
        return lastReceiptCount === 512 ? true : null;
      },
      CONTROL_BACKLOG_WAIT_MS,
      () => `the retained control receipts to settle at the 512 bound (last count: ${lastReceiptCount})`,
    );

    const commands = (await readCommandsIfPresent(fixture.commandsFile)) ?? [];
    expect(commands.filter((command) => (
      command.type === 'steer' && withoutControlMarker(command.message) === 'legacy direction once'
    ))).toHaveLength(1);
    expect(await countReceipts()).toBe(512);

    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop')).resolves.toBe(1);
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    await waitForClose(fixture.child, fixture.stderr);
  }, CONTROL_BACKLOG_TEST_TIMEOUT_MS);

  it('stops this owner\'s detached runner at an account boundary and keeps its durable files', async () => {
    const fixture = await makeFixture({ hang: true, runtimeOwnerId: 'owner-a' });
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });

    await expect(stopForAccountBoundary(fixture.root, {
      runtimeOwnerId: 'owner-a',
    })).resolves.toBe(true);

    const [stopped] = await listPiSubagentRuns(fixture.root);
    expect(stopped?.state).toBe('stopped');
    expect(await readFile(path.join(fixture.runDir, 'status.json'), 'utf8')).toContain('"stopped"');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('leaves a run owned by another runtime alone at an account boundary', async () => {
    const fixture = await makeFixture({ hang: true, runtimeOwnerId: 'owner-a' });
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });

    await expect(stopForAccountBoundary(fixture.root, {
      runtimeOwnerId: 'owner-b',
      timeoutMs: 300,
    })).resolves.toBe(true);
    const [untouched] = await listPiSubagentRuns(fixture.root);
    expect(untouched?.state).toBe('running');

    await expect(controlPiSubagentRuns(fixture.root, untouched!.runId, 'stop')).resolves.toBe(1);
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('kills every launched child before publishing a mid-flight failure terminal', async () => {
    const fixture = await makeFixture({
      tasks: 3,
      concurrency: 2,
      hangOnMessage: 'task 2',
      poisonSessionDirIndex: 2,
      gateFinishOnPidCount: 2,
    });

    const failed = await waitFor(
      async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'failed' ? run : null;
      },
      undefined,
      'the runner to publish its mid-flight failure terminal',
    );

    expect(failed.tasks[1]).toMatchObject({ status: 'failed' });
    expect(failed.tasks[1]?.error).toMatch(/Runner failed before this child finished/i);
    expect(failed.tasks.every((task) => task.status !== 'running')).toBe(true);

    const pids = (await readFile(fixture.pidsFile, 'utf8'))
      .trim().split('\n').filter(Boolean).map((line) => Number(line));
    expect(pids.length).toBeGreaterThanOrEqual(2);
    await waitFor(
      async () => pids.every((pid) => {
        try {
          process.kill(pid, 0);
          return false;
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }) ? true : null,
      undefined,
      'every launched child process to be gone after the failure terminal',
    );

    await waitFor(
      async () => (fixture.child.exitCode !== null || fixture.child.signalCode !== null ? true : null),
      undefined,
      'the runner process to exit after publishing its failure terminal',
    );
    expect(fixture.child.exitCode).toBe(1);
  });

  it.skipIf(process.platform === 'win32')(
    'reaps its children and publishes a terminal status when SIGTERMed',
    async () => {
      const fixture = await makeFixture({ hang: true, surviveStdinEnd: true });
      await waitFor(
        async () => {
          const [run] = await listPiSubagentRuns(fixture.root);
          return run?.state === 'running' ? run : null;
        },
        undefined,
        'the runner to launch its hanging child',
      );
      const childPid = await waitFor(
        async () => {
          try {
            const pid = Number((await readFile(fixture.pidsFile, 'utf8')).trim().split('\n')[0]);
            return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
          } catch {
            return null;
          }
        },
        undefined,
        'the hanging child to record its pid',
      );
      expect(Number.isSafeInteger(childPid)).toBe(true);

      process.kill(fixture.child.pid!, 'SIGTERM');

      await waitFor(
        async () => {
          try {
            process.kill(childPid, 0);
            return null;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH' ? true : null;
          }
        },
        undefined,
        'the SIGTERMed runner to reap its own child',
      );

      const stopped = await waitFor(
        async () => {
          const [run] = await listPiSubagentRuns(fixture.root);
          return run?.state === 'stopped' ? run : null;
        },
        undefined,
        'the SIGTERMed runner to publish a terminal status',
      );
      expect(stopped.tasks[0]?.error).toMatch(/stopped by SIGTERM/i);
      await waitForClose(fixture.child, fixture.stderr);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'kills an unresponsive runner at the account boundary once its identity checks out',
    async () => {
      const fixture = await makeFixture({ hang: true, ignoreStopControl: true, runtimeOwnerId: 'owner-a' });
      const running = await waitFor(
        async () => {
          const [run] = await listPiSubagentRuns(fixture.root);
          return run?.state === 'running' ? run : null;
        },
        undefined,
        'the unresponsive runner to publish a running status',
      );
      expect(running.runnerScript).toContain(fixture.runId);
      expect(running.runnerPid).toBe(fixture.child.pid);

      await expect(stopForAccountBoundary(fixture.root, {
        runtimeOwnerId: 'owner-a',
        timeoutMs: 500,
      })).resolves.toBe(true);

      await waitFor(
        async () => {
          try {
            process.kill(fixture.child.pid!, 0);
            return null;
          } catch (error) {
            return (error as NodeJS.ErrnoException).code === 'ESRCH' ? true : null;
          }
        },
        undefined,
        'the unresponsive runner process to be gone',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'refuses to signal when the recorded pid is no longer that runner',
    async () => {
      const fixture = await makeFixture({ hang: true, ignoreStopControl: true, runtimeOwnerId: 'owner-a' });
      await waitFor(
        async () => {
          const [run] = await listPiSubagentRuns(fixture.root);
          return run?.state === 'running' ? run : null;
        },
        undefined,
        'the unresponsive runner to publish a running status',
      );
      const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
      });
      try {
        const statusPath = path.join(fixture.runDir, 'status.json');
        const status = JSON.parse(await readFile(statusPath, 'utf8')) as Record<string, unknown>;
        status.runnerPid = bystander.pid;
        await writeFile(statusPath, `${JSON.stringify(status)}\n`, { mode: 0o600 });

        await expect(stopForAccountBoundary(fixture.root, {
          runtimeOwnerId: 'owner-a',
          timeoutMs: 500,
        })).resolves.toBe(true);

        expect(() => process.kill(bystander.pid!, 0)).not.toThrow();
      } finally {
        bystander.kill('SIGKILL');
        try { process.kill(fixture.child.pid!, 'SIGKILL'); } catch { }
      }
    },
  );

  it('stops all owned children before removing durable files on parent deletion', async () => {
    const fixture = await makeFixture({ hang: true, tasks: 2 });
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    await expect(stopAndRemovePiSubagentRuns(fixture.root)).resolves.toBe(true);
    await expect(listPiSubagentRuns(fixture.root)).resolves.toEqual([]);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('stops one parallel child without stopping its siblings', async () => {
    const fixture = await makeFixture({ hang: true, tasks: 2 });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks.every((task) => task.status === 'running') ? run : null;
    });
    const firstChildId = running.tasks[0]?.childId;
    const secondChildId = running.tasks[1]?.childId;
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop', {
      childId: firstChildId,
    })).resolves.toBe(1);
    const partial = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.status === 'stopped' && run.tasks[1]?.status === 'running'
        ? run
        : null;
    });
    expect(partial.stopRequested).toBeUndefined();
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop', {
      childId: secondChildId,
    })).resolves.toBe(1);
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('queues direction for a not-yet-launched child and delivers it after the prompt', async () => {
    const fixture = await makeFixture({ hang: true, tasks: 2, concurrency: 1 });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.status === 'running' && run.tasks[1]?.status === 'queued' ? run : null;
    });
    const firstChildId = running.tasks[0]!.childId;
    const secondChildId = running.tasks[1]!.childId;
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
      childId: secondChildId,
      message: 'queued direction',
    })).resolves.toBe(1);
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop', {
      childId: firstChildId,
    })).resolves.toBe(1);
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[1]?.status === 'running' ? run : null;
    }, undefined, 'the queued child to launch');
    const commands = await waitFor(
      async () => {
        const parsed = await readCommandsIfPresent(fixture.commandsFile);
        return parsed?.some((command) => command.type === 'steer' && withoutControlMarker(command.message) === 'queued direction')
          ? parsed
          : null;
      },
      undefined,
      'the queued direction to reach the child after its prompt',
    );
    const secondPrompt = commands.findIndex((command) => command.type === 'prompt' && command.message === 'task 2');
    const queuedSteer = commands.findIndex((command) => command.type === 'steer' && withoutControlMarker(command.message) === 'queued direction');
    expect(secondPrompt).toBeGreaterThan(-1);
    expect(queuedSteer).toBeGreaterThan(secondPrompt);
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop', {
      childId: secondChildId,
    })).resolves.toBe(1);
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('stops a queued child without ever launching it', async () => {
    const fixture = await makeFixture({ hang: true, tasks: 2, concurrency: 1 });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.tasks[0]?.status === 'running' && run.tasks[1]?.status === 'queued' ? run : null;
    });
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop', {
      childId: running.tasks[1]!.childId,
    })).resolves.toBe(1);
    await expect(controlPiSubagentRuns(fixture.root, running.runId, 'stop', {
      childId: running.tasks[0]!.childId,
    })).resolves.toBe(1);
    const stopped = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    expect(stopped.tasks[1]).toMatchObject({ status: 'stopped', error: 'Stopped before launch.' });
    const argLines = (await readFile(fixture.argsFile, 'utf8')).trim().split('\n');
    expect(argLines).toHaveLength(1);
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('stops through the control protocol and records stopped instead of failed', async () => {
    const fixture = await makeFixture({ hang: true });
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'stop')).resolves.toBe(1);
    const stopped = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    expect(stopped.stopRequested).toBe(true);
    expect(stopped.tasks[0]?.status).toBe('stopped');
    await waitForClose(fixture.child, fixture.stderr);
  });

  it('retains a control file for the next poll instead of deleting it when sharing locks outlast one retry burst', async () => {
    const fixture = await makeFixture({ hang: true, transientControlReadFailures: 6 });
    await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    await expect(controlPiSubagentRuns(fixture.root, 'tool-fixture', 'stop')).resolves.toBe(1);
    const stopped = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'stopped' ? run : null;
    });
    expect(stopped.stopRequested).toBe(true);
    expect(stopped.tasks[0]?.status).toBe('stopped');
    await waitForClose(fixture.child, fixture.stderr);
  });

  async function checkSteeredEcho(fixture: Awaited<ReturnType<typeof makeFixture>>) {
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    try {
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
        message: 'check the billing totals',
      })).resolves.toBe(1);
      const transcript = await waitFor(async () => {
        const text = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
        return text.includes('echo-signal') ? text : null;
      });
      const shown = await projectedContents(fixture.root, running.runId);
      expect(shown.filter((content) => content === 'check the billing totals')).toHaveLength(1);
      expect(transcript).not.toContain('CINDY_CONTROL_REQUEST_ID');
      const commands = await readCommandsIfPresent(fixture.commandsFile);
      return { transcript, commands };
    } finally {
      await controlPiSubagentRuns(fixture.root, fixture.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  }

  it('shows a steered instruction once when the child echoes it back', async () => {
    const fixture = await makeFixture({ hang: true, echoSteer: true });
    const { commands } = await checkSteeredEcho(fixture);
    expect(commands?.find((command) => command.type === 'steer')?.message)
      .toMatch(/^check the billing totals\n<<CINDY_CONTROL_REQUEST_ID:[0-9a-f-]{36}:[0-9a-f]{16}>>$/);
  });

  it('keeps two steered instructions with the same words apart', async () => {
    const fixture = await makeFixture({ hang: true, echoSteer: true });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    try {
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
        message: 'same words',
      })).resolves.toBe(1);
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
        message: 'same words',
      })).resolves.toBe(1);
      const transcript = await waitFor(async () => {
        const text = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
        return countOccurrences(text, 'echo-signal') >= 2 ? text : null;
      });
      const shown = await projectedContents(fixture.root, running.runId);
      expect(shown.filter((content) => content === 'same words')).toHaveLength(2);
      expect(transcript).not.toContain('CINDY_CONTROL_REQUEST_ID');
    } finally {
      await controlPiSubagentRuns(fixture.root, fixture.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  });

  it('keeps the child echo when the child runs a bridge without the marker', async () => {
    const fixture = await makeFixture({ hang: true, echoSteer: true, legacyBridge: true });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    try {
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
        message: 'check the billing totals',
      })).resolves.toBe(1);
      const transcript = await waitFor(async () => {
        const text = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
        return text.includes('echo-signal') ? text : null;
      });
      const shown = await projectedContents(fixture.root, running.runId);
      expect(shown.filter((content) => content === 'check the billing totals')).toHaveLength(2);
      expect(transcript).not.toContain('CINDY_CONTROL_REQUEST_ID');
      const commands = await readCommandsIfPresent(fixture.commandsFile);
      expect(commands?.some((command) => command.type === 'steer' && command.message === 'check the billing totals')).toBe(true);
    } finally {
      await controlPiSubagentRuns(fixture.root, fixture.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  });

  it('sends plain text and keeps the child echo when the child bridge file cannot be read', async () => {
    const fixture = await makeFixture({ hang: true, echoSteer: true, bridgeFileMissing: true });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    try {
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', {
        message: 'check the billing totals',
      })).resolves.toBe(1);
      const transcript = await waitFor(async () => {
        const text = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
        return text.includes('echo-signal') ? text : null;
      });
      const shown = await projectedContents(fixture.root, running.runId);
      expect(shown.filter((content) => content === 'check the billing totals')).toHaveLength(2);
      expect(transcript).not.toContain('CINDY_CONTROL_REQUEST_ID');
      const commands = await readCommandsIfPresent(fixture.commandsFile);
      expect(commands?.some((command) => command.type === 'steer' && command.message === 'check the billing totals')).toBe(true);
    } finally {
      await controlPiSubagentRuns(fixture.root, fixture.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  });

  it('keeps steered text that merely looks like a control marker', async () => {
    const fixture = await makeFixture({ hang: true, echoSteer: true });
    const running = await waitFor(async () => {
      const [run] = await listPiSubagentRuns(fixture.root);
      return run?.state === 'running' ? run : null;
    });
    const steered = 'explain this marker <<CINDY_CONTROL_REQUEST_ID:3f1a2b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b:0123456789abcdef>>';
    try {
      await expect(controlPiSubagentRuns(fixture.root, running.runId, 'steer', { message: steered })).resolves.toBe(1);
      const transcript = await waitFor(async () => {
        const text = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
        return text.includes('echo-signal') ? text : null;
      });
      const shown = await projectedContents(fixture.root, running.runId);
      expect(shown.filter((content) => content === steered)).toHaveLength(1);
      expect(transcript).toContain(steered);
      expect(transcript).not.toContain('\\n<<CINDY_CONTROL_REQUEST_ID:');
      const keyFile = path.join(fixture.runDir, CONTROL_MARKER_KEY_FILENAME);
      expect(await readFile(keyFile, 'utf8')).toMatch(/^[0-9a-f]{32}\n?$/);
      if (process.platform !== 'win32') {
        expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
      }
    } finally {
      await controlPiSubagentRuns(fixture.root, fixture.runId, 'stop');
      await waitForClose(fixture.child, fixture.stderr);
    }
  });

  describe('disk write amplification guards', () => {
    async function readFsMetrics(
      file: string,
    ): Promise<Array<{ op: string; target?: string | null; to?: string; bytes?: number }>> {
      const text = await readFile(file, 'utf8');
      return text.trim().split('\n').filter(Boolean).map((line) => (
        JSON.parse(line) as { op: string; target?: string | null; to?: string; bytes?: number }
      ));
    }

    it('coalesces bursty status and transcript writes while preserving durable status fsync', async () => {
      const fixture = await makeFixture({
        instrumentFs: true,
        burstToolWaves: { waves: 12, perWave: 5, intervalMs: 15 },
      });
      const completed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);

      expect(completed.tasks[0]?.toolUses).toBe(60);
      expect(completed.tasks[0]?.output).toBe('fixture result');

      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      const statusFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('status.json.tmp-')).length;
      const resultFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('result.json.tmp-')).length;
      const statusRenames = metrics.filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      const transcriptOpens = metrics.filter((entry) => entry.op === 'transcript_open').length;
      const transcriptWrites = metrics.filter((entry) => entry.op === 'transcript_write').length;
      const transcriptAppends = metrics.filter((entry) => entry.op === 'transcript_append').length;
      const transcriptCloses = metrics.filter((entry) => entry.op === 'transcript_close').length;

      expect(statusRenames).toBeLessThanOrEqual(6);
      expect(statusFsyncs).toBe(statusRenames);
      expect(resultFsyncs).toBe(1);
      expect(transcriptAppends).toBe(0);
      expect(transcriptOpens).toBe(1);
      expect(transcriptCloses).toBe(1);
      expect(transcriptWrites).toBeGreaterThanOrEqual(1);
      expect(transcriptWrites).toBeLessThanOrEqual(10);

      const transcriptLines = (await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8'))
        .trim().split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; event?: { type?: string; toolName?: string } });
      const burstToolNames = transcriptLines
        .filter((entry) => entry.type === 'cindy.subagent.child_event' && entry.event?.type === 'tool_execution_start')
        .map((entry) => entry.event?.toolName);
      expect(burstToolNames).toHaveLength(60);
      expect(burstToolNames[0]).toBe('burst-tool-1');
      expect(burstToolNames[59]).toBe('burst-tool-60');
      expect(transcriptLines.some((entry) => entry.event?.type === 'agent_settled')).toBe(true);
    });

    it('coalesces a parallel wave of tool lifecycle requests into one status write', async () => {
      const fixture = await makeFixture({
        instrumentFs: true,
        toolLifecycleBurst: 60,
      });
      const pending = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        const requests = run?.tasks[0]?.pendingInternalRequests;
        return run?.state === 'running' && requests?.length === 60 ? requests : null;
      }, undefined, 'all lifecycle requests to be published in one batch');
      expect(new Set(pending.map((request) => request.id)).size).toBe(60);
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      const statusFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('status.json.tmp-')).length;
      const statusRenames = metrics.filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      expect(statusRenames).toBeLessThanOrEqual(4);
      expect(statusFsyncs).toBe(statusRenames);

      await expect(controlPiSubagentRuns(fixture.root, fixture.runId, 'stop')).resolves.toBe(1);
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'stopped' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);
    });

    it('coalesces a batch of tool lifecycle answers into one status write', async () => {
      const fixture = await makeFixture({
        instrumentFs: true,
        toolLifecycleBurst: 60,
      });
      const pending = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        const requests = run?.tasks[0]?.pendingInternalRequests;
        return run?.state === 'running' && requests?.length === 60 ? run : null;
      }, undefined, 'all lifecycle requests to be published before answering');
      const before = await readFsMetrics(fixture.fsMetricsFile);
      const renamesBefore = before
        .filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;

      await publishControlsAtomically(fixture.runDir, pending.tasks[0]!.pendingInternalRequests!.map((request) => ({
        action: 'approval',
        childId: pending.tasks[0]!.childId,
        approvalId: request.id,
        value: JSON.stringify({ decision: 'allow' }),
      })));
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.tasks[0] && !run.tasks[0].pendingInternalRequests ? run : null;
      }, undefined, 'the batch of lifecycle answers to clear the pending requests');

      const after = await readFsMetrics(fixture.fsMetricsFile);
      const renamesDelta = after
        .filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length - renamesBefore;
      expect(renamesDelta).toBe(1);

      await expect(controlPiSubagentRuns(fixture.root, fixture.runId, 'stop')).resolves.toBe(1);
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'stopped' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);
    });

    it('does not rewrite status.json for each parallel lane launch', async () => {
      const fixture = await makeFixture({
        tasks: 4,
        concurrency: 4,
        hang: true,
        instrumentFs: true,
        timeoutMs: 30_000,
      });
      const running = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'running' && run.tasks.length === 4
          && run.tasks.every((task) => task.toolUses === 1) ? run : null;
      }, undefined, 'all parallel tasks to report their first tool use');
      expect(running.tasks.every((task) => task.status === 'running')).toBe(true);
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      const statusFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('status.json.tmp-')).length;
      const statusRenames = metrics.filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      expect(statusRenames).toBeLessThanOrEqual(2);
      expect(statusFsyncs).toBe(statusRenames);

      await expect(controlPiSubagentRuns(fixture.root, fixture.runId, 'stop')).resolves.toBe(1);
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'stopped' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);
    });

    it('does not rewrite status.json for each parallel task completion', async () => {
      const outputText = 'parallel result '.repeat(2_048);
      const fixture = await makeFixture({
        tasks: 4,
        concurrency: 4,
        gateFinishOnPidCount: 4,
        outputText,
        instrumentFs: true,
        timeoutMs: 30_000,
      });
      const completed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      }, undefined, 'all parallel tasks to complete');
      await waitForClose(fixture.child, fixture.stderr);
      expect(completed.tasks).toHaveLength(4);
      expect(completed.tasks.every((task) => task.status === 'completed' && task.output === outputText)).toBe(true);
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      const statusFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('status.json.tmp-')).length;
      const statusRenames = metrics.filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      expect(statusRenames).toBeLessThanOrEqual(4);
      expect(statusFsyncs).toBe(statusRenames);
    });

    it('does not rewrite status.json for each parallel task rejected at launch', async () => {
      const fixture = await makeFixture({
        tasks: 4,
        concurrency: 4,
        profilePrompt: 'profile prompt. '.repeat(process.platform === 'win32' ? 3_000 : 9_000),
        instrumentFs: true,
      });
      const failed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'failed' ? run : null;
      }, undefined, 'all oversized parallel tasks to be rejected');
      await waitForClose(fixture.child, fixture.stderr);
      expect(failed.tasks).toHaveLength(4);
      expect(failed.tasks.every((task) => task.status === 'failed' && /spawn budget/i.test(task.error ?? ''))).toBe(true);
      expect(await readCommandsIfPresent(fixture.commandsFile)).toBeNull();
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      const statusFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('status.json.tmp-')).length;
      const statusRenames = metrics.filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      expect(statusRenames).toBeLessThanOrEqual(2);
      expect(statusFsyncs).toBe(statusRenames);
    });

    it('does not rewrite status.json for each parallel task failing proxy authentication', async () => {
      const fixture = await makeFixture({
        tasks: 4,
        concurrency: 4,
        proxySessionAuth: true,
        instrumentFs: true,
      });
      const failed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'failed' ? run : null;
      }, undefined, 'all parallel tasks to fail proxy authentication');
      await waitForClose(fixture.child, fixture.stderr);
      expect(failed.tasks).toHaveLength(4);
      expect(failed.tasks.every((task) => task.status === 'failed' && /proxy authentication/i.test(task.error ?? ''))).toBe(true);
      expect(await readCommandsIfPresent(fixture.argsFile)).toBeNull();
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      const statusFsyncs = metrics.filter((entry) => entry.op === 'fsync' && entry.target?.includes('status.json.tmp-')).length;
      const statusRenames = metrics.filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      expect(statusRenames).toBeLessThanOrEqual(2);
      expect(statusFsyncs).toBe(statusRenames);
    });

    it.each(['partial', 'zero', 'open'] as const)('keeps complete transcript lines after a transient %s write fault', async (fault) => {
      const fixture = await makeFixture({
        instrumentFs: true,
        transcriptWriteFault: fault,
        burstToolWaves: { waves: 2, perWave: 2, intervalMs: 320, toolNamePrefix: '工具-' },
        outputText: '最终结果',
      });
      const completed = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      }, undefined, 'the run to complete after the transient transcript write failure');
      await waitForClose(fixture.child, fixture.stderr);

      expect(completed.tasks[0]?.toolUses).toBe(4);
      expect(completed.tasks[0]?.output).toBe('最终结果');
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      expect(metrics.filter((entry) => entry.op === 'fault_' + fault)).toHaveLength(1);

      const raw = await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8');
      expect(raw.endsWith('\n')).toBe(true);
      const lines = raw.slice(0, -1).split('\n');
      expect(raw).not.toContain('\uFFFD');
      const parsed = lines.map((line) => JSON.parse(line) as {
        type?: string;
        event?: { type?: string; toolName?: string; command?: string };
      });
      expect(parsed.filter(({ event }) => event?.type === 'response' && event.command === 'prompt')).toHaveLength(1);
      const toolNames = parsed
        .filter((entry) => entry.type === 'cindy.subagent.child_event' && entry.event?.type === 'tool_execution_start')
        .map((entry) => entry.event?.toolName);
      expect(toolNames).toEqual(['工具-1', '工具-2', '工具-3', '工具-4']);
      expect(parsed.filter((entry) => entry.event?.type === 'agent_settled')).toHaveLength(1);
    });

    it.each(['control', 'partial-control'] as const)('shows a steer once after repeated %s write failures', async (fault) => {
      const fixture = await makeFixture({ hang: true, echoSteer: true, instrumentFs: true, transcriptWriteFault: fault });
      const { transcript, commands } = await checkSteeredEcho(fixture);
      const message = commands?.find((command) => command.type === 'steer')?.message;
      const metrics = await readFsMetrics(fixture.fsMetricsFile);
      if (fault === 'control') {
        expect(message).toBe('check the billing totals');
        expect(transcript).not.toContain('cindy.subagent.control');
      } else {
        expect(metrics.filter((entry) => entry.op === 'started_control')).toHaveLength(1);
        expect(message).toContain('<<CINDY_CONTROL_REQUEST_ID:');
        expect(transcript.trim().split('\n').map(line => JSON.parse(line).type)
          .filter(type => type === 'cindy.subagent.control')).toHaveLength(1);
      }
      expect(metrics.filter((entry) => entry.op === 'fault_control')).toHaveLength(2);
    });

    it('retries a failed transcript flush while a parallel tool stays idle', async () => {
      const fixture = await makeFixture({
        burstToolWaves: { waves: 1, perWave: 2, intervalMs: 0 },
        instrumentFs: true,
        transcriptWriteFault: 'idle-result',
        heartbeatMsOverride: 250,
      });
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.tasks[0]?.toolUses === 2 ? run : null;
      });
      const metrics = await waitFor(async () => {
        const entries = await readFsMetrics(fixture.fsMetricsFile);
        const fault = entries.findIndex(entry => entry.op === 'fault_result');
        return fault >= 0 && entries.slice(fault).filter(entry => entry.op === 'heartbeat_write').length >= 3
          ? entries : null;
      }, undefined, 'idle heartbeats after a failed result write');
      expect(metrics.filter(entry => entry.op === 'fault_result')).toHaveLength(2);
      const [run] = await listPiSubagentRuns(fixture.root);
      expect(run.state).toBe('running');
      const page = await readPiSubagentTranscriptPage(fixture.root, fixture.runId, { limit: 20 });
      expect(page.entries.filter(entry => entry.toolPhase === 'end').map(entry => entry.content)).toEqual(['first result']);
      await expect(controlPiSubagentRuns(fixture.root, fixture.runId, 'stop')).resolves.toBe(1);
      await waitForClose(fixture.child, fixture.stderr);
    });

    it('decouples idle heartbeats from status.json while advancing projected updatedAt', async () => {
      const fixture = await makeFixture({
        outputThenHang: true,
        outputText: 'idle payload '.repeat(2_048),
        instrumentFs: true,
        heartbeatMsOverride: 250,
      });
      const settled = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'running' && run.tasks[0]?.output?.startsWith('idle payload') ? run : null;
      });
      const metricsBeforeIdle = await readFsMetrics(fixture.fsMetricsFile);
      const statusRenamesBeforeIdle = metricsBeforeIdle
        .filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;

      const advanced = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run && run.updatedAt >= settled.updatedAt + 600 ? run : null;
      }, undefined, 'decoupled idle heartbeats to advance projected updatedAt');
      expect(advanced.updatedAt).toBeGreaterThan(settled.updatedAt);

      const metricsDuringIdle = await readFsMetrics(fixture.fsMetricsFile);
      const statusRenamesDuringIdle = metricsDuringIdle
        .filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      const heartbeatWrites = metricsDuringIdle.filter((entry) => entry.op === 'heartbeat_write');
      const heartbeatFsyncs = metricsDuringIdle
        .filter((entry) => entry.op === 'fsync' && entry.target?.includes('heartbeat.json')).length;

      expect(statusRenamesDuringIdle).toBe(statusRenamesBeforeIdle);
      expect(heartbeatWrites.length).toBeGreaterThanOrEqual(2);
      expect(heartbeatFsyncs).toBe(0);

      await expect(controlPiSubagentRuns(fixture.root, fixture.runId, 'stop')).resolves.toBe(1);
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'stopped' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);
      await expect(readFile(path.join(fixture.runDir, 'heartbeat.json'), 'utf8'))
        .rejects.toMatchObject({ code: 'ENOENT' });
    });

    it('skips rewriting status.json on no-op intermediate status flushes', async () => {
      const fixture = await makeFixture({
        hang: true,
        instrumentFs: true,
        heartbeatMsOverride: 5_000,
      });
      const initial = await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'running' && run.tasks[0]?.toolUses === 1 ? run : null;
      });
      const statusRenamesBefore = (await readFsMetrics(fixture.fsMetricsFile))
        .filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;

      await expect(controlPiSubagentRuns(fixture.root, initial.runId, 'steer', {
        message: 'noop-status-check-1',
      })).resolves.toBe(1);
      await expect(controlPiSubagentRuns(fixture.root, initial.runId, 'steer', {
        message: 'noop-status-check-2',
      })).resolves.toBe(1);
      await waitFor(async () => {
        const metrics = await readFsMetrics(fixture.fsMetricsFile);
        return metrics.some((entry) => entry.op === 'heartbeat_write') ? true : null;
      }, undefined, 'debounced no-op flush to touch heartbeat instead of rewriting status.json');

      const statusRenamesAfter = (await readFsMetrics(fixture.fsMetricsFile))
        .filter((entry) => entry.op === 'rename' && entry.to?.endsWith('status.json')).length;
      expect(statusRenamesAfter).toBe(statusRenamesBefore);

      await expect(controlPiSubagentRuns(fixture.root, initial.runId, 'stop')).resolves.toBe(1);
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'stopped' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);
    });

    it.skipIf(process.platform === 'win32')('flushes buffered transcript lines before exiting on SIGTERM', async () => {
      const fixture = await makeFixture({ hang: true, sigtermBufferedBurst: 25 });
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'running' ? run : null;
      });
      await expect(controlPiSubagentRuns(fixture.root, fixture.runId, 'steer', {
        message: 'emit-sigterm-burst',
      })).resolves.toBe(1);
      await waitFor(
        async () => readFile(fixture.burstAckFile, 'utf8').catch(() => null),
        undefined,
        'the runner to ingest the buffered burst before SIGTERM',
      );
      process.kill(fixture.child.pid!, 'SIGTERM');
      await waitForClose(fixture.child, fixture.stderr);

      const [stopped] = await listPiSubagentRuns(fixture.root);
      expect(stopped?.state).toBe('stopped');
      const transcriptLines = (await readFile(path.join(fixture.runDir, 'transcript.jsonl'), 'utf8'))
        .trim().split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; event?: { type?: string; toolName?: string } });
      const burstToolNames = transcriptLines
        .filter((entry) => entry.type === 'cindy.subagent.child_event' && entry.event?.type === 'tool_execution_start')
        .map((entry) => entry.event?.toolName);
      for (let i = 1; i <= 25; i += 1) {
        expect(burstToolNames).toContain(`sigterm-burst-${i}`);
      }
    });

    it('enforces MAX_TRANSCRIPT_BYTES and emits a valid truncation marker when transcript appends are buffered', async () => {
      const fixture = await makeFixture({
        burstToolWaves: { waves: 1, perWave: 40, intervalMs: 0 },
        maxTranscriptBytesOverride: 2048,
      });
      await waitFor(async () => {
        const [run] = await listPiSubagentRuns(fixture.root);
        return run?.state === 'completed' ? run : null;
      });
      await waitForClose(fixture.child, fixture.stderr);

      const raw = await readFile(path.join(fixture.runDir, 'transcript.jsonl'));
      expect(raw.byteLength).toBeGreaterThan(0);
      expect(raw.byteLength).toBeLessThanOrEqual(2048);
      const parsed = raw.toString('utf8').trim().split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string });
      expect(parsed.at(-1)?.type).toBe('cindy.subagent.transcript_truncated');

      const page = await readPiSubagentTranscriptPage(fixture.root, fixture.runId, { limit: 100 });
      expect(page.supported).toBe(true);
      expect(page.entries.some((entry) => entry.systemEvent?.kind === 'transcript-truncated')).toBe(true);
    });
  });
});

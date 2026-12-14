import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, until } from './run-dir.mts';
import type { HostConnectionSnapshot, Message, Projection } from './renderer.ts';

export function samePath(actual: string, expected: string, platform: NodeJS.Platform = process.platform) {
  const isWin = platform === 'win32';
  const pathApi = isWin ? path.win32 : path.posix;
  const canonical = (value: string) => {
    if (platform === process.platform) {
      try { return { real: true, value: realpathSync.native(value) }; } catch {}
    }
    return { real: false, value: pathApi.resolve(value) };
  };
  const left = canonical(actual);
  const right = canonical(expected);
  if (left.real !== right.real) return false;
  return isWin ? left.value.toLowerCase() === right.value.toLowerCase() : left.value === right.value;
}

const PACKAGED_MAIN_RENDERER_SEGMENTS = ['.vite', 'renderer', 'main_window', 'index.html'] as const;
export const CLEANUP_GRACE_MS = 30_000;

export function cleanupDeadline(deadline: number, now = Date.now(), graceMs = CLEANUP_GRACE_MS) {
  return Math.max(deadline, now + graceMs);
}

export function desktopPackageDest(runDir: string, platform: NodeJS.Platform = process.platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  return pathApi.join(runDir, platform === 'darwin' ? 'Applications' : 'desktop-package');
}

export function desktopLaunchPlatformOptions(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { args: string[]; env: Record<string, string> } {
  if (platform === 'linux') {
    return { args: ['--password-store=basic', '--no-sandbox'], env: {} };
  }
  if (platform === 'darwin' && env.CINDY_PACKAGED_ATTACH_OUTER_SANDBOX === '1') {
    return { args: ['--no-sandbox'], env: { ELECTRON_DISABLE_SANDBOX: '1' } };
  }
  return { args: [], env: {} };
}

export type AttachmentStage = 'cdp' | 'main-renderer' | 'preload-ready' | 'host-connection';

export function isExpectedHostConnection(
  state: HostConnectionSnapshot | null | undefined,
  expectedInstanceId: string,
  signedOut: boolean,
): boolean {
  if (!state) return false;
  if (!signedOut) {
    return state.status === 'connected' && state.connection > 0 && state.reason !== 'legacy';
  }
  return Boolean(
    expectedInstanceId
    && state.instanceId === expectedInstanceId
    && state.connection > 0
    && state.status !== 'authorization-required',
  );
}

export async function waitForAttachmentStage<T>(
  stage: Extract<AttachmentStage, 'preload-ready' | 'host-connection'>,
  label: string,
  deadline: number,
  wait: (timeoutMs: number) => Promise<T>,
): Promise<T> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    fail('deadline', `Timed out waiting for ${label} (${stage})`);
  }
  try {
    return await wait(remaining);
  } catch (error) {
    if (
      error instanceof Error
      && (error.name === 'TimeoutError' || /Timeout \d+ms exceeded/i.test(error.message))
    ) {
      fail('deadline', `Timed out waiting for ${label} (${stage})`);
    }
    throw error;
  }
}

export function formatDesktopAttachmentExit(
  stage: AttachmentStage | undefined,
  exit: { code: number | null; signal: NodeJS.Signals | null },
) {
  return stage
    ? `A1 Desktop exited during attachment (${stage}, code=${exit.code}, signal=${exit.signal})`
    : `A1 Desktop exited during attachment (code=${exit.code}, signal=${exit.signal})`;
}

const RENDER_PROCESS_GONE_REASONS = new Set([
  'clean-exit',
  'abnormal-exit',
  'killed',
  'crashed',
  'oom',
  'launch-failed',
  'integrity-failure',
  'memory-eviction',
] as const);

export type RenderProcessGoneReason =
  | 'none'
  | 'unknown'
  | 'clean-exit'
  | 'abnormal-exit'
  | 'killed'
  | 'crashed'
  | 'oom'
  | 'launch-failed'
  | 'integrity-failure'
  | 'memory-eviction';

export type DesktopWindowEvidence = {
  attached: boolean;
  refused: boolean;
  localWriter: boolean;
  mainWindowCreated: boolean;
  renderProcessGone: boolean;
  renderProcessGoneReason: RenderProcessGoneReason;
  uncaughtException: boolean;
  beforeQuit: boolean;
  singleInstanceRejected: boolean;
  moveToApplicationsFailed: boolean;
  authRecoveryRelaunch: boolean;
  sandboxApplyDenied: boolean;
};

export function parseDesktopWindowEvidence(
  mainLogs: string,
  desktopLog: string,
  baseUrl: string,
): DesktopWindowEvidence {
  const combined = desktopLog ? `${mainLogs}\n${desktopLog}` : mainLogs;
  const attached = mainLogs.includes('client mode: delegating to ' + baseUrl);
  const refused = mainLogs.includes('staying on the pinned instance');
  const localWriter = mainLogs.includes('localDb.ensureReady.ok') || mainLogs.includes('main-side _db released after worker takeover');
  const mainWindowCreated = mainLogs.includes('milestone main-window-created');
  const goneMatch = /\brender-process-gone:\s*reason=([^\s]+)/.exec(combined)
    ?? /\bbeginShutdown\b[^\n]*\breason=render-process-gone:([^\s]+)/.exec(combined);
  const renderProcessGone = Boolean(goneMatch);
  const rawReason = goneMatch?.[1];
  const renderProcessGoneReason: RenderProcessGoneReason = !renderProcessGone
    ? 'none'
    : (rawReason && (RENDER_PROCESS_GONE_REASONS as ReadonlySet<string>).has(rawReason)
      ? rawReason as RenderProcessGoneReason
      : 'unknown');
  const uncaughtException =
    combined.includes('uncaughtException — shutting down')
    || /\bbeginShutdown\b[^\n]*\breason=uncaughtException\b/.test(combined)
    || combined.includes('Uncaught Exception');
  const beforeQuit = combined.includes('before-quit received');
  const singleInstanceRejected =
    combined.includes('SINGLE_INSTANCE_OWNED')
    || combined.includes('single-instance lock scope');
  const moveToApplicationsFailed = combined.includes('moveToApplicationsFolder failed');
  const authRecoveryRelaunch = /auth-credential-recovery[^\n]*\brelaunch(?:ing|-failed)\b/.test(combined);
  const sandboxApplyDenied =
    /sandbox_apply[^\n]*Operation not permitted/i.test(combined)
    || /sandbox_init[^\n]*Operation not permitted/i.test(combined)
    || /Failed to initialize sandbox/i.test(combined)
    || /SeatbeltExecServer[^\n]*(?:sandbox|Operation not permitted)/i.test(combined);
  return {
    attached,
    refused,
    localWriter,
    mainWindowCreated,
    renderProcessGone,
    renderProcessGoneReason,
    uncaughtException,
    beforeQuit,
    singleInstanceRejected,
    moveToApplicationsFailed,
    authRecoveryRelaunch,
    sandboxApplyDenied,
  };
}

export function formatDesktopWindowEvidence(evidence: DesktopWindowEvidence) {
  return [
    `attached=${evidence.attached} pinnedRefusal=${evidence.refused} localWriter=${evidence.localWriter}`,
    `mainWindowCreated=${evidence.mainWindowCreated} renderProcessGone=${evidence.renderProcessGone} renderProcessGoneReason=${evidence.renderProcessGoneReason} uncaughtException=${evidence.uncaughtException} beforeQuit=${evidence.beforeQuit} singleInstanceRejected=${evidence.singleInstanceRejected} moveToApplicationsFailed=${evidence.moveToApplicationsFailed} authRecoveryRelaunch=${evidence.authRecoveryRelaunch} sandboxApplyDenied=${evidence.sandboxApplyDenied}`,
  ].join('\n') + '\n';
}

export function isPackagedMainRendererUrl(
  rawUrl: string,
  resourcesDir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!resourcesDir) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:' || parsed.search || rawUrl.split('#', 1)[0].includes('?')) {
    return false;
  }
  const isWin = platform === 'win32';
  let filePath: string;
  try {
    filePath = fileURLToPath(parsed, { windows: isWin });
  } catch {
    return false;
  }
  const pathApi = isWin ? path.win32 : path.posix;
  const entrySuffix = pathApi.sep + PACKAGED_MAIN_RENDERER_SEGMENTS.join(pathApi.sep);
  const matched = isWin
    ? filePath.toLowerCase().endsWith(entrySuffix.toLowerCase())
    : filePath.endsWith(entrySuffix);
  if (!matched) return false;
  const candidateAsar = filePath.slice(0, filePath.length - entrySuffix.length);
  if (!candidateAsar || candidateAsar.endsWith(pathApi.sep) || candidateAsar.endsWith('/')) {
    return false;
  }
  return samePath(candidateAsar, pathApi.join(resourcesDir, 'app.asar'), platform);
}

type SseFrame = { type?: string; sessionId?: string; id?: string; patch?: { title?: string };
  ownerStamp?: { dataOwnerId?: string; ownerGeneration?: number } };

function sseFrame(block: string): SseFrame | undefined {
  const data = /^data: ?(.+?)\r?$/m.exec(block)?.[1];
  if (!data) return undefined;
  try { return JSON.parse(data) as SseFrame; } catch { return undefined; }
}

export function writerDescendants(pid: number, rows: { pid: number; parent: number; name: string; pathError?: string }[]) {
  const queue = [pid];
  const visited = new Set(queue);
  const writers: number[] = [];
  for (const row of rows) {
    if (row.pid === pid && row.pathError) throw new Error(`A9 target process ${pid} path unreadable: ${row.pathError}`);
  }
  for (const parent of queue) {
    for (const row of rows) {
      if (row.parent !== parent || visited.has(row.pid)) continue;
      visited.add(row.pid);
      if (row.pathError) throw new Error(`A9 descendant process ${row.pid} path unreadable: ${row.pathError}`);
      queue.push(row.pid);
      if (/^(node|cindy-host)(\.exe)?$/i.test(path.basename(row.name))) writers.push(row.pid);
    }
  }
  return writers;
}

export function checkWriterFiles(names: string[], dbPrefix: string) {
  assert.ok(!names.some(name => name.startsWith(dbPrefix + '-') && /\.db(?:-wal|-shm|-journal)?$/.test(name)), 'A9 Desktop opened an owner database');
}

function ids(rows: Message[]) {
  return rows.map(row => {
    const { id, clientId } = row;
    assert.ok((typeof id === 'string' && id.length > 0) || Number.isSafeInteger(id), 'A6 missing message identifier');
    return JSON.stringify([id, clientId ?? null]);
  }).sort();
}

export function checkRetainedMessages(held: Message[], committed: Message[]) {
  const after = new Set(ids(committed));
  assert.ok(held.length > 0 && ids(held).every(id => after.has(id)), 'A6 history from the first window was lost');
}

export function compareSnapshot(expected: { messages: Message[]; queue: Projection }, actual: typeof expected) {
  assert.ok(expected.messages.length && expected.queue.pendingQueue.length === 1, 'A6 empty baseline');
  assert.deepEqual(ids(actual.messages), ids(expected.messages), 'A6 message identity changed');
  assert.deepEqual(actual.queue.pendingQueue.map(row => row.clientId), expected.queue.pendingQueue.map(row => row.clientId), 'A6 queued input changed');
}

type StreamState = { text: string; ended: boolean; failed: boolean };

function liveMarkerSequence(current: StreamState, stale: StreamState, session: string, title: string) {
  assert.ok(!current.ended && !stale.ended && !current.failed && !stale.failed, 'A8 subscription closed before private trigger');
  const marker = (state: StreamState) => {
    for (const block of state.text.split('\n\n').slice(0, -1)) {
      const frame = sseFrame(block);
      if (frame?.type === 'session_changed' && frame.sessionId === session && frame.patch?.title === title) {
        const seq = Number(/^id: (\d+)$/m.exec(block)?.[1]);
        assert.ok(Number.isSafeInteger(seq) && seq > 0, 'A8 marker needs a sequence');
        return seq;
      }
    }
  };
  const first = marker(current);
  const second = marker(stale);
  if (first === undefined || second === undefined) return undefined;
  assert.equal(first, second, 'A8 subscriptions saw different marker sequences');
  return first;
}

export async function triggerPrivateTerminal(current: StreamState, stale: StreamState, session: string, title: string,
  deadline: number, create: () => Promise<unknown>) {
  const seq = await until('both live subscriptions received the public marker', deadline, () =>
    liveMarkerSequence(current, stale, session, title));
  await create();
  return seq;
}

export async function assertSignedOutEventsRejected(
  host: { baseUrl: string; token: string },
  instanceId: string,
  deadline: number,
  instanceHeader = 'x-cindy-host-instance',
) {
  const response = await fetch(host.baseUrl + '/events?protocol=2', {
    method: 'GET',
    headers: {
      authorization: 'Bearer ' + host.token,
      [instanceHeader]: instanceId,
    },
    redirect: 'error',
    signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
  });
  const text = await response.text();
  assert.equal(response.status, 409, `A1 signed-out Host /events expected 409, got ${response.status}`);
  let body: { error?: unknown } | null = null;
  try { body = text ? JSON.parse(text) as { error?: unknown } : null; } catch {}
  assert.equal(body?.error, 'owner_runtime_unavailable', 'A1 signed-out Host /events must report owner_runtime_unavailable');
}

export function windowCoverage(signedOut: boolean) {
  if (signedOut) return { passed: ['A1', 'A7'], partial: [], manual: ['A2', 'A3', 'A4', 'A5', 'A6', 'A8', 'A9'] };
  return { passed: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'], partial: [], manual: [] };
}

export function privateTerminalExit(text: string, id: string, owner: string, generation: number, after: number) {
  return text.split('\n\n').slice(0, -1).some(block => {
    if (!(Number(/^id: (\d+)$/m.exec(block)?.[1]) > after)) return false;
    const frame = sseFrame(block);
    return frame?.type === 'terminal_exit' && frame.id === id && frame.ownerStamp?.dataOwnerId === owner &&
      frame.ownerStamp?.ownerGeneration === generation;
  });
}

export function checkHostIdentity(before: { hostPid: number; hostInstance: string; hostStarted: string },
  after: { pid?: number; instanceId?: string }, observedStart?: string) {
  assert.equal(after.pid, before.hostPid, 'A4 Host PID changed');
  assert.equal(after.instanceId, before.hostInstance, 'A4 Host instance changed');
  assert.equal(observedStart, before.hostStarted, 'A4 Host process replaced');
}

export function checkStaleSubscription(state: { text: string; ended: boolean; failed: boolean }, privateId: string) {
  assert.ok(state.ended && !state.failed, 'A8 stale subscription did not end normally');
  assert.ok(!state.text.includes(privateId), 'A8 private body visible to stale owner');
}

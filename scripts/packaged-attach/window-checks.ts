import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { until } from './run-dir.mts';
import type { Message, Projection } from './renderer.ts';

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

export function windowCoverage(signedOut: boolean) {
  if (signedOut) return { passed: ['A1', 'A7'], partial: ['A2-handshake'], manual: ['A2', 'A3', 'A4', 'A5', 'A6', 'A8', 'A9'] };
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

import { execFile, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

import type {
  SubagentControlAction,
  SubagentToolPhase,
  SubagentTranscriptEntry,
  SubagentTranscriptPageResponse,
} from '@cindy/maker-shared/subagent-workspace';
import {
  readWindowsProcessCommandLine,
  readWindowsProcessStartTimeSec,
  readWindowsRecoveryProcessInventory,
} from './windows-process-probe.js';

const RUN_DIR_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_STATUS_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_SIDECAR_BYTES = 512 * 1024;
const MAX_USAGE_SEGMENTS_BYTES = 4 * 1024 * 1024;
const MAX_HEARTBEAT_BYTES = 1024;
const OUTPUT_REF_RE = /^[A-Za-z0-9._-]{1,128}\.txt$/;
const MAX_TRANSCRIPT_BYTES = 50 * 1024 * 1024 + 4096;
const MAX_TRANSCRIPT_PAGE_SIZE = 200;
const MAX_TRANSCRIPT_ENTRY_CHARS = 32 * 1024;
const MAX_TOOL_INPUT_CHARS = 4 * 1024;
const MAX_TOOL_SUMMARY_ARG_CHARS = 120;
const STALE_HEARTBEAT_MS = 15_000;
const KILL_CONFIRM_ATTEMPTS = 5;
const KILL_CONFIRM_INTERVAL_MS = 200;
const RENAME_RETRY_ATTEMPTS = 10;
const RENAME_RETRY_STEP_MS = 25;
const RENAME_RETRY_MAX_MS = 100;
const READ_RETRY_ATTEMPTS = 5;
const READ_RETRY_STEP_MS = 10;
const READ_RETRY_MAX_MS = 50;
const OWN_PROCESS_START_TIME_SEC = Math.round(Date.now() / 1000 - process.uptime());
let controlWriteSequence = 0;

function containedParentSessionId(sessionId: string): string {
  const id = sessionId.trim();
  if (!id || id === '.' || id === '..' || /[\\/\0]/.test(id)) {
    throw new Error('unsafe PI Subagent parent session id');
  }
  return id;
}

export function piSubagentRunRoot(agentHome: string, sessionId: string): string {
  return path.join(agentHome, 'runtime', 'pi-subagent-runs', containedParentSessionId(sessionId));
}

export function piSubagentDeletedTombstonePath(agentHome: string, sessionId: string): string {
  return path.join(agentHome, 'runtime', 'pi-subagent-deleted', containedParentSessionId(sessionId));
}

export async function writePiSubagentDeletedTombstone(
  agentHome: string,
  sessionId: string,
): Promise<void> {
  const file = piSubagentDeletedTombstonePath(agentHome, sessionId);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const staging = `${file}.tmp-${process.pid}-${randomUUID()}`;
  await fs.writeFile(staging, `${JSON.stringify({
    version: 1,
    sessionId: containedParentSessionId(sessionId),
    deletedAt: Date.now(),
    hostPid: process.pid,
  })}\n`, { mode: 0o600 });
  try {
    await fs.rename(staging, file);
  } finally {
    await fs.rm(staging, { force: true }).catch(() => undefined);
  }
}

export function isPiSubagentDeletedTombstonePresent(agentHome: string, sessionId: string): boolean {
  try {
    lstatSync(piSubagentDeletedTombstonePath(agentHome, sessionId));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
}

export async function clearPiSubagentDeletedTombstone(
  agentHome: string,
  sessionId: string,
): Promise<void> {
  const file = piSubagentDeletedTombstonePath(agentHome, sessionId);
  try {
    await fs.unlink(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function copyStagedRipgrep(
  fromConfigHome: string,
  toConfigHome: string,
  fallbackSourcePath?: string,
): Promise<void> {
  const basename = process.platform === 'win32' ? 'rg.exe' : 'rg';
  const candidates = [path.join(fromConfigHome, 'bin', basename)];
  if (fallbackSourcePath && path.isAbsolute(fallbackSourcePath)) candidates.push(fallbackSourcePath);
  for (const source of candidates) {
    try {
      const sourceStat = await fs.stat(source);
      if (!sourceStat.isFile()) continue;
      const destDir = path.join(toConfigHome, 'bin');
      const dest = path.join(destDir, basename);
      await fs.mkdir(destDir, { recursive: true, mode: 0o700 });
      await fs.copyFile(source, dest, fsConstants.COPYFILE_FICLONE);
      if (process.platform !== 'win32') await fs.chmod(dest, 0o755);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
  }
}

export type PiSubagentRunState = 'queued' | 'running' | 'completed' | 'failed' | 'stopped';

export interface PiSubagentUsageSegmentStatus {
  id: string;
  model?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  requestedAt?: number;
}

export interface PiSubagentTaskStatus {
  childId: string;
  sessionId: string;
  agent: string;
  title?: string;
  task?: string;
  status: PiSubagentRunState;
  model?: string;
  thinking?: string;
  observedThinking?: string;
  toolUses?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: number;
  };
  usageSegments?: PiSubagentUsageSegmentStatus[];
  usageSegmentCount?: number;
  output?: string;
  outputRef?: string;
  outputTruncated?: boolean;
  resultReady?: boolean;
  error?: string;
  pendingApproval?: {
    id: string;
    method: string;
    title?: string;
    message?: string;
    placeholder?: string;
  };
  startedAt?: number;
  endedAt?: number;
}

export interface PiSubagentRunStatus {
  version: 1;
  runId: string;
  taskId: string;
  parentSessionId: string;
  runtimeOwnerId?: string;
  runnerInstanceId: string;
  runnerPid?: number;
  runnerScript?: string;
  interactiveOwner?: 'host' | 'extension';
  state: PiSubagentRunState;
  title?: string;
  description?: string;
  mode?: 'single' | 'parallel' | 'chain' | 'workflow';
  context?: 'fresh' | 'fork';
  startedAt: number;
  updatedAt: number;
  endedAt?: number;
  stopRequested?: boolean;
  timedOut?: boolean;
  toolUses?: number;
  totalTokens?: number;
  usage?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    cost?: number;
  };
  usageSegments?: PiSubagentUsageSegmentStatus[];
  usageSegmentCount?: number;
  transcriptPath?: string;
  resultPath?: string;
  tasks: PiSubagentTaskStatus[];
}

export interface PiSubagentRunDiagnostic {
  kind: 'corrupt' | 'stale';
  runId: string;
  taskId?: string;
  parentSessionId?: string;
  title?: string;
  description?: string;
  startedAt: number;
  updatedAt: number;
  message: string;
}

export type PiSubagentControlAction = 'stop' | 'steer' | 'follow_up' | 'approval';

export const PI_SUBAGENT_LAUNCH_FENCE_FILENAME = '.launch-fence.json';
const PI_SUBAGENT_LAUNCH_FENCE_PREFIX = '.launch-fence-';
const PI_SUBAGENT_LAUNCH_FENCE_SUFFIX = '.json';
const ATOMIC_STAGING_NAME_RE = /^(.+)\.tmp-(\d{1,10})-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type PiSubagentLaunchFenceArtifact =
  | { readonly kind: 'published' }
  | { readonly kind: 'staging'; readonly writerPid: number };

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const PUBLISHED_LAUNCH_FENCE_NAME_RE = new RegExp(
  `^${escapeRegExpLiteral(PI_SUBAGENT_LAUNCH_FENCE_PREFIX)}\\d{1,10}${escapeRegExpLiteral(PI_SUBAGENT_LAUNCH_FENCE_SUFFIX)}$`,
);

function isPublishedLaunchFenceName(entry: string): boolean {
  return entry === PI_SUBAGENT_LAUNCH_FENCE_FILENAME || PUBLISHED_LAUNCH_FENCE_NAME_RE.test(entry);
}

export function piSubagentLaunchFenceArtifact(entry: string): PiSubagentLaunchFenceArtifact | null {
  if (isPublishedLaunchFenceName(entry)) return { kind: 'published' };
  const staging = ATOMIC_STAGING_NAME_RE.exec(entry);
  if (!staging || !isPublishedLaunchFenceName(staging[1]!)) return null;
  return { kind: 'staging', writerPid: Number(staging[2]) };
}

interface PiSubagentLaunchFence {
  version: 1;
  hostPid: number;
  hostStartTimeSec?: number;
  leaseId?: string;
  createdAt: number;
}

const launchFenceLeases = new Map<string, { leaseId: string; holders: number }>();

const launchFenceDiskChain = new Map<string, Promise<void>>();

function queueLaunchFenceDiskWork<T>(file: string, work: () => Promise<T>): Promise<T> {
  const previous = launchFenceDiskChain.get(file) ?? Promise.resolve();
  const result = previous.then(work, work);
  const link = result.then(() => undefined, () => undefined);
  launchFenceDiskChain.set(file, link);
  void link.then(() => {
    if (launchFenceDiskChain.get(file) === link) launchFenceDiskChain.delete(file);
  });
  return result;
}

function piSubagentRunsRoot(agentHome: string): string {
  return path.join(agentHome, 'runtime', 'pi-subagent-runs');
}

function piSubagentAgentHomeFromRunRoot(runRoot: string): string {
  return path.dirname(path.dirname(path.dirname(runRoot)));
}

export function piSubagentLaunchFencePath(agentHome: string, hostPid = process.pid): string {
  return path.join(
    piSubagentRunsRoot(agentHome),
    `${PI_SUBAGENT_LAUNCH_FENCE_PREFIX}${hostPid}${PI_SUBAGENT_LAUNCH_FENCE_SUFFIX}`,
  );
}

function legacyLaunchFencePath(agentHome: string): string {
  return path.join(piSubagentRunsRoot(agentHome), PI_SUBAGENT_LAUNCH_FENCE_FILENAME);
}

function readLaunchFence(file: string): PiSubagentLaunchFence | null {
  return readLaunchFenceFile(file).fence ?? null;
}

function readLaunchFenceFile(
  file: string,
): { unreadable: boolean; fence?: PiSubagentLaunchFence } {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { unreadable: false };
    return { unreadable: true };
  }
  let fence: PiSubagentLaunchFence | null;
  try {
    fence = parseLaunchFence(JSON.parse(raw));
  } catch {
    return { unreadable: true };
  }
  return fence ? { unreadable: false, fence } : { unreadable: true };
}

function parseLaunchFence(value: unknown): PiSubagentLaunchFence | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1) return null;
  if (!Number.isSafeInteger(raw.hostPid) || (raw.hostPid as number) <= 0) return null;
  return {
    version: 1,
    hostPid: raw.hostPid as number,
    ...(Number.isSafeInteger(raw.hostStartTimeSec) && (raw.hostStartTimeSec as number) > 0
      ? { hostStartTimeSec: raw.hostStartTimeSec as number }
      : {}),
    ...(typeof raw.leaseId === 'string' && raw.leaseId ? { leaseId: raw.leaseId } : {}),
    createdAt: finiteNonNegative(raw.createdAt) ? raw.createdAt : 0,
  };
}

function fenceMatchesOwnIncarnation(fence: PiSubagentLaunchFence): boolean {
  if (fence.hostStartTimeSec === undefined) return true;
  return Math.abs(ownProcessStartTimeSec() - fence.hostStartTimeSec) <= OWNER_START_TIME_TOLERANCE_SEC;
}

export function isPiSubagentLaunchFenceActive(agentHome: string, hostPid: number): boolean {
  for (const file of [piSubagentLaunchFencePath(agentHome, hostPid), legacyLaunchFencePath(agentHome)]) {
    const read = readLaunchFenceFile(file);
    if (read.unreadable) {
      if (isProcessAlive(hostPid) !== false) return true;
      continue;
    }
    const fence = read.fence;
    if (!fence || fence.hostPid !== hostPid) continue;
    if (hostPid === process.pid && !fenceMatchesOwnIncarnation(fence)) continue;
    if (isProcessAlive(fence.hostPid) !== false) return true;
  }
  return false;
}

export async function acquirePiSubagentLaunchFence(agentHome: string): Promise<() => Promise<void>> {
  const file = piSubagentLaunchFencePath(agentHome);
  const existing = launchFenceLeases.get(file);
  const leaseId = existing?.leaseId ?? randomUUID();
  launchFenceLeases.set(file, { leaseId, holders: (existing?.holders ?? 0) + 1 });
  const dropReservation = async (): Promise<void> => {
    const lease = launchFenceLeases.get(file);
    if (!lease || lease.leaseId !== leaseId) return;
    if (lease.holders > 1) {
      launchFenceLeases.set(file, { leaseId, holders: lease.holders - 1 });
      return;
    }
    launchFenceLeases.delete(file);
    await queueLaunchFenceDiskWork(file, () => removeOwnedLaunchFenceFile(file, leaseId));
  };
  try {
    await queueLaunchFenceDiskWork(file, async () => {
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeAtomicJson(file, {
        version: 1,
        hostPid: process.pid,
        hostStartTimeSec: ownProcessStartTimeSec(),
        leaseId,
        createdAt: Date.now(),
      } satisfies PiSubagentLaunchFence);
    });
  } catch (error) {
    await dropReservation();
    throw error;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const lease = launchFenceLeases.get(file);
    if (lease && lease.leaseId === leaseId) {
      if (lease.holders > 1) {
        launchFenceLeases.set(file, { leaseId, holders: lease.holders - 1 });
        return;
      }
      launchFenceLeases.delete(file);
    }
    await queueLaunchFenceDiskWork(file, () => removeOwnedLaunchFenceFile(file, leaseId));
  };
}

async function removeOwnedLaunchFenceFile(file: string, leaseId: string): Promise<void> {
  const onDisk = readLaunchFence(file);
  if (onDisk?.leaseId !== undefined && onDisk.leaseId !== leaseId) return;
  await removeLaunchFenceFile(file);
}

const FENCE_UNLINK_RETRY_ATTEMPTS = 10;
const FENCE_UNLINK_RETRY_STEP_MS = 25;
const FENCE_UNLINK_RETRY_MAX_MS = 100;

async function removeLaunchFenceFile(file: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await fs.rm(file, { force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
      if (!transient || attempt >= FENCE_UNLINK_RETRY_ATTEMPTS - 1) return;
      await new Promise<void>((resolve) => {
        setTimeout(
          resolve,
          Math.min(FENCE_UNLINK_RETRY_MAX_MS, FENCE_UNLINK_RETRY_STEP_MS * (attempt + 1)),
        );
      });
    }
  }
}

export async function clearStalePiSubagentLaunchFence(agentHome: string): Promise<void> {
  const runsRoot = piSubagentRunsRoot(agentHome);
  let entries: string[];
  try {
    entries = await fs.readdir(runsRoot);
  } catch {
    return;
  }
  const fences = entries.flatMap((entry) => {
    const artifact = piSubagentLaunchFenceArtifact(entry);
    return artifact ? [{ entry, artifact }] : [];
  });
  await Promise.all(fences.map(async ({ entry, artifact }) => {
    const file = path.join(runsRoot, entry);
    await queueLaunchFenceDiskWork(file, async () => {
      let content: string;
      try {
        content = await fs.readFile(file, 'utf8');
      } catch (error) {
        return;
      }
      let fence: PiSubagentLaunchFence | null = null;
      let malformed = false;
      try {
        fence = parseLaunchFence(JSON.parse(content));
      } catch {
        malformed = true;
      }
      if (artifact.kind === 'staging') {
        if (fence ? await launchFenceOwnerAliveAsync(fence) : isProcessAlive(artifact.writerPid) !== false) return;
        await removeLaunchFenceFile(file);
        return;
      }
      if (malformed) {
        await removeLaunchFenceFile(file);
        return;
      }
      if (fence && await launchFenceOwnerAliveAsync(fence)) return;
      await removeLaunchFenceFile(file);
    });
  }));
}

async function launchFenceOwnerAliveAsync(fence: PiSubagentLaunchFence): Promise<boolean> {
  if (isProcessAlive(fence.hostPid) === false) return false;
  if (fence.hostStartTimeSec === undefined) return true;
  const startTimeSec = fence.hostPid === process.pid
    ? ownProcessStartTimeSec()
    : await readProcessStartTimeSecAsync(fence.hostPid);
  if (startTimeSec === null) return true;
  return Math.abs(startTimeSec - fence.hostStartTimeSec) <= OWNER_START_TIME_TOLERANCE_SEC;
}

interface TranscriptCursor {
  version: 1;
  runId: string;
  offset: number;
}

function finiteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isState(value: unknown): value is PiSubagentRunState {
  return value === 'queued'
    || value === 'running'
    || value === 'completed'
    || value === 'failed'
    || value === 'stopped';
}

function hasTaskIdentity(value: unknown): value is Pick<PiSubagentTaskStatus, 'childId' | 'sessionId' | 'agent'> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const task = value as Record<string, unknown>;
  return typeof task.childId === 'string' && task.childId.length > 0
    && typeof task.sessionId === 'string' && task.sessionId.length > 0
    && typeof task.agent === 'string' && task.agent.length > 0;
}

function parseUsageSegments(raw: unknown): PiSubagentUsageSegmentStatus[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const segments: PiSubagentUsageSegmentStatus[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const seg = entry as Record<string, unknown>;
    if (typeof seg.id !== 'string' || !seg.id.trim()) continue;
    const input = finiteNonNegative(seg.input) ? seg.input : 0;
    const output = finiteNonNegative(seg.output) ? seg.output : 0;
    const cacheRead = finiteNonNegative(seg.cacheRead) ? seg.cacheRead : 0;
    const cacheWrite = finiteNonNegative(seg.cacheWrite) ? seg.cacheWrite : 0;
    const cost = finiteNonNegative(seg.cost) ? seg.cost : 0;
    const model = typeof seg.model === 'string' && seg.model.trim() ? seg.model.trim() : undefined;
    const requestedAt =
      typeof seg.requestedAt === 'number' && Number.isFinite(seg.requestedAt) && seg.requestedAt > 0
        ? seg.requestedAt
        : undefined;
    segments.push({
      id: seg.id.trim(),
      ...(model ? { model } : {}),
      input,
      output,
      cacheRead,
      cacheWrite,
      cost,
      ...(requestedAt !== undefined ? { requestedAt } : {}),
    });
  }
  return segments;
}

function parseStatus(value: unknown, expectedRunId: string): PiSubagentRunStatus | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || raw.runId !== expectedRunId) return null;
  if (typeof raw.taskId !== 'string' || !raw.taskId) return null;
  if (typeof raw.parentSessionId !== 'string' || !raw.parentSessionId) return null;
  if (raw.runtimeOwnerId !== undefined && (typeof raw.runtimeOwnerId !== 'string' || !raw.runtimeOwnerId)) return null;
  if (typeof raw.runnerInstanceId !== 'string' || !raw.runnerInstanceId) return null;
  if (raw.runnerScript !== undefined && typeof raw.runnerScript !== 'string') return null;
  if (!isState(raw.state) || !finiteNonNegative(raw.startedAt) || !finiteNonNegative(raw.updatedAt)) return null;
  if (!Array.isArray(raw.tasks)) return null;
  const tasks: PiSubagentTaskStatus[] = [];
  for (const value of raw.tasks) {
    if (!hasTaskIdentity(value)) return null;
    const task = value as PiSubagentTaskStatus;
    if (!isState(task.status)) return null;
    const taskSegments = parseUsageSegments(task.usageSegments);
    const usageSegmentCount = finiteNonNegative(task.usageSegmentCount)
      ? Math.floor(task.usageSegmentCount)
      : undefined;
    const outputRef = typeof task.outputRef === 'string' && isSafeOutputRef(task.outputRef)
      ? task.outputRef
      : undefined;
    const { outputRef: _ignoredOutputRef, usageSegmentCount: _ignoredCount, ...restTask } = task;
    tasks.push({
      ...restTask,
      ...(outputRef ? { outputRef } : {}),
      ...(usageSegmentCount !== undefined ? { usageSegmentCount } : {}),
      ...(taskSegments !== undefined ? { usageSegments: taskSegments } : {}),
    });
  }
  const usageSegments = parseUsageSegments(raw.usageSegments);
  const usageSegmentCount = finiteNonNegative(raw.usageSegmentCount)
    ? Math.floor(raw.usageSegmentCount)
    : undefined;
  const { usageSegmentCount: _ignoredRootCount, ...restStatus } = value as PiSubagentRunStatus;
  return {
    ...restStatus,
    ...(usageSegmentCount !== undefined ? { usageSegmentCount } : {}),
    ...(usageSegments !== undefined ? { usageSegments } : {}),
    tasks,
  };
}

function isSafeOutputRef(value: unknown): value is string {
  return typeof value === 'string' && OUTPUT_REF_RE.test(value) && !value.startsWith('.');
}

class RunArtifactSizeChangedError extends Error {}

async function readBoundedRunFile(
  file: string,
  maxBytes: number,
  options: { allowAppendPrefix?: boolean } = {},
): Promise<string | null> {
  const allowAppendPrefix = options.allowAppendPrefix === true;
  for (let attempt = 0; ; attempt += 1) {
    try {
      const preflight = await fs.lstat(file);
      if (preflight.isSymbolicLink() || !preflight.isFile() || preflight.size > maxBytes) {
        return null;
      }
      const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
      const handle = await fs.open(file, openFlags);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > maxBytes) return null;
        const buffer = Buffer.allocUnsafe(allowAppendPrefix ? stat.size : stat.size + 1);
        let used = 0;
        while (used < buffer.length) {
          const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
          if (bytesRead === 0) break;
          used += bytesRead;
        }
        if (!allowAppendPrefix && used > stat.size) {
          throw new RunArtifactSizeChangedError('run artifact changed size while reading');
        }
        return buffer.toString('utf8', 0, used);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return null;
      if (
        (!isTransientFileShareError(error) && !(error instanceof RunArtifactSizeChangedError))
        || attempt >= READ_RETRY_ATTEMPTS - 1
      ) {
        return null;
      }
      await new Promise<void>((resolve) => setTimeout(
        resolve,
        Math.min(READ_RETRY_STEP_MS * (attempt + 1), READ_RETRY_MAX_MS),
      ));
    }
  }
}

function readBoundedRunFileSync(file: string, maxBytes: number): string | null {
  try {
    const preflight = lstatSync(file);
    if (preflight.isSymbolicLink() || !preflight.isFile() || preflight.size > maxBytes) return null;
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(file, openFlags);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) return null;
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let used = 0;
      while (used < buffer.length) {
        const bytesRead = readSync(fd, buffer, used, buffer.length - used, used);
        if (bytesRead === 0) break;
        used += bytesRead;
      }
      if (used > stat.size) return null;
      return buffer.toString('utf8', 0, used);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseHeartbeatPayload(rawText: string | null, expectedRunnerInstanceId: string): number | null {
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    if (
      parsed
      && typeof parsed === 'object'
      && !Array.isArray(parsed)
      && parsed.version === 1
      && parsed.runnerInstanceId === expectedRunnerInstanceId
      && finiteNonNegative(parsed.at)
    ) {
      return Math.floor(parsed.at);
    }
  } catch {
  }
  return null;
}

async function readHeartbeatTimestamp(runDir: string, expectedRunnerInstanceId: string): Promise<number | null> {
  return parseHeartbeatPayload(
    await readBoundedRunFile(path.join(runDir, 'heartbeat'), MAX_HEARTBEAT_BYTES),
    expectedRunnerInstanceId,
  );
}

function readHeartbeatTimestampSync(runDir: string, expectedRunnerInstanceId: string): number | null {
  return parseHeartbeatPayload(
    readBoundedRunFileSync(path.join(runDir, 'heartbeat'), MAX_HEARTBEAT_BYTES),
    expectedRunnerInstanceId,
  );
}

async function hydrateRunHeartbeat(runDir: string, status: PiSubagentRunStatus): Promise<PiSubagentRunStatus> {
  if (isPiSubagentTerminal(status.state)) return status;
  const heartbeatAt = await readHeartbeatTimestamp(runDir, status.runnerInstanceId);
  if (heartbeatAt !== null && heartbeatAt > status.updatedAt) {
    return { ...status, updatedAt: heartbeatAt };
  }
  return status;
}

function hydrateRunHeartbeatSync(runDir: string, status: PiSubagentRunStatus): PiSubagentRunStatus {
  if (isPiSubagentTerminal(status.state)) return status;
  const heartbeatAt = readHeartbeatTimestampSync(runDir, status.runnerInstanceId);
  if (heartbeatAt !== null && heartbeatAt > status.updatedAt) {
    return { ...status, updatedAt: heartbeatAt };
  }
  return status;
}

async function readUsageSegmentsSidecar(runDir: string): Promise<{
  all: PiSubagentUsageSegmentStatus[];
  byChild: Map<string, PiSubagentUsageSegmentStatus[]>;
} | null> {
  const rawText = await readBoundedRunFile(
    path.join(runDir, 'usage-segments.jsonl'),
    MAX_USAGE_SEGMENTS_BYTES,
    { allowAppendPrefix: true },
  );
  if (rawText === null) return null;
  const all: PiSubagentUsageSegmentStatus[] = [];
  const byChild = new Map<string, PiSubagentUsageSegmentStatus[]>();
  const seenIds = new Set<string>();
  for (const line of rawText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: Record<string, unknown>;
    try {
      const value = JSON.parse(trimmed) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      parsed = value as Record<string, unknown>;
    } catch {
      continue;
    }
    if (typeof parsed.childId !== 'string' || !parsed.childId) continue;
    const valid = parseUsageSegments([parsed.segment]);
    if (!valid || valid.length === 0) continue;
    const segment = valid[0]!;
    const key = `${parsed.childId}\0${segment.id}`;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    all.push(segment);
    const list = byChild.get(parsed.childId);
    if (list) list.push(segment);
    else byChild.set(parsed.childId, [segment]);
  }
  return { all, byChild };
}

async function isSafeOutputsDirectory(runDir: string): Promise<boolean> {
  const outputsDir = path.join(runDir, 'outputs');
  for (let attempt = 0; ; attempt += 1) {
    try {
      const stat = await fs.lstat(outputsDir);
      return !stat.isSymbolicLink() && stat.isDirectory();
    } catch (error) {
      if (!isTransientFileShareError(error) || attempt >= READ_RETRY_ATTEMPTS - 1) return false;
      await new Promise<void>((resolve) => setTimeout(
        resolve,
        Math.min(READ_RETRY_STEP_MS * (attempt + 1), READ_RETRY_MAX_MS),
      ));
    }
  }
}

async function hydrateRunStatus(runDir: string, status: PiSubagentRunStatus): Promise<PiSubagentRunStatus> {
  const withHeartbeat = await hydrateRunHeartbeat(runDir, status);
  const hasCounts = withHeartbeat.tasks.every((task) => typeof task.usageSegmentCount === 'number');
  const allZeroCounts = hasCounts && withHeartbeat.tasks.every((task) => task.usageSegmentCount === 0);
  const needSidecarOutputs = withHeartbeat.tasks.some(
    (task) => typeof task.output !== 'string' && isSafeOutputRef(task.outputRef),
  );
  const needSidecarSegments = withHeartbeat.usageSegments === undefined && !allZeroCounts;
  const hasInternalFields = withHeartbeat.usageSegmentCount !== undefined
    || withHeartbeat.tasks.some((task) => task.outputRef !== undefined || task.usageSegmentCount !== undefined);
  if (!needSidecarOutputs && !needSidecarSegments && !hasInternalFields) return withHeartbeat;

  const [sidecarSegments, outputsDirSafe]: [
    Awaited<ReturnType<typeof readUsageSegmentsSidecar>>,
    boolean,
  ] = await Promise.all([
    needSidecarSegments ? readUsageSegmentsSidecar(runDir) : Promise.resolve(null),
    needSidecarOutputs ? isSafeOutputsDirectory(runDir) : Promise.resolve(false),
  ]);
  const hydratedTasks: PiSubagentTaskStatus[] = needSidecarOutputs && outputsDirSafe
    ? await Promise.all(withHeartbeat.tasks.map(async (task): Promise<PiSubagentTaskStatus> => {
        if (typeof task.output === 'string' || !isSafeOutputRef(task.outputRef)) return task;
        const output = await readBoundedRunFile(path.join(runDir, 'outputs', task.outputRef), MAX_OUTPUT_SIDECAR_BYTES);
        return output !== null ? { ...task, output } : task;
      }))
    : withHeartbeat.tasks;

  const countsSatisfied = !hasCounts || (
    sidecarSegments !== null
    && hydratedTasks.every((task) => {
      const expected = task.usageSegmentCount ?? 0;
      if (expected === 0) return true;
      return (sidecarSegments.byChild.get(task.childId)?.length ?? 0) >= expected;
    })
  );
  const withholdUnattributedUsage = !isPiSubagentTerminal(withHeartbeat.state)
    && withHeartbeat.usageSegments === undefined
    && hasCounts
    && !allZeroCounts
    && !countsSatisfied;

  const attachedAll: PiSubagentUsageSegmentStatus[] = [];
  const tasks = hydratedTasks.map((task): PiSubagentTaskStatus => {
    const { outputRef: _dropRef, usageSegmentCount, usage: taskUsage, ...restTask } = task;
    const cleanTask: PiSubagentTaskStatus = withholdUnattributedUsage
      ? restTask
      : { ...restTask, ...(taskUsage !== undefined ? { usage: taskUsage } : {}) };
    if (cleanTask.usageSegments !== undefined) return cleanTask;
    if (!sidecarSegments || !countsSatisfied || allZeroCounts) return cleanTask;
    const childSegments = sidecarSegments.byChild.get(cleanTask.childId);
    if (!childSegments) return cleanTask;
    const sliced = typeof usageSegmentCount === 'number'
      ? childSegments.slice(0, usageSegmentCount)
      : childSegments;
    if (sliced.length === 0) return cleanTask;
    attachedAll.push(...sliced);
    return { ...cleanTask, usageSegments: sliced };
  });

  const resolvedUsageSegments = withHeartbeat.usageSegments !== undefined
    ? withHeartbeat.usageSegments
    : !sidecarSegments || !countsSatisfied || allZeroCounts
      ? undefined
      : hasCounts
        ? (attachedAll.length > 0 ? attachedAll : undefined)
        : (sidecarSegments.all.length > 0 ? sidecarSegments.all : undefined);

  const {
    usageSegmentCount: _dropRootCount,
    usage: rootUsage,
    totalTokens: rootTotalTokens,
    ...restStatus
  } = withHeartbeat;
  return {
    ...restStatus,
    ...(!withholdUnattributedUsage && rootUsage !== undefined ? { usage: rootUsage } : {}),
    ...(!withholdUnattributedUsage && rootTotalTokens !== undefined ? { totalTokens: rootTotalTokens } : {}),
    ...(resolvedUsageSegments ? { usageSegments: resolvedUsageSegments } : {}),
    tasks,
  };
}

function isTransientFileShareError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}

async function readSmallJsonOnce(file: string): Promise<{ value: unknown; mtimeMs: number }> {
  const preflight = await fs.lstat(file);
  if (preflight.isSymbolicLink() || !preflight.isFile() || preflight.size > MAX_STATUS_BYTES) {
    throw new Error('oversized, linked, or non-file subagent status');
  }
  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const handle = await fs.open(file, openFlags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_STATUS_BYTES) {
      throw new Error('oversized, linked, or non-file subagent status');
    }
    const buffer = Buffer.allocUnsafe(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await handle.read(buffer, used, buffer.length - used, used);
      if (bytesRead === 0) break;
      used += bytesRead;
    }
    if (used > stat.size) throw new Error('subagent status changed size while reading');
    return { value: JSON.parse(buffer.toString('utf8', 0, used)) as unknown, mtimeMs: stat.mtimeMs };
  } finally { await handle.close(); }
}

async function readSmallJsonWithMtime(file: string): Promise<{ value: unknown; mtimeMs: number }> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await readSmallJsonOnce(file);
    } catch (error) {
      if (!isTransientFileShareError(error) || attempt >= READ_RETRY_ATTEMPTS - 1) throw error;
      await new Promise<void>((resolve) => setTimeout(
        resolve,
        Math.min(READ_RETRY_STEP_MS * (attempt + 1), READ_RETRY_MAX_MS),
      ));
    }
  }
}

async function readSmallJson(file: string): Promise<unknown> {
  return (await readSmallJsonWithMtime(file)).value;
}

export function isPiSubagentTerminal(state: PiSubagentRunState): boolean {
  return state === 'completed' || state === 'failed' || state === 'stopped';
}

export const PI_SUBAGENT_ACTIVE_POLL_MS = 500;
export const PI_SUBAGENT_IDLE_POLL_MS = 2_000;

export async function* scanPiSubagentRuns(
  root: string,
  options: { latestPerTask?: boolean; onRead?: (status: PiSubagentRunStatus) => void | Promise<void> } = {},
): AsyncGenerator<PiSubagentRunStatus> {
  if (options.latestPerTask) {
    const newest = new Map<string, { runId: string; startedAt: number }>();
    for await (const status of scanPiSubagentRuns(root, { onRead: options.onRead })) {
      const previous = newest.get(status.taskId);
      if (!previous || status.startedAt > previous.startedAt
        || (status.startedAt === previous.startedAt && status.runId.localeCompare(previous.runId) > 0)) {
        newest.set(status.taskId, { runId: status.runId, startedAt: status.startedAt });
      }
    }
    for (const [taskId, selected] of newest) {
      let status: PiSubagentRunStatus | null;
      try {
        const runDir = path.join(root, selected.runId);
        const parsed = parseStatus(await readSmallJson(path.join(runDir, 'status.json')), selected.runId);
        status = parsed ? await hydrateRunStatus(runDir, parsed) : null;
      } catch { continue; }
      if (status?.taskId === taskId && status.startedAt === selected.startedAt
        && !await isPiSubagentRunStaleAsync(status, Date.now())) yield status;
    }
    return;
  }
  let directory: Awaited<ReturnType<typeof fs.opendir>>;
  try { directory = await fs.opendir(root); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for await (const entry of directory) {
    if (!entry.isDirectory() || !RUN_DIR_RE.test(entry.name)) continue;
    let status: PiSubagentRunStatus | null;
    try {
      const runDir = path.join(root, entry.name);
      const parsed = parseStatus(await readSmallJson(path.join(runDir, 'status.json')), entry.name);
      status = parsed ? await hydrateRunStatus(runDir, parsed) : null;
    } catch { continue; }
    if (status && !await isPiSubagentRunStaleAsync(status, Date.now())) {
      await options.onRead?.(status);
      yield status;
    }
  }
}

function posixPsArgs(pid: number): string[] {
  return ['-ww', '-p', String(pid), '-o', 'args='];
}

type CommandLineProbe =
  | { status: 'unreadable' }
  | { status: 'text'; text: string };

function commandLineFromStdout(stdout: unknown): CommandLineProbe {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  return text.length > 0 ? { status: 'text', text } : { status: 'unreadable' };
}

function readLinuxCmdline(pid: number): CommandLineProbe | null {
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`);
    const text = raw.toString('utf8').replace(/\0/g, ' ').trim();
    return text.length > 0 ? { status: 'text', text } : { status: 'unreadable' };
  } catch {
    return null;
  }
}

function readProcessCommandLine(pid: number): CommandLineProbe {
  if (process.platform === 'linux') {
    const fromProc = readLinuxCmdline(pid);
    if (fromProc) return fromProc;
  }
  if (process.platform === 'win32') {
    const fromWin32 = readWindowsProcessCommandLine(pid);
    if (fromWin32 !== undefined) return fromWin32;
  }
  try {
    const probe = process.platform === 'win32'
      ? spawnSync(
          'powershell.exe',
          [
            '-NoProfile', '-NonInteractive', '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ],
          { encoding: 'utf8', timeout: 5_000, windowsHide: true },
        )
      : spawnSync('ps', posixPsArgs(pid), {
          encoding: 'utf8',
          timeout: 5_000,
        });
    if (probe.error || probe.status !== 0) return { status: 'unreadable' };
    return commandLineFromStdout(probe.stdout);
  } catch {
    return { status: 'unreadable' };
  }
}

const execFileAsync = promisify(execFile);

const KILL_PROBE_TIMEOUT_MS = 1_000;

async function readProcessCommandLineAsync(pid: number): Promise<CommandLineProbe> {
  if (process.platform === 'linux') {
    const fromProc = readLinuxCmdline(pid);
    if (fromProc) return fromProc;
  }
  if (process.platform === 'win32') {
    const fromWin32 = readWindowsProcessCommandLine(pid);
    if (fromWin32 !== undefined) return fromWin32;
  }
  try {
    const { stdout } = process.platform === 'win32'
      ? await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile', '-NonInteractive', '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
          ],
          { encoding: 'utf8', timeout: KILL_PROBE_TIMEOUT_MS, windowsHide: true },
        )
      : await execFileAsync('ps', posixPsArgs(pid), {
          encoding: 'utf8',
          timeout: KILL_PROBE_TIMEOUT_MS,
        });
    return commandLineFromStdout(stdout);
  } catch {
    return { status: 'unreadable' };
  }
}

type PiSubagentRunnerPresence = 'gone' | 'running' | 'unverifiable';

function classifyRunnerCommandLine(
  commandLine: string,
  script: string,
): PiSubagentRunnerPresence {
  return commandLine.includes(script) ? 'running' : 'gone';
}

function classifyCommandLineProbe(
  probe: CommandLineProbe,
  script: string,
): PiSubagentRunnerPresence {
  if (probe.status === 'unreadable') return 'unverifiable';
  return classifyRunnerCommandLine(probe.text, script);
}

function resolveUnreadablePresence(pid: number): PiSubagentRunnerPresence {
  return isProcessAlive(pid) === false ? 'gone' : 'unverifiable';
}

export function verifyPiSubagentRunnerIdentity(status: PiSubagentRunStatus): boolean {
  const pid = status.runnerPid;
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) return false;
  const script = status.runnerScript;
  if (typeof script !== 'string' || script.length === 0) return false;
  return classifyCommandLineProbe(readProcessCommandLine(pid!), script) === 'running';
}

function classifyRunnerPresenceSync(status: PiSubagentRunStatus): PiSubagentRunnerPresence {
  const pid = status.runnerPid;
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) return 'gone';
  if (isProcessAlive(pid!) === false) return 'gone';
  const script = status.runnerScript;
  if (typeof script !== 'string' || script.length === 0) return 'unverifiable';
  const classified = classifyCommandLineProbe(readProcessCommandLine(pid!), script);
  return classified === 'unverifiable' ? resolveUnreadablePresence(pid!) : classified;
}

async function classifyRunnerPresence(status: PiSubagentRunStatus): Promise<PiSubagentRunnerPresence> {
  const pid = status.runnerPid;
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) return 'gone';
  if (isProcessAlive(pid!) === false) return 'gone';
  const script = status.runnerScript;
  if (typeof script !== 'string' || script.length === 0) return 'unverifiable';
  const classified = classifyCommandLineProbe(await readProcessCommandLineAsync(pid!), script);
  return classified === 'unverifiable' ? resolveUnreadablePresence(pid!) : classified;
}

export async function killVerifiedPiSubagentRunner(status: PiSubagentRunStatus): Promise<boolean> {
  const presence = await classifyRunnerPresence(status);
  if (presence === 'gone') return true;
  if (presence === 'unverifiable') return false;
  const pid = status.runnerPid!;
  if (process.platform === 'win32') {
    await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      timeout: 5_000,
    }).catch(() => undefined);
    try { process.kill(pid, 'SIGKILL'); } catch { }
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch { }
  }
  if (await waitUntilRunnerGone(status)) return true;
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGKILL'); } catch { }
    return waitUntilRunnerGone(status);
  }
  return false;
}

async function waitUntilRunnerGone(status: PiSubagentRunStatus): Promise<boolean> {
  for (let attempt = 0; attempt < KILL_CONFIRM_ATTEMPTS; attempt += 1) {
    if (await classifyRunnerPresence(status) === 'gone') return true;
    if (attempt === KILL_CONFIRM_ATTEMPTS - 1) break;
    await new Promise<void>((resolve) => setTimeout(resolve, KILL_CONFIRM_INTERVAL_MS));
  }
  return await classifyRunnerPresence(status) === 'gone';
}

export function piSubagentRuntimeOwnerId(hostPid: number, scopeId: string): string {
  return hostPid === process.pid
    ? `${hostPid}.${ownProcessStartTimeSec()}:${scopeId}`
    : `${hostPid}:${scopeId}`;
}

function ownProcessStartTimeSec(): number {
  return OWN_PROCESS_START_TIME_SEC;
}

export interface PiSubagentOwnerIdentity {
  pid: number;
  startTimeSec?: number;
}

export function piSubagentOwnerIdentity(
  runtimeOwnerId: string | undefined,
): PiSubagentOwnerIdentity | null {
  if (typeof runtimeOwnerId !== 'string' || runtimeOwnerId.length === 0) return null;
  const separator = runtimeOwnerId.indexOf(':');
  if (separator <= 0) return null;
  const host = runtimeOwnerId.slice(0, separator);
  const dot = host.indexOf('.');
  const pid = Number(dot < 0 ? host : host.slice(0, dot));
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  if (dot < 0) return { pid };
  const startTimeSec = Number(host.slice(dot + 1));
  return Number.isSafeInteger(startTimeSec) && startTimeSec > 0 ? { pid, startTimeSec } : { pid };
}

export function piSubagentOwnerHostPid(runtimeOwnerId: string | undefined): number | null {
  return piSubagentOwnerIdentity(runtimeOwnerId)?.pid ?? null;
}

export type PiSubagentControlOwnership = 'self' | 'orphaned' | 'unattributable' | 'foreign-live';

export function piSubagentControlOwnership(
  status: PiSubagentRunStatus,
  hostPid: number,
): PiSubagentControlOwnership {
  const identity = piSubagentOwnerIdentity(status.runtimeOwnerId);
  if (identity === null) return 'unattributable';
  if (identity.pid === hostPid && isOwnerInstanceAlive(identity)) return 'self';
  return isOwnerInstanceAlive(identity) ? 'foreign-live' : 'orphaned';
}

export type PiSubagentApprovalScope = 'own' | 'adopted' | 'refused';

export async function piSubagentApprovalScope(
  status: PiSubagentRunStatus,
  runtimeOwnerId: string,
  hostPid: number,
  parentSessionId: string | undefined,
): Promise<PiSubagentApprovalScope> {
  if (status.runtimeOwnerId === runtimeOwnerId) return 'own';
  if (!status.runtimeOwnerId) return 'refused';
  if (!parentSessionId || status.parentSessionId !== parentSessionId) return 'refused';
  const identity = piSubagentOwnerIdentity(status.runtimeOwnerId);
  if (identity === null) return 'refused';
  const alive = await isOwnerInstanceAliveAsync(identity);
  return identity.pid === hostPid || !alive ? 'adopted' : 'refused';
}

export function canHostControlPiSubagentRun(
  status: PiSubagentRunStatus,
  hostPid: number,
): boolean {
  return piSubagentControlOwnership(status, hostPid) !== 'foreign-live';
}

function isSweepableByHost(
  status: PiSubagentRunStatus | undefined,
  hostPid: number,
  memo?: ProcessStartTimeMemo,
): boolean {
  const identity = piSubagentOwnerIdentity(status?.runtimeOwnerId);
  if (identity === null) return true;
  if (identity.pid === hostPid) return true;
  return !isOwnerInstanceAlive(identity, memo);
}

function parseElapsedSeconds(text: string): number | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  const dash = trimmed.indexOf('-');
  const days = dash > 0 ? Number(trimmed.slice(0, dash)) : 0;
  const parts = (dash > 0 ? trimmed.slice(dash + 1) : trimmed).split(':').map(Number);
  if (!Number.isFinite(days) || days < 0) return null;
  if (parts.length < 2 || parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) {
    return null;
  }
  const [hours, minutes, seconds] = parts.length === 3 ? parts : [0, parts[0]!, parts[1]!];
  return days * 86_400 + hours! * 3_600 + minutes! * 60 + seconds!;
}

function probeProcessStartTimeSec(pid: number, now: number): number | null {
  try {
    if (process.platform === 'win32') {
      const fromWin32 = readWindowsProcessStartTimeSec(pid);
      if (fromWin32 !== undefined) return fromWin32;
      const probe = spawnSync(
        'powershell.exe',
        [
          '-NoProfile', '-NonInteractive', '-Command',
          `[int64]((Get-Process -Id ${pid}).StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalSeconds`,
        ],
        { encoding: 'utf8', timeout: 15_000, windowsHide: true },
      );
      if (probe.error || probe.status !== 0) return null;
      const match = (typeof probe.stdout === 'string' ? probe.stdout : '').match(/-?\d+/);
      const seconds = match ? Number(match[0]) : NaN;
      return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
    }
    const probe = spawnSync('ps', ['-p', String(pid), '-o', 'etime='], {
      encoding: 'utf8',
      timeout: 5_000,
    });
    if (probe.error || probe.status !== 0) return null;
    const elapsed = parseElapsedSeconds(typeof probe.stdout === 'string' ? probe.stdout : '');
    return elapsed === null ? null : Math.round(now / 1_000 - elapsed);
  } catch {
    return null;
  }
}

type ProcessStartTimeMemo = Map<number, number | null>;

const pendingProcessStartTimes = new Map<number, Promise<number | null>>();

function readProcessStartTimeSecAsync(pid: number): Promise<number | null> {
  if (process.platform === 'win32') {
    const fromWin32 = readWindowsProcessStartTimeSec(pid);
    if (fromWin32 !== undefined) return Promise.resolve(fromWin32);
  }
  const pending = pendingProcessStartTimes.get(pid);
  if (pending) return pending;
  const probe = (async (): Promise<number | null> => {
    try {
      if (process.platform === 'win32') {
        const { stdout } = await execFileAsync('powershell.exe', [
          '-NoProfile', '-NonInteractive', '-Command',
          `[int64]((Get-Process -Id ${pid}).StartTime.ToUniversalTime() - [datetime]'1970-01-01').TotalSeconds`,
        ], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
        const match = stdout.match(/-?\d+/);
        const seconds = match ? Number(match[0]) : NaN;
        return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : null;
      }
      const { stdout } = await execFileAsync('ps', ['-p', String(pid), '-o', 'etime='], {
        encoding: 'utf8', timeout: 5_000,
      });
      const elapsed = parseElapsedSeconds(stdout);
      return elapsed === null ? null : Math.round(Date.now() / 1_000 - elapsed);
    } catch {
      return null;
    }
  })();
  pendingProcessStartTimes.set(pid, probe);
  void probe.finally(() => {
    if (pendingProcessStartTimes.get(pid) === probe) pendingProcessStartTimes.delete(pid);
  });
  return probe;
}

async function isOwnerInstanceAliveAsync(
  identity: PiSubagentOwnerIdentity,
  startTimes?: ProcessStartTimeMemo,
): Promise<boolean> {
  if (isProcessAlive(identity.pid) === false) return false;
  if (identity.startTimeSec === undefined) return true;
  let startTimeSec = startTimes?.get(identity.pid);
  if (startTimeSec === undefined) {
    startTimeSec = identity.pid === process.pid
      ? ownProcessStartTimeSec()
      : await readProcessStartTimeSecAsync(identity.pid);
    startTimes?.set(identity.pid, startTimeSec);
  }
  if (isProcessAlive(identity.pid) === false) return false;
  return startTimeSec === null
    || Math.abs(startTimeSec - identity.startTimeSec) <= OWNER_START_TIME_TOLERANCE_SEC;
}

function readProcessStartTimeSec(pid: number, memo?: ProcessStartTimeMemo): number | null {
  const cached = memo?.get(pid);
  if (cached !== undefined) return cached;
  const startTimeSec = probeProcessStartTimeSec(pid, Date.now());
  memo?.set(pid, startTimeSec);
  return startTimeSec;
}

const OWNER_START_TIME_TOLERANCE_SEC = 5;

function isOwnerInstanceAlive(
  identity: PiSubagentOwnerIdentity,
  memo?: ProcessStartTimeMemo,
): boolean {
  if (isProcessAlive(identity.pid) === false) return false;
  if (identity.startTimeSec === undefined) return true;
  const startTimeSec = identity.pid === process.pid
    ? ownProcessStartTimeSec()
    : readProcessStartTimeSec(identity.pid, memo);
  if (startTimeSec === null) return true;
  return Math.abs(startTimeSec - identity.startTimeSec) <= OWNER_START_TIME_TOLERANCE_SEC;
}

function isProcessAlive(pid: number | undefined): boolean | null {
  if (!Number.isSafeInteger(pid) || (pid ?? 0) <= 0) return null;
  try {
    process.kill(pid!, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return true;
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    return null;
  }
}

const RUNNER_IDENTITY_TTL_MS = 10_000;
const RUNNER_IDENTITY_CACHE_MAX = 64;
const runnerIdentityCache = new Map<string, { at: number; presence: PiSubagentRunnerPresence }>();
const pendingRunnerIdentities = new Map<string, Promise<PiSubagentRunnerPresence>>();

function rememberRunnerPresence(key: string, presence: PiSubagentRunnerPresence): void {
  runnerIdentityCache.delete(key);
  runnerIdentityCache.set(key, { at: Date.now(), presence });
  while (runnerIdentityCache.size > RUNNER_IDENTITY_CACHE_MAX) {
    const oldest = runnerIdentityCache.keys().next().value;
    if (oldest === undefined) break;
    runnerIdentityCache.delete(oldest);
  }
}

function runnerPresenceForStale(status: PiSubagentRunStatus): PiSubagentRunnerPresence {
  const key = `${status.runnerPid}:${status.runnerScript}`;
  const now = Date.now();
  if (isProcessAlive(status.runnerPid) === false) {
    rememberRunnerPresence(key, 'gone');
    return 'gone';
  }
  const cached = runnerIdentityCache.get(key);
  if (cached && now - cached.at < RUNNER_IDENTITY_TTL_MS) return cached.presence;
  const presence = classifyRunnerPresenceSync(status);
  rememberRunnerPresence(key, presence);
  return presence;
}

async function runnerPresenceForStaleAsync(status: PiSubagentRunStatus): Promise<PiSubagentRunnerPresence> {
  const key = `${status.runnerPid}:${status.runnerScript}`;
  if (isProcessAlive(status.runnerPid) === false) {
    rememberRunnerPresence(key, 'gone');
    return 'gone';
  }
  const cached = runnerIdentityCache.get(key);
  if (cached && Date.now() - cached.at < RUNNER_IDENTITY_TTL_MS) return cached.presence;
  const pending = pendingRunnerIdentities.get(key);
  if (pending) return pending;
  const probe = (async () => {
    const classified = await classifyRunnerPresence(status);
    const presence = isProcessAlive(status.runnerPid) === false ? 'gone' : classified;
    rememberRunnerPresence(key, presence);
    return presence;
  })();
  pendingRunnerIdentities.set(key, probe);
  try { return await probe; }
  finally {
    if (pendingRunnerIdentities.get(key) === probe) pendingRunnerIdentities.delete(key);
  }
}

export function isPiSubagentRunStale(
  status: PiSubagentRunStatus,
  now = Date.now(),
): boolean {
  if (isPiSubagentTerminal(status.state)) return false;
  if (now - status.updatedAt <= STALE_HEARTBEAT_MS) return false;
  if (
    status.state === 'queued'
    && status.runnerInstanceId.startsWith('launch-pending-')
    && !Number.isSafeInteger(status.runnerPid)
  ) {
    const identity = piSubagentOwnerIdentity(status.runtimeOwnerId);
    if (identity !== null && isOwnerInstanceAlive(identity)) return false;
  }
  return runnerPresenceForStale(status) === 'gone';
}

async function isPiSubagentRunStaleAsync(
  status: PiSubagentRunStatus,
  now: number,
): Promise<boolean> {
  if (isPiSubagentTerminal(status.state) || now - status.updatedAt <= STALE_HEARTBEAT_MS) return false;
  if (status.state === 'queued' && status.runnerInstanceId.startsWith('launch-pending-')
    && !Number.isSafeInteger(status.runnerPid)) {
    const identity = piSubagentOwnerIdentity(status.runtimeOwnerId);
    if (identity !== null && await isOwnerInstanceAliveAsync(identity)) return false;
  }
  return await runnerPresenceForStaleAsync(status) === 'gone';
}

async function listRunDirectoryIds(root: string): Promise<string[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return entries
    .filter((entry) => entry.isDirectory() && RUN_DIR_RE.test(entry.name))
    .map((entry) => entry.name);
}

export async function countPiSubagentRunDirectories(root: string): Promise<number> {
  return (await listRunDirectoryIds(root)).length;
}

export async function listPiSubagentRunDirectoryIds(root: string): Promise<string[]> {
  return listRunDirectoryIds(root);
}

export async function listPiSubagentRuns(root: string): Promise<PiSubagentRunStatus[]> {
  const statuses: PiSubagentRunStatus[] = [];
  for await (const status of scanPiSubagentRuns(root)) statuses.push(status);
  return statuses.sort((left, right) => right.startedAt - left.startedAt || right.runId.localeCompare(left.runId));
}

export async function listPiSubagentRunDiagnostics(root: string): Promise<PiSubagentRunDiagnostic[]> {
  const runIds = await listRunDirectoryIds(root);
  const diagnostics: PiSubagentRunDiagnostic[] = [];
  for (const runId of runIds) {
    let parsedStatus: PiSubagentRunStatus | null = null;
    try {
      const runDir = path.join(root, runId);
      const parsed = parseStatus(await readSmallJson(path.join(runDir, 'status.json')), runId);
      parsedStatus = parsed ? await hydrateRunStatus(runDir, parsed) : null;
      if (parsedStatus && !await isPiSubagentRunStaleAsync(parsedStatus, Date.now())) continue;
    } catch {
    }
    if (parsedStatus) {
      diagnostics.push({
        kind: 'stale',
        runId,
        taskId: parsedStatus.taskId,
        parentSessionId: parsedStatus.parentSessionId,
        title: parsedStatus.title,
        description: parsedStatus.description,
        startedAt: parsedStatus.startedAt,
        updatedAt: parsedStatus.updatedAt,
        message: 'PI Subagent runner stopped unexpectedly. Its last durable state is shown for diagnosis, but controls are disabled.',
      });
      continue;
    }
    let config: Record<string, unknown> = {};
    try {
      const value = await readSmallJson(path.join(root, runId, 'config.json'));
      if (value && typeof value === 'object' && !Array.isArray(value)) config = value as Record<string, unknown>;
    } catch {
    }
    let updatedAt = 0;
    try { updatedAt = Math.floor((await fs.stat(path.join(root, runId))).mtimeMs); } catch { }
    diagnostics.push({
      kind: 'corrupt',
      runId,
      taskId: typeof config.taskId === 'string' ? config.taskId : undefined,
      parentSessionId: typeof config.parentSessionId === 'string' ? config.parentSessionId : undefined,
      title: typeof config.title === 'string' ? config.title : undefined,
      description: typeof config.description === 'string' ? config.description : undefined,
      startedAt: finiteNonNegative(config.startedAt) ? Math.floor(config.startedAt) : updatedAt,
      updatedAt,
      message: 'PI Subagent durable status is missing, corrupt, or oversized. The run was not resumed or signaled from disk metadata.',
    });
  }
  return diagnostics;
}

function clampTranscriptContent(value: string): string {
  if (value.length <= MAX_TRANSCRIPT_ENTRY_CHARS) return value;
  return `${value.slice(0, MAX_TRANSCRIPT_ENTRY_CHARS - 1)}…`;
}

function transcriptText(message: unknown): string {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return '';
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return '';
  return content
    .map((block) => {
      if (!block || typeof block !== 'object' || Array.isArray(block)) return '';
      const value = block as Record<string, unknown>;
      return value.type === 'text' && typeof value.text === 'string' ? value.text : '';
    })
    .join('');
}

function toolResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return '';
  const record = result as Record<string, unknown>;
  if (Array.isArray(record.content)) return transcriptText(record);
  if (typeof record.text === 'string') return record.text;
  if (typeof record.output === 'string') return record.output;
  return '';
}

const TOOL_SUMMARY_ARG_KEYS = [
  'file_path',
  'filePath',
  'path',
  'command',
  'cmd',
  'pattern',
  'query',
  'url',
  'file',
  'target',
  'name',
] as const;

function toolSummary(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return toolName;
  const record = args as Record<string, unknown>;
  for (const key of TOOL_SUMMARY_ARG_KEYS) {
    const value = record[key];
    if (typeof value !== 'string' && typeof value !== 'number') continue;
    const text = String(value).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const display = text.length > MAX_TOOL_SUMMARY_ARG_CHARS
      ? `${text.slice(0, MAX_TOOL_SUMMARY_ARG_CHARS - 1)}…`
      : text;
    return `${toolName}(${display})`;
  }
  return toolName;
}

function toolInputJson(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  let serialized: string;
  try {
    serialized = JSON.stringify(args);
  } catch {
    return undefined;
  }
  if (typeof serialized !== 'string' || serialized === '{}' || serialized === 'null') return undefined;
  return serialized.length > MAX_TOOL_INPUT_CHARS
    ? `${serialized.slice(0, MAX_TOOL_INPUT_CHARS - 1)}…`
    : serialized;
}

function controlAction(value: unknown): SubagentControlAction | undefined {
  return value === 'steer' || value === 'follow_up' || value === 'resume' || value === 'stop'
    ? value
    : undefined;
}

function transcriptEntry(
  runId: string,
  offset: number,
  rawLine: string,
): SubagentTranscriptEntry | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const occurredAt = finiteNonNegative(record.at) ? Math.floor(record.at) : 0;
  let role: SubagentTranscriptEntry['role'] = 'system';
  let content = '';
  let toolName: string | undefined;
  let childId: string | undefined;
  let toolCallId: string | undefined;
  let toolPhase: SubagentToolPhase | undefined;
  let inputJson: string | undefined;
  let isError: boolean | undefined;
  let action: SubagentControlAction | undefined;
  let systemEvent: SubagentTranscriptEntry['systemEvent'];
  let allowEmptyContent = false;
  if (record.type === 'cindy.subagent.control') {
    const control = record.control && typeof record.control === 'object' && !Array.isArray(record.control)
      ? record.control as Record<string, unknown>
      : {};
    childId = typeof control.childId === 'string' ? control.childId : undefined;
    action = controlAction(control.action);
    const message = typeof control.message === 'string' ? control.message.trim() : '';
    if (message) {
      role = 'parent';
      content = message;
    } else {
      role = 'system';
      if (action === 'stop') {
        content = 'A stop was requested from the parent task.';
        systemEvent = { kind: 'stop-requested' };
      } else {
        content = 'A control request was sent from the parent task.';
        systemEvent = { kind: 'control-requested' };
      }
    }
  } else if (record.type === 'cindy.subagent.stderr') {
    content = typeof record.text === 'string' ? record.text : '';
  } else if (record.type === 'cindy.subagent.stdout') {
    content = typeof record.line === 'string' ? record.line : '';
  } else if (record.type === 'cindy.subagent.control_error') {
    content = typeof record.message === 'string' ? record.message : '';
  } else if (record.type === 'cindy.subagent.transcript_truncated') {
    content = 'Transcript storage limit reached.';
    systemEvent = { kind: 'transcript-truncated' };
  } else if (record.type === 'cindy.subagent.child_event') {
    childId = typeof record.childId === 'string' ? record.childId : undefined;
    if (!record.event || typeof record.event !== 'object' || Array.isArray(record.event)) return null;
    const event = record.event as Record<string, unknown>;
    if (event.type === 'message_end') {
      const message = event.message && typeof event.message === 'object' && !Array.isArray(event.message)
        ? event.message as Record<string, unknown>
        : {};
      role = message.role === 'assistant' ? 'subagent' : message.role === 'user' ? 'parent' : 'system';
      content = transcriptText(message);
    } else if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end') {
      role = 'tool';
      toolName = typeof event.toolName === 'string' && event.toolName
        ? event.toolName
        : typeof event.name === 'string' && event.name
          ? event.name
          : undefined;
      toolCallId = typeof event.toolCallId === 'string' && event.toolCallId
        ? event.toolCallId
        : typeof event.toolUseId === 'string' && event.toolUseId
          ? event.toolUseId
          : undefined;
      if (event.type === 'tool_execution_start') {
        toolPhase = 'start';
        inputJson = toolInputJson(event.args);
        content = toolSummary(toolName ?? 'tool', event.args);
      } else {
        toolPhase = 'end';
        isError = event.isError === true;
        content = toolResultText(event.result);
        allowEmptyContent = true;
      }
    } else if (event.type === 'agent_end') {
      content = 'Subagent turn ended.';
      systemEvent = { kind: 'turn-ended' };
    } else if (event.type === 'response' && event.success === false) {
      if (typeof event.error === 'string' && event.error) {
        content = event.error;
      } else {
        content = 'PI rejected a child command.';
        systemEvent = { kind: 'command-refused' };
      }
    } else {
      return null;
    }
  } else {
    return null;
  }
  if (!allowEmptyContent && !content.trim()) return null;
  return {
    id: `${runId}:${offset}`,
    sequence: offset,
    role,
    content: clampTranscriptContent(content),
    occurredAt,
    ...(toolName ? { toolName } : {}),
    ...(childId ? { childId } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    ...(toolPhase ? { toolPhase } : {}),
    ...(inputJson ? { toolInputJson: inputJson } : {}),
    ...(isError === undefined ? {} : { isError }),
    ...(action ? { controlAction: action } : {}),
    ...(systemEvent ? { systemEvent } : {}),
  };
}

function decodeTranscriptCursor(
  raw: string | undefined,
  generations: readonly string[],
): { index: number; offset: number } {
  if (!raw) return { index: 0, offset: 0 };
  if (raw.length > 512) throw new Error('invalid PI Subagent transcript cursor');
  try {
    const value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as TranscriptCursor;
    const index = generations.indexOf(value.runId);
    if (
      value.version !== 1
      || index < 0
      || !Number.isSafeInteger(value.offset)
      || value.offset < 0
      || value.offset > MAX_TRANSCRIPT_BYTES
    ) throw new Error('invalid');
    return { index, offset: value.offset };
  } catch {
    throw new Error('invalid PI Subagent transcript cursor');
  }
}

function encodeTranscriptCursor(runId: string, offset: number): string {
  return Buffer.from(JSON.stringify({ version: 1, runId, offset } satisfies TranscriptCursor), 'utf8')
    .toString('base64url');
}

async function openTranscriptGeneration(
  root: string,
  runId: string,
): Promise<
  { kind: 'ok'; file: string; size: number }
  | { kind: 'unsupported' }
  | { kind: 'unreadable'; error: Error }
> {
  const file = path.join(root, runId, 'transcript.jsonl');
  let stat: import('node:fs').Stats;
  try {
    stat = await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'unsupported' };
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_TRANSCRIPT_BYTES) {
    return { kind: 'unreadable', error: new Error('oversized, linked, or non-file PI Subagent transcript') };
  }
  return { kind: 'ok', file, size: stat.size };
}

export async function readPiSubagentTranscriptPage(
  root: string,
  runId: string | readonly string[],
  options: { cursor?: string; limit?: number } = {},
): Promise<SubagentTranscriptPageResponse> {
  const generations = (typeof runId === 'string' ? [runId] : [...runId])
    .filter((id) => RUN_DIR_RE.test(id));
  if (generations.length === 0) return { supported: false, entries: [] };
  const sole = generations.length === 1;
  const requested = typeof options.limit === 'number' && Number.isFinite(options.limit)
    ? Math.floor(options.limit)
    : 50;
  const limit = Math.max(1, Math.min(MAX_TRANSCRIPT_PAGE_SIZE, requested));
  const position = decodeTranscriptCursor(options.cursor, generations);
  const entries: SubagentTranscriptEntry[] = [];
  let cursorIndex = position.index;
  let cursorOffset = position.offset;
  let more = false;
  for (let index = position.index; index < generations.length; index += 1) {
    if (entries.length >= limit) {
      more = true;
      break;
    }
    const generation = generations[index]!;
    const start = index === position.index ? position.offset : 0;
    const opened = await openTranscriptGeneration(root, generation);
    if (opened.kind !== 'ok') {
      if (sole) {
        if (opened.kind === 'unsupported') return { supported: false, entries: [] };
        throw opened.error;
      }
      entries.push({
        id: `${generation}:0`,
        sequence: 0,
        role: 'system',
        content: 'An earlier part of this conversation could not be read.',
        occurredAt: 0,
        systemEvent: { kind: 'generation-unreadable' },
      });
      cursorIndex = index + 1 < generations.length ? index + 1 : index;
      cursorOffset = 0;
      continue;
    }
    if (start > opened.size) throw new Error('PI Subagent transcript cursor exceeds file size');
    let offset = start;
    const input = createReadStream(opened.file, { encoding: 'utf8', start });
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        const lineOffset = offset;
        offset += Buffer.byteLength(line, 'utf8') + 1;
        const entry = transcriptEntry(generation, lineOffset, line);
        if (entry) entries.push(entry);
        if (entries.length >= limit) {
          lines.close();
          input.destroy();
          break;
        }
      }
    } finally {
      lines.close();
      input.destroy();
    }
    cursorIndex = index;
    cursorOffset = offset;
    if (offset < opened.size) {
      more = true;
      break;
    }
    if (entries.length >= limit && index < generations.length - 1) {
      more = true;
      break;
    }
  }
  const tailCursor = encodeTranscriptCursor(generations[cursorIndex]!, cursorOffset);
  return {
    supported: true,
    entries,
    ...(more ? { nextCursor: tailCursor } : {}),
    tailCursor,
  };
}

async function syncRunPath(file: string, flags: 'r' | 'r+'): Promise<void> {
  const handle = await fs.open(file, flags);
  try {
    await handle.sync();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOTSUP' && code !== 'ENOSYS' && code !== 'EROFS') throw error;
  } finally {
    await handle.close();
  }
}

async function writeAtomicRunFile(
  file: string,
  contents: string | Buffer,
  beforePublish?: () => Promise<void>,
  assertCurrent?: () => void,
): Promise<void> {
  const temp = `${file}.tmp-${process.pid}-${randomUUID()}`;
  assertCurrent?.();
  await fs.writeFile(temp, contents, { mode: 0o600 });
  try {
    await syncRunPath(temp, 'r+');
    for (let attempt = 0; ; attempt += 1) {
      await beforePublish?.();
      assertCurrent?.();
      try {
        await fs.rename(temp, file);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
        if (!transient || attempt >= RENAME_RETRY_ATTEMPTS - 1) throw error;
        await new Promise<void>((resolve) => setTimeout(
          resolve,
          Math.min(RENAME_RETRY_STEP_MS * (attempt + 1), RENAME_RETRY_MAX_MS),
        ));
      }
    }
    await fs.chmod(file, 0o600).catch(() => undefined);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function writeAtomicJson(file: string, value: unknown): Promise<void> {
  await writeAtomicRunFile(file, `${JSON.stringify(value)}\n`);
}

async function ensureExistingPrivateDirectory(parent: string, directory: string): Promise<void> {
  const parentStat = await fs.lstat(parent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error('PI Subagent run directory is unavailable');
  }
  try {
    await fs.mkdir(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const directoryStat = await fs.lstat(directory);
  if (directoryStat.isSymbolicLink() || !directoryStat.isDirectory()) {
    throw new Error('PI Subagent control directory is unavailable');
  }
  await fs.chmod(directory, 0o700).catch(() => undefined);
}

async function writeRunControl(
  root: string,
  runId: string,
  action: PiSubagentControlAction,
  options: {
    message?: string;
    childId?: string;
    approvalId?: string;
    confirmed?: boolean;
    value?: string;
  } = {},
): Promise<{ requestId: string; receiptFile: string }> {
  const requestId = randomUUID();
  const runDir = path.join(root, runId);
  const controlDir = path.join(runDir, 'controls');
  await ensureExistingPrivateDirectory(runDir, controlDir);
  const requestedAt = Date.now();
  controlWriteSequence = (controlWriteSequence + 1) % 1000;
  await writeAtomicJson(path.join(controlDir, `${requestId}.json`), {
    version: 1,
    seq: requestedAt * 1000 + controlWriteSequence,
    requestId,
    action,
    ...(options.message?.trim() ? { message: options.message.trim() } : {}),
    ...(options.childId ? { childId: options.childId } : {}),
    ...(options.approvalId ? { approvalId: options.approvalId } : {}),
    ...(typeof options.confirmed === 'boolean' ? { confirmed: options.confirmed } : {}),
    ...(typeof options.value === 'string' ? { value: options.value } : {}),
    acknowledge: true,
    requestedAt,
  });
  return {
    requestId,
    receiptFile: path.join(runDir, 'control-receipts', `${requestId}.json`),
  };
}

const CONTROL_RECEIPT_TIMEOUT_MS = 2_000;

async function readControlReceipt(receiptFile: string): Promise<boolean | 'missing' | 'transient'> {
  try {
    const value = await readSmallJson(receiptFile);
    await fs.rm(receiptFile, { force: true }).catch(() => undefined);
    return Boolean(
      value
      && typeof value === 'object'
      && !Array.isArray(value)
      && (value as Record<string, unknown>).accepted === true,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    if (isTransientFileShareError(error)) return 'transient';
    return false;
  }
}

async function waitForFinalControlReceipt(
  receiptFile: string,
  deadline: number,
): Promise<boolean> {
  for (;;) {
    const receipt = await readControlReceipt(receiptFile);
    if (typeof receipt === 'boolean') return receipt;
    if (receipt === 'missing') return false;
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

async function waitForControlReceipt(
  root: string,
  runId: string,
  receiptFile: string,
  timeoutMs = CONTROL_RECEIPT_TIMEOUT_MS,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const receipt = await readControlReceipt(receiptFile);
    if (typeof receipt === 'boolean') return receipt;
    let runnerStopped = false;
    try {
      const status = parseStatus(
        await readSmallJson(path.join(root, runId, 'status.json')),
        runId,
      );
      runnerStopped = !status || isPiSubagentTerminal(status.state) || isProcessAlive(status.runnerPid) === false;
    } catch (error) {
      if (!isTransientFileShareError(error)) runnerStopped = true;
    }
    if (runnerStopped) {
      return waitForFinalControlReceipt(receiptFile, deadline);
    }
    if (Date.now() >= deadline) return false;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

export async function syncPiSubagentPermissions(
  root: string,
  snapshot: unknown,
  runtimeOwnerId?: string,
  assertCurrent?: () => void,
): Promise<number> {
  const runs = (await listPiSubagentRuns(root)).filter((run) =>
    !isPiSubagentTerminal(run.state)
    && (runtimeOwnerId === undefined || run.runtimeOwnerId === runtimeOwnerId));
  let updated = 0;
  for (const run of runs) {
    try {
      await writeAtomicRunFile(path.join(root, run.runId, 'permission.json'), JSON.stringify(snapshot) + '\n', undefined, assertCurrent);
      updated += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return updated;
}

function matchesRunReference(run: PiSubagentRunStatus, reference: string): boolean {
  return run.taskId === reference || run.runId === reference;
}

export async function controlPiSubagentRuns(
  root: string,
  taskId: string,
  action: PiSubagentControlAction,
  options: {
    message?: string;
    childId?: string;
    approvalId?: string;
    confirmed?: boolean;
    value?: string;
    runtimeOwnerId?: string;
    beforeMailboxWrite?: () => boolean;
    onMailboxWritesSettled?: () => void;
  } = {},
): Promise<number> {
  const id = taskId.trim();
  if (!id) return 0;
  if ((action === 'steer' || action === 'follow_up') && !options.message?.trim()) {
    throw new Error(`${action} requires a non-empty message`);
  }
  if (
    action === 'approval'
    && (
      !options.approvalId
      || (
        typeof options.confirmed !== 'boolean'
        && (typeof options.value !== 'string' || options.value.length === 0 || options.value.length > 64)
      )
    )
  ) {
    throw new Error('approval requires approvalId and a confirmed or value response');
  }
  const runs = (await listPiSubagentRuns(root)).filter(
    (run) => {
      if (!matchesRunReference(run, id) || isPiSubagentTerminal(run.state)) return false;
      if (options.runtimeOwnerId !== undefined && run.runtimeOwnerId !== options.runtimeOwnerId) return false;
      if (!options.childId) return true;
      const task = run.tasks.find((candidate) => candidate.childId === options.childId);
      if (!task) return false;
      if (action === 'approval') {
        return task.pendingApproval?.id === options.approvalId;
      }
      if (action === 'steer' && task.resultReady === true) return false;
      return task.status === 'queued' || task.status === 'running';
    },
  );
  const written = await Promise.all(runs.map(async (run) => {
    if (options.beforeMailboxWrite && !options.beforeMailboxWrite()) return null;
    return { run, request: await writeRunControl(root, run.runId, action, options) };
  }));
  options.onMailboxWritesSettled?.();
  const outcomes = await Promise.all(written.map(async (entry) => {
    if (!entry) return false;
    if (isProcessAlive(entry.run.runnerPid) !== true) {
      return waitForFinalControlReceipt(entry.request.receiptFile, Date.now() + CONTROL_RECEIPT_TIMEOUT_MS);
    }
    return waitForControlReceipt(root, entry.run.runId, entry.request.receiptFile);
  }));
  return outcomes.filter(Boolean).length;
}

interface ResumeRunnerConfig {
  version: 1;
  runId: string;
  taskId: string;
  parentSessionId: string;
  runtimeOwnerId?: string;
  runDir: string;
  cwd: string;
  binary: string;
  binaryPrefixArgs?: string[];
  depth?: number;
  mode?: string;
  context?: string;
  title?: string;
  description?: string;
  concurrency?: number;
  timeoutMs?: number;
  tasks: Array<{
    childId: string;
    stepId?: string;
    sessionId: string;
    sessionDir: string;
    agent: string;
    title?: string;
    task: string;
    tools: string;
    profilePrompt: string;
    provider: string;
    model?: string;
    sourceProviderId?: string;
    proxySessionAuth?: boolean;
    thinking?: string;
    cwd?: string;
  }>;
}

interface PiSubagentResumeLaunch {
  launchRunner: (request: {
    runId: string;
    runDir: string;
    runnerFile: string;
    configFile: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<void>;
  env: NodeJS.ProcessEnv;
  runtimeOwnerId: string;
  assertWriteAuthority?: () => void;
  permissionSnapshot: unknown;
  runnerFallbackFile?: string;
  runtimeSnapshot?: {
    modelsJson: Buffer;
    bridgeSource: Buffer;
    runnerSource: Buffer;
    cacheRulesJson?: Buffer;
    settingsJson?: Buffer;
  };
}

const resumeOperationTails = new Map<string, Promise<void>>();

async function serializePiSubagentResume<T>(root: string, operation: () => Promise<T>): Promise<T> {
  const key = path.resolve(root);
  const previous = resumeOperationTails.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.then(() => gate);
  resumeOperationTails.set(key, tail);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (resumeOperationTails.get(key) === tail) resumeOperationTails.delete(key);
  }
}

const RESUME_CLAIM_FILENAME = 'resume.claim';

interface PiSubagentResumeClaim {
  version: 1;
  runtimeOwnerId?: string;
  hostPid: number;
  hostStartTimeSec?: number;
  claimedAt: number;
}

function parseResumeClaim(value: unknown): PiSubagentResumeClaim | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (raw.version !== 1 || !Number.isSafeInteger(raw.hostPid) || (raw.hostPid as number) <= 0) return null;
  return {
    version: 1,
    ...(typeof raw.runtimeOwnerId === 'string' ? { runtimeOwnerId: raw.runtimeOwnerId } : {}),
    hostPid: raw.hostPid as number,
    ...(Number.isSafeInteger(raw.hostStartTimeSec) && (raw.hostStartTimeSec as number) > 0
      ? { hostStartTimeSec: raw.hostStartTimeSec as number }
      : {}),
    claimedAt: finiteNonNegative(raw.claimedAt) ? raw.claimedAt : 0,
  };
}

export class PiSubagentResumeClaimedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiSubagentResumeClaimedError';
  }
}

const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV']);
const RESUME_CLAIM_READ_ATTEMPTS = 5;
const RESUME_CLAIM_READ_INTERVAL_MS = 100;

async function acquirePiSubagentResumeClaim(
  sourceDir: string,
  runtimeOwnerId: string | undefined,
  hostPid: number,
): Promise<(() => Promise<void>) | null> {
  const claimPath = path.join(sourceDir, RESUME_CLAIM_FILENAME);
  const payload = `${JSON.stringify({
    version: 1,
    ...(runtimeOwnerId ? { runtimeOwnerId } : {}),
    hostPid,
    hostStartTimeSec: ownProcessStartTimeSec(),
    claimedAt: Date.now(),
  })}\n`;
  const release = async (): Promise<void> => {
    await fs.rm(claimPath, { force: true }).catch(() => undefined);
  };

  const publishClaim = async (): Promise<void> => {
    const staging = `${claimPath}.pub-${process.pid}-${randomUUID()}`;
    await fs.writeFile(staging, payload, { mode: 0o600 });
    try {
      await fs.link(staging, claimPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!LINK_UNSUPPORTED_CODES.has(code ?? '')) throw error;
      await fs.writeFile(claimPath, payload, { mode: 0o600, flag: 'wx' });
    } finally {
      await fs.rm(staging, { force: true }).catch(() => undefined);
    }
  };

  const readSettledClaim = async (): Promise<PiSubagentResumeClaim | null> => {
    for (let attempt = 0; ; attempt += 1) {
      const claim = parseResumeClaim(await readSmallJson(claimPath).catch(() => null));
      if (claim) return claim;
      if (attempt >= RESUME_CLAIM_READ_ATTEMPTS - 1) return null;
      await new Promise<void>((resolve) => setTimeout(resolve, RESUME_CLAIM_READ_INTERVAL_MS));
    }
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await publishClaim();
      return release;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return null;
      if (code !== 'EEXIST') throw error;
    }
    const holder = await readSettledClaim();
    if (holder && await isOwnerInstanceAliveAsync({
      pid: holder.hostPid,
      ...(holder.hostStartTimeSec !== undefined ? { startTimeSec: holder.hostStartTimeSec } : {}),
    })) {
      throw new PiSubagentResumeClaimedError(
        'Another running Cindy instance is already resuming this Subagent generation.',
      );
    }
    if (attempt === 0) {
      await fs.rename(claimPath, `${claimPath}.stale-${process.pid}-${randomUUID()}`)
        .catch(() => undefined);
    }
  }
  throw new PiSubagentResumeClaimedError(
    'This Subagent generation is already being resumed.',
  );
}

function isResumeConfig(value: unknown, runId: string): value is ResumeRunnerConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const raw = value as Record<string, unknown>;
  return raw.version === 1
    && raw.runId === runId
    && typeof raw.taskId === 'string'
    && raw.taskId.length > 0
    && typeof raw.parentSessionId === 'string'
    && raw.parentSessionId.length > 0
    && typeof raw.cwd === 'string'
    && typeof raw.binary === 'string'
    && Array.isArray(raw.tasks)
    && raw.tasks.length > 0
    && raw.tasks.length <= 8
    && raw.tasks.every(hasTaskIdentity);
}

export class PiSubagentRunnerExitUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiSubagentRunnerExitUnconfirmedError';
  }
}

export class PiSubagentRunnerHostExitedError extends Error {
  readonly runnerExited = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'PiSubagentRunnerHostExitedError';
  }
}

export async function recordPiSubagentRunnerFailure(
  runDir: string,
  message: string,
): Promise<void> {
  const runId = path.basename(runDir);
  if (!RUN_DIR_RE.test(runId)) return;
  const [configValue, statusValue] = await Promise.all([
    readSmallJson(path.join(runDir, 'config.json')).catch(() => null),
    readSmallJson(path.join(runDir, 'status.json')).catch(() => null),
  ]);
  if (!isResumeConfig(configValue, runId)) return;
  const parsedCurrent = parseStatus(statusValue, runId);
  const current = parsedCurrent ? await hydrateRunStatus(runDir, parsedCurrent) : null;
  if (current && isPiSubagentTerminal(current.state)) return;

  const now = Date.now();
  const error = message.slice(0, 4_000);
  const preserveRootUsage = current?.usageSegments === undefined && parsedCurrent?.usageSegmentCount !== undefined;
  await writeAtomicJson(path.join(runDir, 'status.json'), {
    version: 1,
    runId,
    taskId: configValue.taskId,
    parentSessionId: configValue.parentSessionId,
    runtimeOwnerId: configValue.runtimeOwnerId,
    runnerInstanceId: `launch-error-${runId}`,
    state: 'failed',
    title: configValue.title,
    description: configValue.description,
    startedAt: current?.startedAt ?? now,
    updatedAt: now,
    endedAt: now,
    ...(preserveRootUsage
      ? {
          ...(parsedCurrent.usage !== undefined ? { usage: parsedCurrent.usage } : {}),
          ...(parsedCurrent.totalTokens !== undefined ? { totalTokens: parsedCurrent.totalTokens } : {}),
          usageSegmentCount: parsedCurrent.usageSegmentCount,
        }
      : {
          ...(current?.usage !== undefined ? { usage: current.usage } : {}),
          ...(current?.totalTokens !== undefined ? { totalTokens: current.totalTokens } : {}),
          ...(current?.usageSegments !== undefined ? { usageSegments: current.usageSegments } : {}),
        }),
    tasks: configValue.tasks.map((task) => {
      const previous = current?.tasks.find((candidate) => candidate.childId === task.childId);
      const rawPrevious = parsedCurrent?.tasks.find((candidate) => candidate.childId === task.childId);
      const taskAlreadyTerminal = previous
        && (previous.status === 'completed' || previous.status === 'failed' || previous.status === 'stopped');
      const preserveOutputRef = typeof previous?.output !== 'string' && isSafeOutputRef(rawPrevious?.outputRef)
        ? rawPrevious.outputRef
        : undefined;
      const preserveTaskUsage = previous?.usageSegments === undefined && rawPrevious?.usageSegmentCount !== undefined;
      return {
        ...(previous ?? {}),
        childId: task.childId,
        sessionId: task.sessionId,
        agent: task.agent,
        title: task.title,
        status: taskAlreadyTerminal ? previous.status : 'failed',
        ...(!taskAlreadyTerminal ? { error } : {}),
        ...(preserveOutputRef ? { outputRef: preserveOutputRef } : {}),
        ...(preserveTaskUsage
          ? {
              ...(rawPrevious.usage !== undefined ? { usage: rawPrevious.usage } : {}),
              usageSegmentCount: rawPrevious.usageSegmentCount,
            }
          : {}),
        endedAt: previous?.endedAt ?? now,
      };
    }),
  });
}

async function resumePiSubagentRunUnlocked(
  root: string,
  taskId: string,
  message: string,
  launch: PiSubagentResumeLaunch,
  childId?: string,
): Promise<string | null> {
  const followUp = message.trim();
  if (!taskId.trim() || !followUp || followUp.length > 32_000) {
    throw new Error('invalid PI Subagent resume request');
  }
  const runs = await listPiSubagentRuns(root);
  const source = runs.find((run) => matchesRunReference(run, taskId));
  if (!source || !isPiSubagentTerminal(source.state)) return null;
  if (runs.some((run) => run.taskId === source.taskId && !isPiSubagentTerminal(run.state))) return null;
  const sourceDir = path.join(root, source.runId);
  const releaseClaim = await acquirePiSubagentResumeClaim(
    sourceDir,
    launch.runtimeOwnerId,
    process.pid,
  );
  if (!releaseClaim) return null;
  try {
    return await resumeClaimedPiSubagentRun(
      root, source, sourceDir, followUp, launch, childId,
    );
  } finally {
    await releaseClaim();
  }
}

async function resumeClaimedPiSubagentRun(
  root: string,
  source: PiSubagentRunStatus,
  sourceDir: string,
  followUp: string,
  launch: PiSubagentResumeLaunch,
  childId?: string,
): Promise<string | null> {
  const [claimedRuns, claimedIds, claimedDiagnostics] = await Promise.all([
    listPiSubagentRuns(root),
    listRunDirectoryIds(root),
    listPiSubagentRunDiagnostics(root),
  ]);
  if (claimedRuns.some((run) => run.taskId === source.taskId && !isPiSubagentTerminal(run.state))) {
    return null;
  }
  const claimedStale = new Set(
    claimedDiagnostics.filter((diagnostic) => diagnostic.kind === 'stale').map((d) => d.runId),
  );
  const readable = new Set(claimedRuns.map((run) => run.runId));
  const unreadable = claimedIds.filter((runId) => !readable.has(runId) && !claimedStale.has(runId));
  if (unreadable.length > 0) {
    throw new PiSubagentResumeClaimedError(
      'This Subagent has a run whose state cannot be read right now, so resuming could start a second runner on the same session. Try again shortly.',
    );
  }
  const sourceConfigValue = await readSmallJson(path.join(sourceDir, 'config.json'));
  if (!isResumeConfig(sourceConfigValue, source.runId)) {
    throw new Error('PI Subagent resume config is unavailable');
  }
  const sourceConfig = sourceConfigValue;
  const selectedTasks = childId
    ? sourceConfig.tasks.filter((task) => task.childId === childId)
    : sourceConfig.tasks;
  if (selectedTasks.length === 0) return null;
  const canonicalRoot = await fs.realpath(root);
  const canonicalSourceDir = await fs.realpath(sourceDir);
  if (path.dirname(canonicalSourceDir) !== canonicalRoot) {
    throw new Error('PI Subagent resume source escaped its run root');
  }
  const canonicalSourcePrefix = `${canonicalSourceDir}${path.sep}`;
  for (const task of sourceConfig.tasks) {
    if (typeof task.sessionDir !== 'string' || task.sessionDir.length === 0) {
      throw new Error('PI Subagent resume session escaped its run root');
    }
    const sessionStat = await fs.lstat(task.sessionDir);
    const canonicalSessionDir = await fs.realpath(task.sessionDir);
    const canonicalSessionRunDir = path.dirname(canonicalSessionDir);
    const sessionRunStat = await fs.lstat(canonicalSessionRunDir);
    if (
      sessionStat.isSymbolicLink()
      || !sessionStat.isDirectory()
      || path.basename(canonicalSessionDir) !== 'sessions'
      || sessionRunStat.isSymbolicLink()
      || !sessionRunStat.isDirectory()
      || path.dirname(canonicalSessionRunDir) !== canonicalRoot
      || !RUN_DIR_RE.test(path.basename(canonicalSessionRunDir))
    ) {
      throw new Error('PI Subagent resume session escaped its source run');
    }
  }
  const sourceConfigHome = path.join(sourceDir, 'pi-home');
  const sourceModelsFile = path.join(sourceConfigHome, 'models.json');
  const sourceBridgeFile = path.join(sourceDir, 'cindy-bridge.ts');
  const sourceRunnerFile = path.join(sourceDir, 'runner.cjs');
  const [configHomeStat, modelsStat, bridgeStat, canonicalConfigHome, canonicalModelsFile, canonicalBridgeFile] = await Promise.all([
    fs.lstat(sourceConfigHome),
    fs.lstat(sourceModelsFile),
    fs.lstat(sourceBridgeFile),
    fs.realpath(sourceConfigHome),
    fs.realpath(sourceModelsFile),
    fs.realpath(sourceBridgeFile),
  ]);
  if (
    configHomeStat.isSymbolicLink()
    || !configHomeStat.isDirectory()
    || !canonicalConfigHome.startsWith(canonicalSourcePrefix)
    || modelsStat.isSymbolicLink()
    || !modelsStat.isFile()
    || modelsStat.size > MAX_STATUS_BYTES
    || !canonicalModelsFile.startsWith(canonicalSourcePrefix)
    || bridgeStat.isSymbolicLink()
    || !bridgeStat.isFile()
    || bridgeStat.size > MAX_STATUS_BYTES
    || !canonicalBridgeFile.startsWith(canonicalSourcePrefix)
  ) {
    throw new Error('PI Subagent resume runtime artifacts escaped their source run');
  }
  let selectedRunnerFile = sourceRunnerFile;
  let runnerStat: import('node:fs').Stats;
  try {
    runnerStat = await fs.lstat(sourceRunnerFile);
  } catch (error) {
    if (!launch.runnerFallbackFile || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    selectedRunnerFile = launch.runnerFallbackFile;
    runnerStat = await fs.lstat(selectedRunnerFile);
  }
  if (runnerStat.isSymbolicLink() || !runnerStat.isFile() || runnerStat.size > MAX_STATUS_BYTES) {
    throw new Error('PI Subagent resume runner is linked, oversized, or unavailable');
  }
  const [modelsJson, bridgeSource, runnerSource] = launch.runtimeSnapshot
    ? [
        launch.runtimeSnapshot.modelsJson,
        launch.runtimeSnapshot.bridgeSource,
        launch.runtimeSnapshot.runnerSource,
      ]
    : await Promise.all([
        fs.readFile(sourceModelsFile),
        fs.readFile(sourceBridgeFile),
        fs.readFile(selectedRunnerFile),
      ]);
  JSON.parse(modelsJson.toString('utf8'));
  let cacheRules = launch.runtimeSnapshot?.cacheRulesJson;
  if (cacheRules && cacheRules.byteLength > 256 * 1024) {
    throw new Error('PI Subagent resume cache rules escaped their source run');
  }
  if (!launch.runtimeSnapshot) {
    try {
      const sourceCacheRules = path.join(sourceConfigHome, 'pi-cache-compatibility.json');
      const [info, canonical] = await Promise.all([fs.lstat(sourceCacheRules), fs.realpath(sourceCacheRules)]);
      if (info.isSymbolicLink() || !info.isFile() || info.size > 256 * 1024
        || path.dirname(canonical) !== canonicalConfigHome) {
        throw new Error('PI Subagent resume cache rules escaped their source run');
      }
      cacheRules = await fs.readFile(sourceCacheRules);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  let settingsJson = launch.runtimeSnapshot?.settingsJson;
  if (settingsJson === undefined) {
    const sourceSettingsFile = path.join(sourceConfigHome, 'settings.json');
    try {
      const [info, canonical] = await Promise.all([fs.lstat(sourceSettingsFile), fs.realpath(sourceSettingsFile)]);
      if (info.isSymbolicLink() || !info.isFile() || info.size > MAX_STATUS_BYTES
        || path.dirname(canonical) !== canonicalConfigHome) {
        throw new Error('PI Subagent resume settings escaped their source run');
      }
      settingsJson = await fs.readFile(sourceSettingsFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  if (settingsJson && settingsJson.byteLength > MAX_STATUS_BYTES) {
    throw new Error('PI Subagent resume settings escaped their source run');
  }
  const settings = settingsJson ? JSON.parse(settingsJson.toString('utf8')) : {};
  const shellSettings: Record<string, string> = {};
  for (const key of ['shellPath', 'shellCommandPrefix']) {
    const value = settings && settings[key];
    if (typeof value === 'string' && value.trim()) shellSettings[key] = value;
  }
  const runId = randomUUID();
  const runDir = path.join(root, runId);
  const childConfigHome = path.join(runDir, 'pi-home');
  const bridgeExtension = path.join(runDir, 'cindy-bridge.ts');
  const permissionFile = path.join(runDir, 'permission.json');
  const runnerFile = path.join(runDir, 'runner.cjs');
  const config: ResumeRunnerConfig & Record<string, unknown> = {
    ...sourceConfig,
    runId,
    runDir,
    childConfigHome,
    bridgeExtension,
    permissionFile,
    title: sourceConfig.title,
    description: followUp,
    runtimeOwnerId: launch.runtimeOwnerId,
    interactiveOwner: 'host',
    parentPid: undefined,
    mode: selectedTasks.length > 1 ? 'parallel' : 'single',
    tasks: selectedTasks.map((task, index) => ({
      ...task,
      childId: `${runId}-${index + 1}`,
      stepId: `resume-${index + 1}`,
      dependsOn: [],
      task: followUp,
      sessionDir: task.sessionDir,
    })),
  };
  const launchStartedAt = Date.now();
  try {
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    launch.assertWriteAuthority?.();
    await writeAtomicJson(path.join(runDir, 'status.json'), {
      version: 1,
      runId,
      taskId: sourceConfig.taskId,
      parentSessionId: sourceConfig.parentSessionId,
      runtimeOwnerId: launch.runtimeOwnerId,
      runnerInstanceId: `launch-pending-${runId}`,
      state: 'queued',
      title: config.title,
      description: config.description,
      startedAt: launchStartedAt,
      updatedAt: launchStartedAt,
      tasks: config.tasks.map((task) => ({
        childId: task.childId,
        sessionId: task.sessionId,
        agent: task.agent,
        title: task.title,
        status: 'queued',
      })),
    });
    launch.assertWriteAuthority?.();
    const agentHome = piSubagentAgentHomeFromRunRoot(root);
    if (isPiSubagentLaunchFenceActive(agentHome, process.pid)) {
      throw new Error('Cindy is restarting for an update; retry this resume shortly.');
    }
    if (isPiSubagentDeletedTombstonePresent(agentHome, path.basename(root))) {
      throw new Error('The parent task was deleted; this resume will not start.');
    }
    await fs.mkdir(childConfigHome, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(childConfigHome, 'models.json'), modelsJson, { mode: 0o600, flag: 'wx' });
    await fs.writeFile(path.join(childConfigHome, 'settings.json'), JSON.stringify(shellSettings) + '\n', { mode: 0o600, flag: 'wx' });
    if (cacheRules) await fs.writeFile(path.join(childConfigHome, 'pi-cache-compatibility.json'), cacheRules, { mode: 0o600, flag: 'wx' });
    await copyStagedRipgrep(
      sourceConfigHome,
      childConfigHome,
      typeof launch.env.CINDY_PI_MANAGED_RG_PATH === 'string'
        ? launch.env.CINDY_PI_MANAGED_RG_PATH
        : undefined,
    );
    await fs.writeFile(bridgeExtension, bridgeSource, { mode: 0o600, flag: 'wx' });
    await writeAtomicJson(permissionFile, launch.permissionSnapshot);
    await fs.writeFile(runnerFile, runnerSource, { mode: 0o600, flag: 'wx' });
    await Promise.all([
      fs.chmod(runDir, 0o700).catch(() => undefined),
      fs.chmod(bridgeExtension, 0o600).catch(() => undefined),
      fs.chmod(permissionFile, 0o600).catch(() => undefined),
      fs.chmod(runnerFile, 0o600).catch(() => undefined),
    ]);
    await writeAtomicJson(path.join(runDir, 'config.json'), config);
    if (isPiSubagentLaunchFenceActive(agentHome, process.pid)) {
      throw new Error('Cindy is restarting for an update; retry this resume shortly.');
    }
    if (isPiSubagentDeletedTombstonePresent(agentHome, path.basename(root))) {
      throw new Error('The parent task was deleted; this resume will not start.');
    }
    launch.assertWriteAuthority?.();
  } catch (error) {
    await fs.rm(runDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  const configFile = path.join(runDir, 'config.json');
  try {
    await launch.launchRunner({
      runId,
      runDir,
      runnerFile,
      configFile,
      cwd: sourceConfig.cwd,
      env: launch.env,
    });
  } catch (error) {
    if (!(error instanceof PiSubagentRunnerExitUnconfirmedError)) {
      const message = error instanceof Error ? error.message : String(error);
      await recordPiSubagentRunnerFailure(runDir, message).catch(() => undefined);
    }
    throw error;
  }
  return runId;
}

export async function resumePiSubagentRun(
  root: string,
  taskId: string,
  message: string,
  launch: PiSubagentResumeLaunch,
  childId?: string,
): Promise<string | null> {
  const agentHome = piSubagentAgentHomeFromRunRoot(root);
  if (isPiSubagentLaunchFenceActive(agentHome, process.pid)) {
    throw new Error('Cindy is restarting for an update; retry this resume shortly.');
  }
  if (isPiSubagentDeletedTombstonePresent(agentHome, path.basename(root))) {
    throw new Error('The parent task was deleted; this resume will not start.');
  }
  return serializePiSubagentResume(root, () => resumePiSubagentRunUnlocked(
    root,
    taskId,
    message,
    launch,
    childId,
  ));
}

export async function hasActivePiSubagentRuns(
  agentHome: string,
  scope: Pick<PiSubagentSweepScope, 'hostPid'> = {},
): Promise<boolean> {
  let sessions: Awaited<ReturnType<typeof fs.opendir>>;
  try {
    sessions = await fs.opendir(piSubagentRunsRoot(agentHome));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }

  const startTimes: ProcessStartTimeMemo = new Map();
  try {
    for await (const session of sessions) {
      if (!session.isDirectory()) continue;
      const root = path.join(sessions.path, session.name);
      for await (const run of await fs.opendir(root)) {
        if (!run.isDirectory() || !RUN_DIR_RE.test(run.name)) continue;
        const runDir = path.join(root, run.name);
        const parsed = parseStatus(await readSmallJson(path.join(runDir, 'status.json')), run.name);
        if (!parsed) return true;
        const status = await hydrateRunHeartbeat(runDir, parsed);
        if (isPiSubagentTerminal(status.state)) continue;
        if (scope.hostPid !== undefined) {
          const owner = piSubagentOwnerIdentity(status.runtimeOwnerId);
          if (owner && owner.pid !== scope.hostPid && await isOwnerInstanceAliveAsync(owner, startTimes)) continue;
        }
        if (!await isPiSubagentRunStaleAsync(status, Date.now())) return true;
      }
    }
  } catch {
    return true;
  }
  return false;
}

export function hasActivePiSubagentRunsSync(
  agentHome: string,
  scope: PiSubagentSweepScope = {},
): boolean {
  const parentRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs');
  let sessionEntries: import('node:fs').Dirent[];
  try {
    sessionEntries = readdirSync(parentRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    return true;
  }
  const startTimes: ProcessStartTimeMemo = new Map();
  for (const sessionEntry of sessionEntries) {
    if (!sessionEntry.isDirectory()) continue;
    let runEntries: import('node:fs').Dirent[];
    const root = path.join(parentRoot, sessionEntry.name);
    try { runEntries = readdirSync(root, { withFileTypes: true }); } catch { return true; }
    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory() || !RUN_DIR_RE.test(runEntry.name)) continue;
      try {
        const runDir = path.join(root, runEntry.name);
        const parsed = parseStatus(
          JSON.parse(readFileSync(path.join(runDir, 'status.json'), 'utf8')),
          runEntry.name,
        );
        if (!parsed) return true;
        const status = hydrateRunHeartbeatSync(runDir, parsed);
        if (isPiSubagentTerminal(status.state)) continue;
        if (scope.hostPid !== undefined && !isSweepableByHost(status, scope.hostPid, startTimes)) {
          continue;
        }
        if (!isPiSubagentRunStale(status)) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

export function requestStopAllPiSubagentRunsSync(
  agentHome: string,
  scope: PiSubagentSweepScope = {},
): number {
  const parentRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs');
  let requested = 0;
  let sessionEntries: import('node:fs').Dirent[];
  try { sessionEntries = readdirSync(parentRoot, { withFileTypes: true }); } catch { return 0; }
  for (const sessionEntry of sessionEntries) {
    if (!sessionEntry.isDirectory()) continue;
    const root = path.join(parentRoot, sessionEntry.name);
    let runEntries: import('node:fs').Dirent[];
    try { runEntries = readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory() || !RUN_DIR_RE.test(runEntry.name)) continue;
      const runDir = path.join(root, runEntry.name);
      try {
        let status: PiSubagentRunStatus | null = null;
        try {
          const parsed = parseStatus(
            JSON.parse(readFileSync(path.join(runDir, 'status.json'), 'utf8')),
            runEntry.name,
          );
          status = parsed ? hydrateRunHeartbeatSync(runDir, parsed) : null;
        } catch { }
        if (status && (isPiSubagentTerminal(status.state) || isPiSubagentRunStale(status))) continue;
        if (status && scope.hostPid !== undefined && !isSweepableByHost(status, scope.hostPid)) continue;
        const controlPath = path.join(runDir, 'control.json');
        let seq = 0;
        try {
          const previous = JSON.parse(readFileSync(controlPath, 'utf8')) as { seq?: unknown };
          if (finiteNonNegative(previous.seq)) seq = Math.floor(previous.seq);
        } catch { }
        const temp = `${controlPath}.tmp-exit-${process.pid}-${randomUUID()}`;
        writeFileSync(temp, `${JSON.stringify({
          version: 1,
          seq: seq + 1,
          requestId: randomUUID(),
          action: 'stop',
          requestedAt: Date.now(),
        })}\n`, { mode: 0o600 });
        renameSync(temp, controlPath);
        requested += 1;
      } catch {
      }
    }
  }
  return requested;
}

export type PiSubagentCorruptStatusReason =
  | 'all-zero'
  | 'empty'
  | 'invalid-json'
  | 'invalid-schema';

export interface PiSubagentCorruptRunRecovered {
  runId: string;
  reason: PiSubagentCorruptStatusReason;
  sizeBytes: number;
  backupFileName: string;
}

export interface PiSubagentSweepScope {
  runtimeOwnerId?: string;
  hostPid?: number;
  killUnresponsiveRunners?: boolean;
  killBudgetMs?: number;
  onCorruptRunRecovered?: (event: PiSubagentCorruptRunRecovered) => void;
}

const DEFAULT_KILL_BUDGET_MS = 8_000;

interface CorruptStatusInspection {
  reason: PiSubagentCorruptStatusReason;
  sizeBytes: number;
  mtimeNs: bigint;
  ctimeNs: bigint;
  bytes: Buffer;
}

interface CorruptRecoveryCandidate {
  identities: string[];
  config: ResumeRunnerConfig & Record<string, unknown>;
  corruption: CorruptStatusInspection;
  startedAt: number;
}

interface SweepableRun {
  runId: string;
  status: PiSubagentRunStatus | undefined;
  terminalIdentities?: string[];
  corruptRecovery?: CorruptRecoveryCandidate;
}

function sameCorruptSnapshot(
  left: CorruptStatusInspection,
  right: CorruptStatusInspection,
): boolean {
  return left.sizeBytes === right.sizeBytes
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.bytes.equals(right.bytes);
}

async function inspectCorruptStatusFile(
  statusFile: string,
  runId: string,
): Promise<CorruptStatusInspection | null> {
  try {
    const preflight = await fs.lstat(statusFile, { bigint: true });
    if (preflight.isSymbolicLink() || !preflight.isFile() || preflight.size > BigInt(MAX_STATUS_BYTES)) {
      return null;
    }
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await fs.open(statusFile, openFlags);
    try {
      const stat = await handle.stat({ bigint: true });
      if (!stat.isFile() || stat.size > BigInt(MAX_STATUS_BYTES)) return null;
      const size = Number(stat.size);
      const buffer = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
        if (bytesRead <= 0) break;
        offset += bytesRead;
      }
      const bytes = buffer.subarray(0, offset);
      let reason: PiSubagentCorruptStatusReason;
      if (bytes.byteLength === 0) {
        reason = 'empty';
      } else if (bytes.every((byte) => byte === 0)) {
        reason = 'all-zero';
      } else {
        try {
          const parsed = JSON.parse(bytes.toString('utf8'));
          if (parseStatus(parsed, runId) !== null) return null;
          reason = 'invalid-schema';
        } catch {
          reason = 'invalid-json';
        }
      }
      return { reason, sizeBytes: bytes.byteLength, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, bytes };
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

async function inspectCorruptRunWithoutReceipt(
  root: string,
  runId: string,
  scope: PiSubagentSweepScope,
  startTimeMemo?: ProcessStartTimeMemo,
): Promise<{ skipForeign: true } | { skipForeign: false; candidate: CorruptRecoveryCandidate } | null> {
  const runDir = path.join(root, runId);
  let snapshot: Awaited<ReturnType<typeof readSmallJsonWithMtime>>;
  try {
    snapshot = await readSmallJsonWithMtime(path.join(runDir, 'config.json'));
  } catch {
    return null;
  }
  const { value: rawConfig, mtimeMs } = snapshot;
  if (
    !isResumeConfig(rawConfig, runId)
    || rawConfig.parentSessionId !== path.basename(root)
    || typeof rawConfig.runDir !== 'string'
    || path.resolve(rawConfig.runDir) !== path.resolve(runDir)
  ) {
    return null;
  }
  const config = rawConfig as ResumeRunnerConfig & Record<string, unknown>;
  const configOwnerId = typeof config.runtimeOwnerId === 'string' && config.runtimeOwnerId
    ? config.runtimeOwnerId
    : undefined;
  if (scope.runtimeOwnerId !== undefined && configOwnerId !== undefined && configOwnerId !== scope.runtimeOwnerId) {
    return { skipForeign: true };
  }
  if (scope.hostPid !== undefined && configOwnerId !== undefined) {
    const owner = piSubagentOwnerIdentity(configOwnerId);
    if (owner && owner.pid !== scope.hostPid && await isOwnerInstanceAliveAsync(owner, startTimeMemo)) {
      return { skipForeign: true };
    }
  }
  const corruption = await inspectCorruptStatusFile(path.join(runDir, 'status.json'), runId);
  if (!corruption) return null;
  if (Number.isSafeInteger(config.parentPid) && (config.parentPid as number) > 0) {
    const parentIdentity: PiSubagentOwnerIdentity = {
      pid: config.parentPid as number,
      ...(Number.isSafeInteger(config.parentStartTimeSec) && (config.parentStartTimeSec as number) > 0
        ? { startTimeSec: config.parentStartTimeSec as number }
        : {}),
    };
    if (await isOwnerInstanceAliveAsync(parentIdentity, startTimeMemo)) return null;
  }
  return {
    skipForeign: false,
    candidate: {
      identities: [runId, ...config.tasks.map((task) => task.sessionId)],
      config,
      corruption,
      startedAt: finiteNonNegative(mtimeMs) ? Math.floor(mtimeMs) : 0,
    },
  };
}

async function quarantineAndRecoverCorruptStatus(
  root: string,
  runId: string,
  candidate: CorruptRecoveryCandidate,
  scope: PiSubagentSweepScope,
): Promise<boolean> {
  const runDir = path.join(root, runId);
  const statusFile = path.join(runDir, 'status.json');
  try {
    const current = await inspectCorruptStatusFile(statusFile, runId);
    if (!current || !sameCorruptSnapshot(candidate.corruption, current)) return false;
    const now = Date.now();
    const backupFileName = `status.json.corrupt-${now}-${randomUUID().slice(0, 8)}`;
    const backupFile = path.join(runDir, backupFileName);
    const recoveryError =
      'PI Subagent status file was damaged after an unexpected interruption and backed up because no matching runner or child process was running.';
    const recoveredStatus: PiSubagentRunStatus = {
      version: 1,
      runId,
      taskId: candidate.config.taskId,
      parentSessionId: candidate.config.parentSessionId,
      ...(typeof candidate.config.runtimeOwnerId === 'string' && candidate.config.runtimeOwnerId
        ? { runtimeOwnerId: candidate.config.runtimeOwnerId }
        : {}),
      runnerInstanceId: `corrupt-status-recovered-${runId}`,
      state: 'failed',
      ...(typeof candidate.config.title === 'string' ? { title: candidate.config.title } : {}),
      ...(typeof candidate.config.description === 'string' ? { description: candidate.config.description } : {}),
      startedAt: candidate.startedAt,
      updatedAt: now,
      endedAt: now,
      tasks: candidate.config.tasks.map((task) => ({
        childId: task.childId,
        sessionId: task.sessionId,
        agent: task.agent,
        ...(typeof task.title === 'string' ? { title: task.title } : {}),
        status: 'failed',
        error: recoveryError,
        endedAt: now,
      })),
    };
    const replacement = `${JSON.stringify(recoveredStatus)}\n`;
    if (!parseStatus(recoveredStatus, runId) || Buffer.byteLength(replacement) > MAX_STATUS_BYTES) return false;
    await writeAtomicRunFile(backupFile, current.bytes);
    if (process.platform !== 'win32') await syncRunPath(runDir, 'r');
    await writeAtomicRunFile(statusFile, replacement, async () => {
      const latest = await inspectCorruptStatusFile(statusFile, runId);
      if (!latest || !sameCorruptSnapshot(current, latest)) {
        throw new Error('PI Subagent status changed during recovery');
      }
    });
    try {
      scope.onCorruptRunRecovered?.({
        runId,
        reason: candidate.corruption.reason,
        sizeBytes: candidate.corruption.sizeBytes,
        backupFileName,
      });
    } catch {
    }
    return true;
  } catch {
    return false;
  }
}

async function collectSweepableRunsUnderRoot(
  root: string,
  scope: PiSubagentSweepScope,
  startTimeMemo?: ProcessStartTimeMemo,
): Promise<SweepableRun[]> {
  const runIds = await listRunDirectoryIds(root);
  const [listedStatuses, diagnostics] = await Promise.all([
    listPiSubagentRuns(root),
    listPiSubagentRunDiagnostics(root),
  ]);
  const statuses = new Map(listedStatuses.map((status) => [status.runId, status]));
  const staleRunIds = new Set(
    diagnostics.filter((diagnostic) => diagnostic.kind === 'stale').map((diagnostic) => diagnostic.runId),
  );
  const sweepable: SweepableRun[] = [];
  for (const runId of runIds) {
    const status = statuses.get(runId);
    if ((status && isPiSubagentTerminal(status.state)) || staleRunIds.has(runId)) continue;
    if (
      scope.runtimeOwnerId !== undefined
      && status?.runtimeOwnerId !== undefined
      && status.runtimeOwnerId !== scope.runtimeOwnerId
    ) {
      continue;
    }
    if (scope.hostPid !== undefined && !isSweepableByHost(status, scope.hostPid, startTimeMemo)) continue;
    const terminalIdentities = !status ? await terminalResultProcessIdentities(root, runId) : null;
    if (!status && !terminalIdentities) {
      const inspected = await inspectCorruptRunWithoutReceipt(root, runId, scope, startTimeMemo);
      if (inspected?.skipForeign) continue;
      sweepable.push({
        runId,
        status,
        ...(inspected ? { corruptRecovery: inspected.candidate } : {}),
      });
      continue;
    }
    sweepable.push({ runId, status, ...(terminalIdentities ? { terminalIdentities } : {}) });
  }
  return sweepable;
}

async function sweepableRunsUnderRoots(
  roots: readonly string[],
  scope: PiSubagentSweepScope,
  recoveryDeadline: number,
  startTimeMemo?: ProcessStartTimeMemo,
): Promise<Map<string, SweepableRun[]>> {
  const byRoot = new Map<string, SweepableRun[]>();
  for (const root of roots) {
    byRoot.set(root, await collectSweepableRunsUnderRoot(root, scope, startTimeMemo));
  }
  const hasRecoveryCandidates = [...byRoot.values()].some((runs) =>
    runs.some((run) => run.terminalIdentities || run.corruptRecovery),
  );
  if (!hasRecoveryCandidates) return byRoot;
  const processes = await readRecoveryProcessInventory(recoveryDeadline);
  if (!processes) return byRoot;
  const missing: string[] = [];
  for (const runs of byRoot.values()) {
    for (const run of runs) {
      const identities = run.terminalIdentities ?? run.corruptRecovery?.identities;
      if (!identities) continue;
      if (processes.some((command) => identities.some((id) => command.includes(id)))) continue;
      missing.push(...identities);
    }
  }
  const procfs = process.platform === 'linux' && missing.length > 0
    ? await linuxProcfsLiveIdentities(missing, recoveryDeadline)
    : 'unavailable';
  if (procfs === 'unknown') return byRoot;
  const isAnyIdentityLive = (identities: readonly string[]): boolean =>
    processes.some((command) => identities.some((id) => command.includes(id)))
    || (procfs !== 'unavailable' && identities.some((id) => procfs.has(id)));
  for (const [root, runs] of byRoot) {
    const remaining: SweepableRun[] = [];
    for (const run of runs) {
      if (run.terminalIdentities) {
        if (isAnyIdentityLive(run.terminalIdentities)) remaining.push(run);
        continue;
      }
      if (run.corruptRecovery) {
        if (isAnyIdentityLive(run.corruptRecovery.identities)) {
          remaining.push(run);
          continue;
        }
        const recovered = await quarantineAndRecoverCorruptStatus(root, run.runId, run.corruptRecovery, scope);
        if (!recovered) remaining.push(run);
        continue;
      }
      remaining.push(run);
    }
    byRoot.set(root, remaining);
  }
  return byRoot;
}

async function terminalResultProcessIdentities(
  root: string,
  runId: string,
): Promise<string[] | null> {
  try {
    const runDir = path.join(root, runId);
    const [config, value] = await Promise.all([
      readSmallJson(path.join(runDir, 'config.json')),
      readSmallJson(path.join(runDir, 'result.json')),
    ]);
    if (!isResumeConfig(config, runId)
      || config.parentSessionId !== path.basename(root)
      || typeof config.runDir !== 'string'
      || path.resolve(config.runDir) !== path.resolve(runDir)
      || !value || typeof value !== 'object' || Array.isArray(value)) return null;
    const result = value as Record<string, unknown>;
    if (result.version !== 1 || result.runId !== runId || result.taskId !== config.taskId
      || !isState(result.state) || !isPiSubagentTerminal(result.state)
      || !finiteNonNegative(result.completedAt)
      || !Array.isArray(result.tasks) || result.tasks.length !== config.tasks.length) return null;
    const seen = new Set<string>();
    const matchingTasks = result.tasks.every((value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
      const task = value as Record<string, unknown>;
      if (typeof task.childId !== 'string' || !task.childId || seen.has(task.childId)) return false;
      seen.add(task.childId);
      const expected = config.tasks.find((candidate) => candidate.childId === task.childId);
      return expected !== undefined
        && task.sessionId === expected.sessionId && task.agent === expected.agent
        && isState(task.status) && isPiSubagentTerminal(task.status);
    });
    if (!matchingTasks) return null;
    return [runId, ...config.tasks.map(task => task.sessionId)];
  } catch {
    return null;
  }
}
async function readLinuxProcArgs(
  pid: string,
  options: { ignorePermission?: boolean } = {},
): Promise<string | null | 'unknown'> {
  try {
    const cmdline = await fs.readFile(`/proc/${pid}/cmdline`);
    const args = cmdline.toString('utf8').split('\0').filter((part) => part.length > 0).join(' ');
    return args.trim() ? args : null;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (options.ignorePermission && (code === 'EACCES' || code === 'EPERM')) return null;
    return 'unknown';
  }
}

async function linuxProcfsLiveIdentities(
  identities: readonly string[],
  deadline: number,
): Promise<Set<string> | 'unavailable' | 'unknown'> {
  const sought = identities.filter((id) => id.length >= 32);
  if (sought.length === 0) return new Set();
  let names: string[];
  try {
    names = await fs.readdir('/proc');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'unavailable' : 'unknown';
  }
  const found = new Set<string>();
  for (const name of names) {
    if (Date.now() >= deadline) return 'unknown';
    if (!/^[1-9]\d*$/.test(name)) continue;
    const args = await readLinuxProcArgs(name, { ignorePermission: true });
    if (args === 'unknown') return 'unknown';
    if (!args) continue;
    for (const id of sought) {
      if (args.includes(id)) found.add(id);
    }
    if (sought.every((id) => found.has(id))) break;
  }
  return found;
}

async function supplementLinuxProcCommandLines(
  commands: string[],
  seenPids: Set<string>,
  uid: number,
  deadline: number,
): Promise<string[] | null> {
  let names: string[];
  try {
    names = await fs.readdir('/proc');
  } catch {
    return null;
  }
  for (const name of names) {
    if (Date.now() >= deadline) return null;
    if (!/^[1-9]\d*$/.test(name) || seenPids.has(name)) continue;
    let statusText: string;
    try {
      statusText = await fs.readFile(`/proc/${name}/status`, 'utf8');
    } catch {
      continue;
    }
    const uidField = statusText.split('\n').find((line) => line.startsWith('Uid:'));
    const realUid = uidField ? Number(uidField.slice(4).trim().split(/\s+/)[0]) : Number.NaN;
    if (realUid !== uid) continue;
    const stateField = statusText.split('\n').find((line) => line.startsWith('State:'));
    if (stateField?.slice(6).trim().startsWith('Z')) continue;
    const args = await readLinuxProcArgs(name);
    if (args === 'unknown') return null;
    if (!args) continue;
    commands.push(args);
    seenPids.add(name);
  }
  return commands;
}

async function readRecoveryProcessInventory(deadline: number): Promise<string[] | null> {
  try {
    const remaining = Math.floor(deadline - Date.now());
    if (remaining <= 0) return null;
    if (process.platform === 'win32') {
      const fromWin32 = readWindowsRecoveryProcessInventory(deadline);
      if (fromWin32 !== undefined) return fromWin32;
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "Add-Type -TypeDefinition @'",
        'using System;',
        'using System.Collections.Generic;',
        'using System.ComponentModel;',
        'using System.Runtime.InteropServices;',
        'using System.Security.Principal;',
        'public static class CindyRecoveryProcessOwners {',
        '  [StructLayout(LayoutKind.Sequential)]',
        '  private struct Info { public uint SessionId; public uint ProcessId; public IntPtr Name; public IntPtr UserSid; }',
        '  [DllImport("wtsapi32.dll", EntryPoint = "WTSEnumerateProcessesW", SetLastError = true)]',
        '  private static extern bool Enumerate(IntPtr server, uint reserved, uint version, out IntPtr buffer, out uint count);',
        '  [DllImport("wtsapi32.dll")]',
        '  private static extern void WTSFreeMemory(IntPtr buffer);',
        '  [StructLayout(LayoutKind.Sequential)]',
        '  private struct UnicodeString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }',
        '  [DllImport("kernel32.dll", SetLastError = true)]',
        '  private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
        '  [DllImport("kernel32.dll")]',
        '  private static extern bool CloseHandle(IntPtr handle);',
        '  [DllImport("ntdll.dll")]',
        '  private static extern int NtQueryInformationProcess(IntPtr handle, int kind, IntPtr buffer, uint size, out uint needed);',
        '  public static string CommandLine(uint pid) {',
        '    IntPtr handle = OpenProcess(0x1000, false, pid);',
        '    if (handle == IntPtr.Zero) return null;',
        '    try {',
        '      uint needed;',
        '      NtQueryInformationProcess(handle, 60, IntPtr.Zero, 0, out needed); // ProcessCommandLineInformation',
        '      if (needed < Marshal.SizeOf(typeof(UnicodeString)) || needed > 1024 * 1024) return null;',
        '      uint size = needed;',
        '      IntPtr buffer = Marshal.AllocHGlobal(checked((int)size));',
        '      try {',
        '        if (NtQueryInformationProcess(handle, 60, buffer, size, out needed) != 0 || needed > size) return null;',
        '        var value = (UnicodeString)Marshal.PtrToStructure(buffer, typeof(UnicodeString));',
        '        long offset = value.Buffer.ToInt64() - buffer.ToInt64();',
        '        if (value.Length == 0 || value.Length % 2 != 0 || value.Length > value.MaximumLength || value.Length > size',
        '          || offset < Marshal.SizeOf(typeof(UnicodeString)) || offset > size - value.Length) return null;',
        '        return Marshal.PtrToStringUni(value.Buffer, value.Length / 2);',
        '      } finally { Marshal.FreeHGlobal(buffer); }',
        '    } finally { CloseHandle(handle); }',
        '  }',
        '  public static int[] CurrentUser() {',
        '    IntPtr buffer; uint count;',
        '    if (!Enumerate(IntPtr.Zero, 0, 1, out buffer, out count)) throw new Win32Exception(Marshal.GetLastWin32Error());',
        '    try {',
        '      using (var identity = WindowsIdentity.GetCurrent()) {',
        '        if (identity.User == null || buffer == IntPtr.Zero || count == 0) throw new InvalidOperationException("Missing process inventory");',
        '        var owned = new List<int>();',
        '        int size = Marshal.SizeOf(typeof(Info));',
        '        for (int i = 0; i < count; i++) {',
        '          var row = (Info)Marshal.PtrToStructure(IntPtr.Add(buffer, checked(i * size)), typeof(Info));',
        '          if (row.UserSid != IntPtr.Zero && identity.User.Equals(new SecurityIdentifier(row.UserSid))) {',
        '            owned.Add(checked((int)row.ProcessId));',
        '          }',
        '        }',
        '        if (!owned.Contains(System.Diagnostics.Process.GetCurrentProcess().Id)) throw new InvalidOperationException("Incomplete user inventory");',
        '        return owned.ToArray();',
        '      }',
        '    } finally { WTSFreeMemory(buffer); }',
        '  }',
        '}',
        "'@",
        '$processIds = @{}',
        'foreach ($number in [CindyRecoveryProcessOwners]::CurrentUser()) {',
        '  if ($number -le 0) { throw "invalid process inventory" }',
        '  $processIds[$number] = $true',
        '}',
        '$count = $processIds.Count',
        '$commands = [System.Collections.Generic.List[string]]::new()',
        '$complete = $true',
        '$items = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId,CommandLine -ErrorAction Stop)',
        'foreach ($item in $items) {',
        '  $number = [int]$item.ProcessId',
        '  if (-not $processIds.ContainsKey($number)) { continue }',
        '  if ([string]::IsNullOrWhiteSpace($item.CommandLine)) { continue }',
        '  $commands.Add($item.CommandLine)',
        '  $processIds.Remove($number)',
        '}',
        '$stillLive = New-Object System.Collections.Generic.List[int]',
        'foreach ($number in @($processIds.Keys)) {',
        '  $command = [CindyRecoveryProcessOwners]::CommandLine($number)',
        '  if (-not [string]::IsNullOrWhiteSpace($command)) {',
        '    $commands.Add($command)',
        '    continue',
        '  }',
        '  $unreadable = $null',
        '  try {',
        '    $unreadable = [System.Diagnostics.Process]::GetProcessById($number)',
        '    if ($unreadable.HasExited) { $count-- } else { [void]$stillLive.Add($number) }',
        '  } catch [System.ArgumentException] {',
        '    $count--',
        '  } finally {',
        '    if ($null -ne $unreadable) { $unreadable.Dispose() }',
        '  }',
        '}',
        'if ($stillLive.Count -gt 0) {',
        "Add-Type -TypeDefinition @'",
        'using System;',
        'using System.Runtime.InteropServices;',
        'public static class CindyRecoveryProcessProtection {',
        '  [DllImport("kernel32.dll", SetLastError = true)]',
        '  private static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
        '  [DllImport("kernel32.dll", SetLastError = true)]',
        '  private static extern bool GetProcessInformation(IntPtr handle, int kind, out uint level, uint size);',
        '  [DllImport("kernel32.dll")]',
        '  private static extern bool CloseHandle(IntPtr handle);',
        '  public static bool IsAntimalware(uint pid) {',
        '    IntPtr handle = OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION',
        '    if (handle == IntPtr.Zero) return false;',
        '    try {',
        '      uint level;',
        '      return GetProcessInformation(handle, 7, out level, 4) && level == 3; // ProcessProtectionLevelInfo / ANTIMALWARE_LIGHT',
        '    } finally { CloseHandle(handle); }',
        '  }',
        '}',
        "'@",
        '  foreach ($number in $stillLive) {',
        '    if ([CindyRecoveryProcessProtection]::IsAntimalware([uint32]$number)) { $count-- } else { $complete = $false }',
        '  }',
        '}',
        '$encoded = @(foreach ($command in $commands) { ConvertTo-Json -InputObject $command -Compress })',
        '$commandJson = \'[\' + ($encoded -join \',\') + \']\'',
        '$completeJson = if ($complete) { \'true\' } else { \'false\' }',
        '\'{"complete":\' + $completeJson + \',"count":\' + $count + \',"commands":\' + $commandJson + \'}\'',
      ].join('\n');
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        encoding: 'utf8', timeout: Math.min(DEFAULT_KILL_BUDGET_MS, remaining), maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      });
      const value = JSON.parse(stdout);
      const commands = Array.isArray(value?.commands)
        ? value.commands
        : value?.count === 0 && value?.commands == null ? [] : null;
      if (value?.complete !== true || !Number.isSafeInteger(value.count) || value.count < 0
        || !Array.isArray(commands) || commands.length !== value.count
        || commands.some((command: unknown) => typeof command !== 'string' || !command.trim())) return null;
      return commands;
    }
    if (process.geteuid === undefined) return null;
    const uid = process.geteuid();
    const { stdout } = await execFileAsync('ps', ['-ww', '-u', String(uid), '-o', 'pid=,args='], {
      encoding: 'utf8',
      timeout: Math.min(KILL_PROBE_TIMEOUT_MS, remaining),
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, COLUMNS: '1000000' },
    });
    const lines = stdout.trim().split('\n');
    const commands: string[] = [];
    const seenPids = new Set<string>();
    for (const line of lines) {
      if (Date.now() >= deadline) return null;
      const match = /^\s*([1-9]\d*)\s+(.+)$/.exec(line);
      if (!match || !match[2]!.trim()) return null;
      const pid = match[1]!;
      let command = match[2]!;
      if (process.platform === 'linux') {
        const full = await readLinuxProcArgs(pid);
        if (full === 'unknown') return null;
        const visible = command.endsWith('+') ? command.slice(0, -1) : command;
        if (full && visible && full.includes(visible)) command = full;
        else if (full && full !== command) commands.push(full);
      }
      commands.push(command);
      seenPids.add(pid);
    }
    if (commands.length === 0) return null;
    if (process.platform !== 'linux') return commands;
    return supplementLinuxProcCommandLines(commands, seenPids, uid, deadline);
  } catch {
    return null;
  }
}

async function raceWithDeadline(work: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopPiSubagentRunsUnderRoots(
  roots: readonly string[],
  timeoutMs: number,
  scope: PiSubagentSweepScope = {},
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, Math.floor(timeoutMs));
  const recoveryDeadline = deadline + (scope.killBudgetMs ?? DEFAULT_KILL_BUDGET_MS);
  const requested = new Set<string>();
  for (;;) {
    const startTimeMemo: ProcessStartTimeMemo = new Map();
    let activeCount = 0;
    for (const [root, runs] of await sweepableRunsUnderRoots(roots, scope, recoveryDeadline, startTimeMemo)) {
      for (const { runId } of runs) {
        activeCount += 1;
        const key = `${root}:${runId}`;
        if (requested.has(key)) continue;
        requested.add(key);
        await writeRunControl(root, runId, 'stop').catch((error) => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        });
      }
    }
    if (activeCount === 0) return true;
    if (Date.now() >= deadline) {
      if (!scope.killUnresponsiveRunners) return false;
      const killDeadline = Math.min(recoveryDeadline, Date.now() + (scope.killBudgetMs ?? DEFAULT_KILL_BUDGET_MS));
      let killedAll = true;
      for (const work of (await sweepableRunsUnderRoots(roots, scope, killDeadline, startTimeMemo)).values()) {
        const outcomes = await Promise.all(work.map(async ({ status }) => {
          if (!status) {
            return false;
          }
          const remaining = killDeadline - Date.now();
          if (remaining <= 0) return false;
          return raceWithDeadline(killVerifiedPiSubagentRunner(status), remaining);
        }));
        if (outcomes.some((reclaimed) => !reclaimed)) killedAll = false;
      }
      return killedAll;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
}

export async function stopAllPiSubagentRunsForExit(
  agentHome: string,
  timeoutMs = 4_000,
  scope: PiSubagentSweepScope = {},
): Promise<boolean> {
  const parentRoot = path.join(agentHome, 'runtime', 'pi-subagent-runs');
  let sessionEntries: import('node:fs').Dirent[];
  try {
    sessionEntries = await fs.readdir(parentRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    throw error;
  }
  const roots = sessionEntries
    .filter((entry) => entry.isDirectory() && entry.name !== '.' && entry.name !== '..')
    .map((entry) => path.join(parentRoot, entry.name));
  return stopPiSubagentRunsUnderRoots(roots, timeoutMs, scope);
}

export async function stopPiSubagentRunsForAccountBoundary(
  root: string,
  options: { runtimeOwnerId?: string; timeoutMs?: number } = {},
): Promise<boolean> {
  return stopPiSubagentRunsUnderRoots([root], options.timeoutMs ?? 4_000, {
    ...(options.runtimeOwnerId !== undefined ? { runtimeOwnerId: options.runtimeOwnerId } : {}),
    killUnresponsiveRunners: true,
  });
}

export async function stopAndRemovePiSubagentRuns(
  root: string,
  timeoutMs = 6_000,
): Promise<boolean> {
  const timeout = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Math.floor(timeoutMs) : 6_000;
  const reclaimed = await stopPiSubagentRunsUnderRoots([root], timeout, {
    killUnresponsiveRunners: true,
  });
  if (!reclaimed) return false;
  await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  return true;
}

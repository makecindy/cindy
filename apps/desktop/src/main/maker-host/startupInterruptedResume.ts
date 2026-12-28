import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MARKER = 'resume-interrupted-tasks-on-startup.json';
const UPDATE_RESUME_MAX_AGE_MS = 30 * 60_000;

export interface AppliedUpdate {
  version: string | undefined;
  ownerId: string | null;
}

export function requestStartupInterruptedResumeMarker(
  userDataDir: string,
  update?: AppliedUpdate,
): (() => void) | undefined {
  const file = path.join(userDataDir, MARKER);
  const temporary = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  const contents = JSON.stringify({
    resume: true,
    reason: 'application-update',
    at: Date.now(),
    ...update,
    token: randomUUID(),
  }) + '\n';
  try {
    fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, contents, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } catch {
    try { fs.unlinkSync(temporary); } catch { }
    return undefined;
  }
  return () => {
    try {
      if (fs.readFileSync(file, 'utf8') === contents) fs.unlinkSync(file);
    } catch {
    }
  };
}

const latchedMarkers = new Map<string, { requested: boolean; rendererConsumed: boolean }>();

function takeResumeRequest(userDataDir: string): Record<string, unknown> | null {
  const file = path.join(userDataDir, MARKER);
  try {
    const raw = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    const value = JSON.parse(raw) as { resume?: unknown };
    return value.resume === true ? value : null;
  } catch {
    return null;
  }
}

export function consumeStartupInterruptedResumeMarker(userDataDir: string): boolean {
  return takeResumeRequest(userDataDir) !== null;
}

export function consumeUpdateResume(userDataDir: string, version: string): { ownerId: string; isRecent(): boolean } | null {
  const request = takeResumeRequest(userDataDir);
  if (!request || request.version !== version) return null;
  const { ownerId, at } = request;
  if (typeof ownerId !== 'string' || typeof at !== 'number') return null;
  return { ownerId, isRecent: () => Math.abs(Date.now() - at) <= UPDATE_RESUME_MAX_AGE_MS };
}

export function latchStartupInterruptedResumeMarker(userDataDir: string): boolean {
  const existing = latchedMarkers.get(userDataDir);
  if (existing) return existing.requested;
  const requested = consumeStartupInterruptedResumeMarker(userDataDir);
  latchedMarkers.set(userDataDir, { requested, rendererConsumed: false });
  return requested;
}

export function consumeLatchedStartupInterruptedResumeMarkerForRenderer(userDataDir: string): boolean {
  const requested = latchStartupInterruptedResumeMarker(userDataDir);
  const entry = latchedMarkers.get(userDataDir);
  if (!requested || !entry || entry.rendererConsumed) return false;
  entry.rendererConsumed = true;
  return true;
}

export function resetStartupInterruptedResumeMarkerLatchForTests(): void {
  latchedMarkers.clear();
}

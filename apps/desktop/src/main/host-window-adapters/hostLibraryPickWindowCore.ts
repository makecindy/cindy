import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { IpcMainInvokeEvent } from 'electron';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import {
  getActiveAttachedClientData,
  resolveAttachedServiceProfile,
  type AttachedClientDataLayout,
} from '../attachedClientDataCore.js';
import type { createFileCallerCapture } from '../cindy-files/localFileActionsCore.js';

const FORBIDDEN_PATH_CHARS = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

type Request = Record<string, unknown>;

export interface HostLibraryPickResult {
  readonly ok: boolean;
  readonly cancelled?: boolean;
  readonly candidate?: string;
  readonly warnings?: string[];
  readonly message?: string;
}

export interface HostLibraryPickWindowPorts {
  capture: ReturnType<typeof createFileCallerCapture>;
  pickDirectory(event: IpcMainInvokeEvent, signal: AbortSignal): Promise<string | null>;
  managedRoots(): readonly string[];
}

const requests = new Map<string, (op: Request, signal: AbortSignal) => Promise<unknown>>();
let services: HostLibraryPickWindowPorts | undefined;

export function installHostLibraryPickWindow(ports: HostLibraryPickWindowPorts | undefined): void {
  services = ports;
}

function expired(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Original library location picker unavailable');
}

function verifyDirectoryIdentity(dir: string): { canonical: string; physical: string } {
  if (
    typeof dir !== 'string'
    || dir.length === 0
    || dir.length > 4096
    || !path.isAbsolute(dir)
    || FORBIDDEN_PATH_CHARS.test(dir)
  ) {
    expired();
  }
  let leaf: fs.BigIntStats;
  let canonical: string;
  let realStat: fs.BigIntStats;
  try {
    leaf = fs.lstatSync(dir, { bigint: true });
    if (!leaf.isDirectory() || leaf.isSymbolicLink() || leaf.ino === 0n) expired();
    canonical = fs.realpathSync.native(dir);
    realStat = fs.lstatSync(canonical, { bigint: true });
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('[PRECONDITION_FAILED]')) throw error;
    expired();
  }
  if (
    !realStat.isDirectory()
    || realStat.isSymbolicLink()
    || realStat.ino === 0n
    || realStat.dev !== leaf.dev
    || realStat.ino !== leaf.ino
    || realStat.birthtimeNs !== leaf.birthtimeNs
    || FORBIDDEN_PATH_CHARS.test(canonical)
  ) {
    expired();
  }
  return { canonical, physical: [realStat.dev, realStat.ino, realStat.birthtimeNs].join('/') };
}

export function collectVerifiedLibraryManagedRoots(
  userDataDir: string,
  layout: AttachedClientDataLayout | null = getActiveAttachedClientData(),
): readonly string[] {
  const roots: string[] = [];
  if (layout) {
    let businessProfile: string;
    try {
      businessProfile = resolveAttachedServiceProfile(userDataDir);
    } catch {
      expired();
    }
    const verifiedProfile = verifyDirectoryIdentity(businessProfile);
    if (verifiedProfile.canonical !== layout.profileDir) expired();
    const verifiedLayoutRoot = verifyDirectoryIdentity(layout.root);
    if (verifiedLayoutRoot.canonical !== layout.root) expired();
    roots.push(verifiedProfile.canonical, verifiedLayoutRoot.canonical);
  }
  const verifiedUserData = verifyDirectoryIdentity(userDataDir);
  roots.push(verifiedUserData.canonical);
  return Object.freeze([...new Set(roots)]);
}

export async function answerHostLibraryPickWindow(op: Request, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  if (typeof op.ticket !== 'string') expired();
  const handler = requests.get(op.ticket);
  if (!handler) expired();
  requests.delete(op.ticket);
  return handler(op, signal);
}

export async function invokeHostLibraryPickWindow(
  event: IpcMainInvokeEvent,
  document: { id: string; signal: AbortSignal },
  args: readonly unknown[],
  current: (() => boolean) | null | undefined,
  call: (ghostId: string, ticket: string) => Promise<unknown>,
): Promise<HostLibraryPickResult> {
  const native = services ?? expired();
  const { sender, senderFrame: frame } = event;
  const scope = native.capture(sender);
  const verify = () => {
    if (
      !current?.()
      || services !== native
      || document.signal.aborted
      || !frame
      || frame.parent
      || frame.detached
      || frame.isDestroyed()
      || sender.isDestroyed()
      || sender.mainFrame !== frame
    ) {
      expired();
    }
    scope.assertCurrent();
  };
  verify();
  const ghostId = args[0];
  if (args.length !== 1 || typeof ghostId !== 'string' || !isGhostInstanceId(ghostId)) {
    throw createIpcError('INVALID_PARAMS', 'Invalid plugin id');
  }
  const ticket = randomUUID();
  let phase: 'ready' | 'picking' | 'cancelled' | 'selected' = 'ready';
  let chosenCandidate: string | null = null;
  requests.set(ticket, async (op, signal) => {
    const check = () => {
      verify();
      signal.throwIfAborted();
      if (op.document !== document.id || op.ghostId !== ghostId) expired();
    };
    check();
    if (phase !== 'ready') expired();
    phase = 'picking';
    const beforeRoots = native.managedRoots();
    if (!Array.isArray(beforeRoots) || beforeRoots.length === 0) expired();
    const picked = await native.pickDirectory(event, AbortSignal.any([signal, document.signal]));
    check();
    const afterRoots = native.managedRoots();
    if (!isDeepStrictEqual(beforeRoots, afterRoots)) expired();
    if (picked === null) {
      phase = 'cancelled';
      return { cancelled: true };
    }
    const { canonical, physical } = verifyDirectoryIdentity(picked);
    chosenCandidate = canonical;
    phase = 'selected';
    return { cancelled: false, candidate: canonical, physical, managedRoots: [...afterRoots] };
  });
  const reached = (expected: typeof phase) => phase === expected;
  try {
    const answer = await call(ghostId, ticket) as HostLibraryPickResult;
    verify();
    if (!answer || typeof answer !== 'object' || typeof answer.ok !== 'boolean') expired();
    if (answer.ok) {
      if (!reached('selected') || chosenCandidate === null || answer.candidate !== chosenCandidate) expired();
    } else if (answer.cancelled === true) {
      if (!reached('cancelled')) expired();
    } else {
      if (!reached('selected')) expired();
    }
    return answer;
  } finally {
    requests.delete(ticket);
  }
}

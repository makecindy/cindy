import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isOrcaRemoteWorkerSessionId,
  parseOrcaRemoteWorkerWorktreeRequest,
  type OrcaRemoteWorkerOpenResult,
  type OrcaRemoteWorkerWorktreeIdentity,
  type OrcaRemoteWorkerWorktreeRequest,
  type OrcaRemoteWorkerWorktreeResult,
} from '@cindy/device-link';
import { workingDirEquals } from '../../shared/workingDir.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export type OpenOwnedWorker = Extract<OrcaRemoteWorkerWorktreeRequest, { action: 'open' }>;

export interface OwnedWorkerProject {
  baseRepo: string;
  commit: string;
  repoStamp: string;
  gitStamp: string;
}

export interface OwnedWorkerCheckoutIdentity {
  directory: string;
  gitEntry: string;
  commonDir: string;
  commonDirectory: string;
}

export interface OwnedWorkerCheckout {
  branch: string;
  generation: string;
  path: string;
  diskIdentity?: OwnedWorkerCheckoutIdentity;
}

type Ready = Extract<OrcaRemoteWorkerWorktreeResult, { state: 'ready' }>;
type CreationFailure = { failure: string };
const maxCreationFailureLength = 240;
type TargetLink = OrcaRemoteWorkerWorktreeIdentity & { controllerId: string };
export type TargetOwnedWorker = TargetLink & {
  signature?: string;
  project?: OwnedWorkerProject;
  checkout?: OwnedWorkerCheckout;
  ready?: Ready;
  creationFailure?: string;
  retainedWorktreePath?: string | null;
  phase: 'opening' | 'ready' | 'archiving' | 'archived' | 'abandoned';
};

export type LeadOwnedWorker = OrcaRemoteWorkerWorktreeIdentity & {
  proxySessionId: string;
  deviceId: string;
  label: string;
  leadTitle?: string;
  signature: string;
  ready?: Ready;
  retainedWorktreePath?: string | null;
  phase: 'opening' | 'attached' | 'archiving' | 'archived';
};

interface Records {
  lead: Record<string, LeadOwnedWorker>;
  target: Record<string, TargetOwnedWorker>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertLedgerSide(value: unknown): asserts value is Record<string, unknown> {
  if (!record(value)) throw new Error('[PRECONDITION_FAILED] Worker worktree ledger is unavailable');
  for (const [id, entry] of Object.entries(value)) {
    if (!record(entry) || entry.sessionId !== id || !isOrcaRemoteWorkerSessionId(id)
      || !isOrcaRemoteWorkerSessionId(entry.workerId) || !isOrcaRemoteWorkerSessionId(entry.teamId)
      || !isOrcaRemoteWorkerSessionId(entry.leadSessionId)) {
      throw new Error('[PRECONDITION_FAILED] Worker worktree ledger is invalid');
    }
  }
}

export function createOwnedWorkerLedger(file: string, assertCurrent: () => void) {
  const read = (): Records => {
    assertCurrent();
    const text = readAtomicFileSync(file, { repair: false });
    if (text === null) return { lead: Object.create(null), target: Object.create(null) };
    const raw: unknown = JSON.parse(text);
    if (!record(raw) || raw.version !== 1) throw new Error('[PRECONDITION_FAILED] Invalid Worker worktree ledger version');
    assertLedgerSide(raw.lead);
    assertLedgerSide(raw.target);
    return { lead: Object.assign(Object.create(null), raw.lead), target: Object.assign(Object.create(null), raw.target) };
  };
  return {
    read,
    update(change: (draft: Records) => void, assertWritable: () => void) {
      assertWritable();
      if (!fs.existsSync(file) && fs.existsSync(`${file}.bak`)) {
        throw new Error('[PRECONDITION_FAILED] Worker worktree ledger awaits recovery');
      }
      const draft = read();
      change(draft);
      const beforeWrite = () => { assertCurrent(); assertWritable(); };
      beforeWrite();
      atomicWriteFileSync(file, JSON.stringify({ version: 1, ...draft }), { beforeWrite, durable: true });
      if (process.platform !== 'win32') {
        const dir = fs.openSync(path.dirname(file), fs.constants.O_RDONLY);
        try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
      }
      assertCurrent();
    },
  };
}

export type OwnedWorkerLedger = ReturnType<typeof createOwnedWorkerLedger>;

export function ownedWorkerRequestSignature(request: OpenOwnedWorker): string {
  return createHash('sha256').update(JSON.stringify(parseOrcaRemoteWorkerWorktreeRequest(request))).digest('hex');
}

export function sameOwnedWorker(a: OrcaRemoteWorkerWorktreeIdentity, b: OrcaRemoteWorkerWorktreeIdentity): boolean {
  return a.sessionId === b.sessionId && a.workerId === b.workerId
    && a.teamId === b.teamId && a.leadSessionId === b.leadSessionId;
}

const ownedWorkerKeyPrefix = 'orca-owned-worker-v1_';

export function isOwnedWorkerRecoveryKey(key: string | undefined): boolean {
  return key?.startsWith(ownedWorkerKeyPrefix) === true;
}

export function ownedWorkerRecoveryKey(controllerId: string, request: OrcaRemoteWorkerWorktreeIdentity): string {
  const { sessionId, leadSessionId, teamId, workerId } = request;
  return ownedWorkerKeyPrefix + createHash('sha256').update(JSON.stringify([controllerId, sessionId, leadSessionId, teamId, workerId])).digest('hex');
}

export function isOwnedWorkerReply(raw: unknown, expected: OrcaRemoteWorkerWorktreeIdentity): raw is OrcaRemoteWorkerWorktreeResult {
  return record(raw) && raw.sessionId === expected.sessionId && raw.leadSessionId === expected.leadSessionId
    && raw.workerId === expected.workerId && raw.teamId === expected.teamId;
}

export function readOwnedWorkerCreationFailure(raw: unknown, expected: OrcaRemoteWorkerWorktreeIdentity): string | undefined {
  if (!isOwnedWorkerReply(raw, expected) || raw.state !== 'abandoned') return;
  const reason = raw.creationFailure;
  return typeof reason === 'string' && reason.trim() && reason.length <= maxCreationFailureLength &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason) ? reason : undefined;
}

export function ownedWorkerRetainedPath(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() && value.length <= 32767 &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ? value : undefined;
}

export function parseOwnedWorkerReady(raw: unknown, expected: OrcaRemoteWorkerWorktreeIdentity): Ready | null {
  if (!isOwnedWorkerReply(raw, expected) || raw.state !== 'ready' || !record(raw.worker)) return null;
  const { branch, generation, worker } = raw;
  if (typeof branch !== 'string' || !branch || typeof generation !== 'string' || !generation
    || worker.sessionId !== expected.sessionId || typeof worker.workingDir !== 'string' || !worker.workingDir
    || typeof worker.model !== 'string' || (worker.agentKind !== 'codex' && worker.agentKind !== 'pi'
      && worker.agentKind !== 'claude-code' && worker.agentKind !== 'acp')) return null;
  return raw as unknown as Ready;
}

interface TargetWorktreePorts {
  ledger: OwnedWorkerLedger;
  assertAccess(): void;
  admitWrite(): () => void;
  withSessionLock<T>(id: string, work: () => Promise<T>): Promise<T>;
  prepare(request: OpenOwnedWorker, existing: OwnedWorkerProject | undefined, check: () => void): Promise<OwnedWorkerProject | CreationFailure>;
  inspect(entry: TargetOwnedWorker): Promise<'none' | 'checkout' | 'bound' | 'unavailable' | 'terminal' | 'changed'>;
  create(entry: TargetOwnedWorker, project: OwnedWorkerProject, check: () => void): Promise<OwnedWorkerCheckout | CreationFailure>;
  start(entry: TargetOwnedWorker, request: OpenOwnedWorker, check: () => void): Promise<OrcaRemoteWorkerOpenResult>;
  settle(entry: TargetOwnedWorker, action: 'archive' | 'abandon', check: () => void):
    Promise<'settled' | 'pending' | 'identity-unconfirmed' | { retainedWorktreePath: string | null }>;
}

function changed(): never {
  throw new Error('[PRECONDITION_FAILED] Worker worktree identity changed; check the original Worker ID');
}

export function createOwnedWorkerReceiver(ports: TargetWorktreePorts) {
  return async (controllerId: string, raw: unknown): Promise<OrcaRemoteWorkerWorktreeResult> => {
    ports.assertAccess();
    const request = parseOrcaRemoteWorkerWorktreeRequest(raw);
    const replyIdentity: OrcaRemoteWorkerWorktreeIdentity = { sessionId: request.sessionId, workerId: request.workerId,
      teamId: request.teamId, leadSessionId: request.leadSessionId };
    const identity = { ...replyIdentity, controllerId };
    return ports.withSessionLock(identity.sessionId, async () => {
      const check = () => ports.assertAccess();
      check();
      let entry = ports.ledger.read().target[identity.sessionId];
      if (entry && (!sameOwnedWorker(entry, identity) || entry.controllerId !== controllerId)) changed();
      if (entry?.phase === 'archived') return { ...replyIdentity, state: 'archived' };
      if (entry?.phase === 'abandoned') return { ...replyIdentity, state: 'abandoned',
        ...(entry.creationFailure ? { creationFailure: entry.creationFailure } : {}),
        ...(entry.retainedWorktreePath === undefined ? {} : { retainedWorktreePath: entry.retainedWorktreePath }) };
      const inspection = entry && (request.action === 'archive' || request.action === 'abandon')
        ? undefined
        : await ports.inspect(entry ?? { ...identity, phase: 'opening' });
      check();
      if (request.action === 'status') {
        if (!entry && inspection === 'none') return { ...replyIdentity, state: 'missing' };
        if (entry?.phase === 'ready' && entry.ready && inspection === 'bound') return entry.ready;
        return { ...replyIdentity, state: 'pending' };
      }
      if (inspection === 'changed') changed();
      if (!entry && request.action !== 'open' && inspection !== 'none') changed();
      if (request.action === 'open') {
        const signature = ownedWorkerRequestSignature(request);
        if (entry?.signature !== undefined && signature !== entry.signature) changed();
        if (entry?.phase === 'ready' && entry.ready && inspection === 'bound') return entry.ready;
        if (entry?.phase === 'ready' || inspection === 'bound' || inspection === 'unavailable' || inspection === 'terminal' || entry?.phase === 'archiving') return { ...replyIdentity, state: 'pending' };
        const finish = ports.admitWrite();
        const save = (next: TargetOwnedWorker) =>
          ports.ledger.update(draft => { draft.target[identity.sessionId] = next; }, check);
        const abandonFailedCreation = (failure: string): OrcaRemoteWorkerWorktreeResult => {
          const creationFailure = failure.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').slice(0, maxCreationFailureLength);
          save({ ...(entry ?? identity), signature, phase: 'abandoned', creationFailure });
          return { ...replyIdentity, state: 'abandoned', creationFailure };
        };
        try {
          const project = await ports.prepare(request, entry?.project, check);
          check();
          if ('failure' in project) {
            if (entry || inspection !== 'none') throw new Error(project.failure);
            return abandonFailedCreation(project.failure);
          }
          entry ??= { ...identity, signature, project, phase: 'opening' };
          save(entry);
          const checkout = await ports.create(entry, project, check);
          check();
          if ('failure' in checkout) return abandonFailedCreation(checkout.failure);
          entry = { ...entry, checkout };
          save(entry);
          const worker = await ports.start(entry, request, check);
          check();
          if (worker.sessionId !== identity.sessionId || !workingDirEquals(worker.workingDir, checkout.path)
            || await ports.inspect(entry) !== 'bound') changed();
          check();
          const ready: Ready = { ...replyIdentity, state: 'ready', worker, branch: checkout.branch, generation: checkout.generation };
          save({ ...entry, phase: 'ready', ready });
          return ready;
        } finally {
          finish();
        }
      }
      const finish = ports.admitWrite();
      try {
        const settling: TargetOwnedWorker = { ...(entry ?? identity), phase: 'archiving' };
        ports.ledger.update(draft => { draft.target[identity.sessionId] = settling; }, check);
        const result = await ports.settle(settling, request.action, check);
        if (typeof result === 'object') {
          check();
          ports.ledger.update(draft => { draft.target[identity.sessionId] = { ...settling, ...result, phase: 'abandoned' }; }, check);
          return { ...replyIdentity, ...result, state: 'abandoned' };
        }
        if (result !== 'settled') return { ...replyIdentity, state: 'pending',
          ...(result === 'identity-unconfirmed' ? { reason: 'checkout-identity-unconfirmed' as const } : {}) };
        check();
        const state = request.action === 'archive' ? 'archived' : 'abandoned';
        ports.ledger.update(draft => { draft.target[identity.sessionId] = { ...settling, phase: state }; }, check);
        return { ...replyIdentity, state };
      } finally {
        finish();
      }
    });
  };
}

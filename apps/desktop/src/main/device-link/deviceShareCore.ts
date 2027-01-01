import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { prepareDeviceShare, type DeviceSharePreparation } from './deviceSharePreparation.js';
import { readSharedProjectContext } from './deviceShareContextCore.js';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { adaptDeviceShareToExecutionSubject, evaluateCapabilityPolicy } from '@cindy/maker-shared/execution-policy';
import { z } from 'zod';
import { COMMAND_NOT_STARTED_MESSAGE, type CommandPermit } from '../maker-host/command-admission.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { deviceSharePolicySchema, deviceSharePrepareSchema, type DeviceSharePolicy } from '../../shared/deviceShare.js';

const permission = { plan: 0, ask: 1, bypassPermissions: 2 };
const COMMAND_NOT_STARTED_EXIT_CODE = 75;
const filename = z.string().min(1).max(4096).refine(s => !s.includes('\0'));
const content = z.string().max(524288);
const actionSchema = z.union([
  z.object({ kind: z.enum(['stat', 'list', 'mkdir']), path: filename }).strict(),
  z.object({ kind: z.literal('read'), path: filename, offset: z.number().int().nonnegative().optional(), limit: z.number().int().positive().optional() }).strict(),
  z.object({ kind: z.literal('shell'), cwd: filename.optional(), command: z.string().min(1).max(65536).refine(s => !s.includes('\0')),
    timeout: z.number().finite().positive().optional() }).strict(),
  z.object({ kind: z.literal('write'), path: filename, content }).strict(),
  z.object({ kind: z.literal('edit'), path: filename, oldText: content.min(1), newText: content, replaceAll: z.boolean() }).strict(),
]);
export type DeviceShareAction = z.infer<typeof actionSchema>;
const address = { workspaceId: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.string().uuid() };
const command = z.discriminatedUnion('op', [
  deviceSharePrepareSchema,
  z.object({ op: z.literal('release'), workspaceId: address.workspaceId }).strict(),
  z.object({ op: z.literal('context'), workspaceId: address.workspaceId }).strict(),
  z.object({ op: z.literal('describe') }).strict(),
  z.object({ op: z.literal('execute'), ...address, action: actionSchema, requestedMode: z.literal('ask').optional(), approved: z.literal(true).optional() }).strict(),
  z.object({ op: z.literal('cancel'), ...address }).strict(),
]);
function permits(policy: DeviceSharePolicy, input: z.infer<typeof deviceSharePrepareSchema>) {
  return permission[input.permissionMode] <= permission[policy.maxPermissionMode] &&
    (input.useWorktree ? input.permissionMode !== 'plan' && policy.worktree !== 'disabled' : policy.worktree !== 'required') &&
    (input.projectRoot ? policy.directories.includes(input.projectRoot) :
      (process.platform !== 'linux' && input.permissionMode !== 'plan') || policy.directories.includes(input.workingDir));
}

const allocation = z.object({
  input: deviceSharePrepareSchema, cwd: filename, worktreeProjectRoot: filename.optional(),
  retainWorktree: z.literal(true).optional(), terminationUnconfirmed: z.literal(true).optional(),
});
export interface DeviceShareGuest {
  shareId: string;
  memberId: string;
  guestSubject: string;
  memberVersion: number;
  isCurrent(): boolean;
}
export interface DeviceShareWorkspace {
  readonly isolatesShellDescendants?: boolean;
  admit?(scopeId: string, command: string, signal: AbortSignal): Promise<CommandPermit>;
  release?(root: string, workspaceId: string, signal: AbortSignal): Promise<void>;
  open(directory: string, worktreeId: string | null, policy: DeviceSharePolicy, signal: AbortSignal,
    projectRoot?: string, preparation?: DeviceSharePreparation): Promise<{ cwd: string; worktreeProjectRoot?: string }>;
  run(cwd: string, action: DeviceShareAction, root: string, signal: AbortSignal, restrictReads?: boolean): Promise<{ text: string; exitCode?: number; timedOut?: true }>;
}
export function deviceShareOwnerKey(realm: string, owner: string, device: string, network: string, root: string) {
  return hash(realm, owner, device, network, root);
}

function hash(...values: unknown[]) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}
function file<T>(target: string, schema: z.ZodType<T>): T | undefined {
  try { return schema.parse(JSON.parse(readFileSync(target, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}
function denied(): never { throw new Error('DEVICE_SHARE_DENIED'); }

const draining = new Map<string, { remaining: number; done: PromiseWithResolvers<void> }>();
const unsavedQuarantines = new Set<string>();
const removedWorktrees = new Map<string, string>();
const deferredRevocations = new Map<string, { root: string; shareId: string }>();
const replayWindowMs = 600_000;
const recentRequests = new Map<string, { pending: Set<string>; ids: Map<string, number>; expiry?: NodeJS.Timeout }>();

function reserveRequest(root: string, key: string) {
  let recent = recentRequests.get(root);
  if (!recent) {
    recent = { pending: new Set(), ids: new Map() };
    recentRequests.set(root, recent);
  }
  const now = Date.now();
  for (const [id, expires] of recent.ids) {
    if (expires > now) break;
    recent.ids.delete(id);
  }
  if (recent.pending.has(key) || recent.ids.has(key) || recent.pending.size + recent.ids.size >= 8192) denied();
  clearTimeout(recent.expiry);
  recent.pending.add(key);
  return () => {
    recent.pending.delete(key);
    recent.ids.set(key, Date.now() + replayWindowMs);
    if (!recent.pending.size) recent.expiry = setTimeout(() => recentRequests.delete(root), replayWindowMs).unref();
  };
}

export class DeviceShareHost {
  private closed = false;
  private readonly active = new Map<string, { executing: boolean; shareId: string; target: string; abort: AbortController; input: z.infer<typeof deviceSharePrepareSchema> }>();
  private readonly pendingCleanup = new Set<string>();
  private readonly cleanupFlights = new Map<string, Promise<void>>();
  private readonly blocked = new Set<string>();

  constructor(private readonly root: string, private readonly workspace: DeviceShareWorkspace,
    private readonly current: () => boolean, private readonly canExecute: () => boolean = () => true) {}

  hasSharedExecution(): boolean {
    for (const job of this.active.values()) if (job.executing) return true;
    return false;
  }

  private folder(shareId: string) { return path.join(this.root, hash(shareId)); }

  policy(shareId: string) {
    if (this.closed || this.blocked.has(shareId) || !this.current()) return;
    return file(path.join(this.folder(shareId), 'policy.json'), deviceSharePolicySchema.nullable()) ?? undefined;
  }

  update(shareId: string, policy: DeviceSharePolicy | null) {
    if (this.closed || !this.current()) denied();
    const next = policy && deviceSharePolicySchema.parse(policy);
    this.blocked.add(shareId);
    try {
      atomicWriteFileSync(path.join(this.folder(shareId), 'policy.json'), JSON.stringify(next), { durable: true });
      if (next) {
        this.blocked.delete(shareId);
        this.pendingCleanup.delete(shareId);
        deferredRevocations.delete(this.folder(shareId));
      }
    } finally {
      for (const job of this.active.values()) {
        if (job.shareId === shareId && (!next || this.blocked.has(shareId) || !permits(next, job.input))) job.abort.abort();
      }
    }
  }

  async resumeRevokedCleanup() {
    if (this.closed || !this.current()) return;
    const work: Promise<void>[] = [];
    for (const [folder, pending] of deferredRevocations) {
      if (pending.root !== this.root) continue;
      if (file(path.join(folder, 'policy.json'), deviceSharePolicySchema.nullable()) !== null) {
        deferredRevocations.delete(folder);
        continue;
      }
      deferredRevocations.delete(folder);
      this.blocked.add(pending.shareId);
      work.push(this.cleanupRevoked(pending.shareId));
    }
    await Promise.all(work);
  }

  private deferRevocation(shareId: string) {
    if (!this.blocked.has(shareId)) return;
    deferredRevocations.set(this.folder(shareId), { root: this.root, shareId });
    if (deferredRevocations.size > 512) deferredRevocations.delete(deferredRevocations.keys().next().value!);
  }

  async cleanupRevoked(shareId: string) {
    if (!this.blocked.has(shareId)) return;
    if (this.closed) { this.deferRevocation(shareId); return; }
    this.pendingCleanup.add(shareId);
    if (!this.current() || this.running(shareId)) return;
    const existing = this.cleanupFlights.get(shareId);
    if (existing) return existing;
    let completed = false;
    const flight = this.releaseRevoked(shareId).then(done => { completed = done; });
    this.cleanupFlights.set(shareId, flight);
    try { await flight; }
    finally {
      this.cleanupFlights.delete(shareId);
      if (completed || !this.blocked.has(shareId)) this.pendingCleanup.delete(shareId);
      else if (this.closed) this.deferRevocation(shareId);
    }
  }

  private async releaseRevoked(shareId: string): Promise<boolean> {
    const folder = this.folder(shareId);
    const revoked = () => !this.closed && this.current() && this.blocked.has(shareId) && !this.running(shareId);
    let incomplete = false;
    const deferred: Promise<void>[] = [];
    const cleanup = async (target: string) => {
      if (!revoked()) { incomplete = true; return; }
      if (this.unavailable(target)) { if (!unsavedQuarantines.has(target)) incomplete = true; return; }
      const record = file(target, allocation);
      if (!record || record.terminationUnconfirmed || record.input.shareId !== shareId) return;
      if (record.input.useWorktree && (record.retainWorktree || !record.input.projectRoot || !this.workspace.release)) return;
      const abort = new AbortController();
      const done = Promise.withResolvers<void>();
      draining.set(target, { remaining: 1, done });
      const timer = setInterval(() => { if (!revoked()) abort.abort(); }, 250);
      try {
        await this.release(target, record, abort.signal, revoked);
      } catch {
        incomplete = true;
      } finally {
        clearInterval(timer);
        draining.delete(target);
        done.resolve();
      }
    };
    let members;
    try { members = readdirSync(folder, { withFileTypes: true }); } catch { return !incomplete && revoked(); }
    for (const member of members) {
      if (!member.isDirectory() || !address.workspaceId.safeParse(member.name).success) continue;
      const dir = path.join(folder, member.name, 'workspaces');
      let records: string[];
      try { records = readdirSync(dir); } catch { continue; }
      for (const name of records) {
        if (!revoked()) return false;
        if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
        const target = path.join(dir, name);
        const drain = draining.get(target);
        if (drain) deferred.push(drain.done.promise.then(() => cleanup(target)).catch(() => { incomplete = true; }));
        else await cleanup(target).catch(() => { incomplete = true; });
      }
    }
    await Promise.all(deferred);
    return !incomplete && revoked();
  }

  private unavailable(target: string) {
    return unsavedQuarantines.has(target) || draining.has(target);
  }

  private async release(target: string, record: z.infer<typeof allocation>, signal: AbortSignal, allowed?: () => boolean) {
    const { input } = record;
    if (input.useWorktree) {
      if (record.retainWorktree || !input.projectRoot || !this.workspace.release) return denied();
      const fingerprint = hash(record);
      if (removedWorktrees.get(target) !== fingerprint) {
        await this.workspace.release(input.projectRoot, path.basename(target, '.json'), signal);
        removedWorktrees.set(target, fingerprint);
        if (removedWorktrees.size > 512) removedWorktrees.delete(removedWorktrees.keys().next().value!);
      }
    }
    signal.throwIfAborted();
    if (this.closed || !this.current() || (allowed && !allowed())) return denied();
    if (input.useWorktree && hash(file(target, allocation)) !== hash(record)) return denied();
    unlinkSync(target);
    removedWorktrees.delete(target);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const shareId of this.pendingCleanup) this.deferRevocation(shareId);
    for (const { target } of this.active.values()) {
      const drain = draining.get(target);
      if (drain) drain.remaining++;
      else draining.set(target, { remaining: 1, done: Promise.withResolvers<void>() });
    }
    for (const job of this.active.values()) job.abort.abort();
  }

  running(shareId: string) {
    return [...this.active.values()].filter(item => item.shareId === shareId).length;
  }

  async handle(guest: DeviceShareGuest, raw: unknown) {
    const { shareId, memberId, guestSubject, memberVersion } = guest;
    const valid = () => !this.closed && this.current() && guest.isCurrent() && !this.blocked.has(shareId);
    const assert = () => { if (!valid()) denied(); };
    assert();
    const policy = this.policy(shareId);
    if (!policy) return denied();
    const member = hash(memberId, guestSubject, memberVersion);
    const dir = path.join(this.folder(shareId), member, 'workspaces');
    const request = command.parse(raw);
    if (request.op === 'describe') return { policy, platform: process.platform, shellTimeout: true, projectContext: true };
    const workspaceId = request.op === 'prepare' ? hash(shareId, memberId, request.clientId) : request.workspaceId;
    const target = path.join(dir, workspaceId + '.json');
    const key = request.op === 'prepare' || request.op === 'context' || request.op === 'release' ? target : target + ':' + request.requestId;
    if (request.op === 'cancel') {
      this.active.get(key)?.abort.abort();
      return { cancelled: true };
    }
    let existing = file(target, allocation);
    if (this.unavailable(target) || existing?.terminationUnconfirmed) return denied();
    if (existing && removedWorktrees.has(target) && removedWorktrees.get(target) === hash(existing)) {
      if (request.op === 'prepare') existing = undefined;
      else if (request.op !== 'release') return denied();
    }
    const input = request.op === 'prepare' ? request : existing?.input;
    if (!input || input.shareId !== shareId || !permits(policy, input)) return denied();
    const projectRoot = input.projectRoot && (input.useWorktree
      ? existing?.worktreeProjectRoot ?? path.join(input.projectRoot, MANAGED_WORKTREE_DIR_NAME, workspaceId) : input.projectRoot);
    const prepared = (cwd: string, root = projectRoot) => ({
      workspaceId, workingDir: cwd, platform: process.platform, ...(root ? { projectRoot: root } : {}),
    });
    if (request.op === 'prepare' && existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) return denied();
      return prepared(existing.cwd);
    }
    if (request.op === 'release' && (!projectRoot || [...this.active.keys()].some(id => id.startsWith(target + ':')))) return denied();
    if (this.active.has(target) || this.active.has(key) || this.running(shareId) >= 8) return denied();
    const abort = new AbortController();
    const job = { executing: false, shareId, target, abort, input };
    this.active.set(key, job);
    let settle: (() => void) | undefined;
    let permit: CommandPermit | undefined;
    const guard = setInterval(() => { if (!valid()) abort.abort(); }, 500);
    try {
      if (request.op === 'prepare') {
        const check = () => {
          assert();
          abort.signal.throwIfAborted();
          const current = file(target, allocation);
          if (current && removedWorktrees.get(target) !== hash(current)) denied();
        };
        return await prepareDeviceShare(this.folder(shareId), member, workspaceId, request, check, async preparation => {
          const opened = await this.workspace.open(input.workingDir, input.useWorktree ? workspaceId : null,
            policy, abort.signal, input.projectRoot, preparation);
          if (preparation) preparation.check();
          else check();
          atomicWriteFileSync(target, JSON.stringify({ input, ...opened }), { durable: true });
          removedWorktrees.delete(target);
          return prepared(opened.cwd, input.projectRoot && opened.worktreeProjectRoot);
        });
      }
      if (!existing) return denied();
      if (request.op === 'release') {
        await this.release(target, existing, abort.signal);
        assert();
        return { released: true };
      }
      if (request.op === 'context') {
        if (!projectRoot) return denied();
        const context = await readSharedProjectContext(projectRoot, existing.cwd, abort.signal);
        assert();
        abort.signal.throwIfAborted();
        return { ...context, canRequestWrite: policy.maxPermissionMode !== 'plan' };
      }
      const mutation = !['read', 'list', 'stat'].includes(request.action.kind);
      const requested = request.requestedMode;
      if (requested && (!projectRoot || input.permissionMode !== 'plan' || !request.approved || !mutation)) return denied();
      const mode = requested ?? input.permissionMode;
      if (requested) job.input = { ...input, permissionMode: requested };
      const subject = adaptDeviceShareToExecutionSubject({ mode, maximum: policy.maxPermissionMode });
      const { verdict } = evaluateCapabilityPolicy(subject, 'workspaceWrite');
      if (mutation && !(verdict === 'allow' || (verdict === 'ask' && request.approved))) return denied();
      if (!this.canExecute()) return denied();
      settle = reserveRequest(this.root, key);
      if (request.action.kind === 'shell' && this.workspace.admit) {
        permit = await this.workspace.admit(`device-share-${workspaceId}`, request.action.command, abort.signal);
        assert();
        abort.signal.throwIfAborted();
        if (!this.canExecute()) return denied();
        if (permit.status === 'refused') return { text: COMMAND_NOT_STARTED_MESSAGE, exitCode: COMMAND_NOT_STARTED_EXIT_CODE };
      }
      if (request.action.kind === 'shell' && input.useWorktree && !existing.retainWorktree && !this.workspace.isolatesShellDescendants) {
        existing.retainWorktree = true;
        atomicWriteFileSync(target, JSON.stringify(existing), { durable: true });
      }
      job.executing = true;
      const output = await this.workspace.run(existing.cwd, request.action, input.projectRoot ?? input.workingDir, abort.signal, verdict === 'deny');
      assert();
      abort.signal.throwIfAborted();
      return output;
    } catch (error) {
      if (existing && error instanceof Error && error.message === 'DEVICE_SHARE_TERMINATION_UNCONFIRMED') {
        unsavedQuarantines.add(target);
        for (const sibling of this.active.values()) {
          if (sibling.target === target) sibling.abort.abort();
        }
        atomicWriteFileSync(target, JSON.stringify({ ...existing, terminationUnconfirmed: true }), { durable: true });
        unsavedQuarantines.delete(target);
      }
      throw error;
    } finally {
      permit?.release();
      clearInterval(guard);
      settle?.();
      this.active.delete(key);
      const drain = this.closed && draining.get(target);
      if (drain && --drain.remaining === 0) {
        draining.delete(target);
        drain.done.resolve();
      }
      if (!this.running(shareId) && this.pendingCleanup.has(shareId)) {
        void this.cleanupRevoked(shareId).catch(() => undefined);
      }
    }
  }
}

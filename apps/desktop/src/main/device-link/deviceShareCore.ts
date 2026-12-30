import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { adaptDeviceShareToExecutionSubject, evaluateCapabilityPolicy } from '@cindy/maker-shared/execution-policy';
import { z } from 'zod';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { deviceSharePolicySchema, deviceSharePrepareSchema, type DeviceSharePolicy } from '../../shared/deviceShare.js';

const permission = { plan: 0, ask: 1, bypassPermissions: 2 };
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
  z.object({ op: z.literal('describe') }).strict(),
  z.object({ op: z.literal('execute'), ...address, action: actionSchema, approved: z.literal(true).optional() }).strict(),
  z.object({ op: z.literal('cancel'), ...address }).strict(),
]);
function permits(policy: DeviceSharePolicy, input: z.infer<typeof deviceSharePrepareSchema>) {
  return permission[input.permissionMode] <= permission[policy.maxPermissionMode] &&
    (input.useWorktree ? input.permissionMode !== 'plan' && policy.worktree !== 'disabled' : policy.worktree !== 'required') &&
    ((process.platform !== 'linux' && input.permissionMode !== 'plan') || policy.directories.includes(input.workingDir));
}

const allocation = z.object({ input: deviceSharePrepareSchema, cwd: filename });
export interface DeviceShareGuest {
  shareId: string;
  memberId: string;
  guestSubject: string;
  memberVersion: number;
  isCurrent(): boolean;
}
export interface DeviceShareWorkspace {
  open(directory: string, worktreeId: string | null, policy: DeviceSharePolicy, signal: AbortSignal): Promise<string>;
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

export class DeviceShareHost {
  private readonly completed = new Map<string, number>();
  private readonly active = new Map<string, { shareId: string; abort: AbortController; input: z.infer<typeof deviceSharePrepareSchema> }>();
  private readonly blocked = new Set<string>();

  constructor(private readonly root: string, private readonly workspace: DeviceShareWorkspace,
    private readonly current: () => boolean) {}

  private folder(shareId: string) { return path.join(this.root, hash(shareId)); }

  policy(shareId: string) {
    if (this.blocked.has(shareId) || !this.current()) return;
    return file(path.join(this.folder(shareId), 'policy.json'), deviceSharePolicySchema.nullable()) ?? undefined;
  }

  update(shareId: string, policy: DeviceSharePolicy | null) {
    if (!this.current()) denied();
    const next = policy && deviceSharePolicySchema.parse(policy);
    this.blocked.add(shareId);
    try {
      atomicWriteFileSync(path.join(this.folder(shareId), 'policy.json'), JSON.stringify(next), { durable: true });
      if (next) this.blocked.delete(shareId);
    } finally {
      for (const job of this.active.values()) {
        if (job.shareId === shareId && (!next || this.blocked.has(shareId) || !permits(next, job.input))) job.abort.abort();
      }
    }
  }

  close() {
    for (const job of this.active.values()) job.abort.abort();
  }

  running(shareId: string) {
    return [...this.active.values()].filter(item => item.shareId === shareId).length;
  }

  async handle(guest: DeviceShareGuest, raw: unknown) {
    const { shareId, memberId, guestSubject, memberVersion } = guest;
    const valid = () => this.current() && guest.isCurrent() && !this.blocked.has(shareId);
    const assert = () => { if (!valid()) denied(); };
    assert();
    const policy = this.policy(shareId);
    if (!policy) return denied();
    const dir = path.join(this.folder(shareId), hash(memberId, guestSubject, memberVersion), 'workspaces');
    const request = command.parse(raw);
    if (request.op === 'describe') return { policy, platform: process.platform, shellTimeout: true };
    const workspaceId = request.op === 'prepare' ? hash(shareId, memberId, request.clientId) : request.workspaceId;
    const target = path.join(dir, workspaceId + '.json');
    const key = request.op === 'prepare' ? target : target + ':' + request.requestId;
    if (request.op === 'cancel') {
      this.active.get(key)?.abort.abort();
      return { cancelled: true };
    }
    const existing = file(target, allocation);
    const input = request.op === 'prepare' ? request : existing?.input;
    if (!input || input.shareId !== shareId || !permits(policy, input)) return denied();
    if (request.op === 'prepare' && existing) {
      if (JSON.stringify(existing.input) !== JSON.stringify(input)) return denied();
      return { workspaceId, workingDir: existing.cwd, platform: process.platform };
    }
    if (this.active.has(key) || this.running(shareId) >= 8) return denied();
    const abort = new AbortController();
    this.active.set(key, { shareId, abort, input });
    const guard = setInterval(() => { if (!valid()) abort.abort(); }, 500);
    try {
      if (request.op === 'prepare') {
        const cwd = await this.workspace.open(input.workingDir, input.useWorktree ? workspaceId : null, policy, abort.signal);
        assert();
        abort.signal.throwIfAborted();
        atomicWriteFileSync(target, JSON.stringify({ input, cwd }), { durable: true });
        return { workspaceId, workingDir: cwd, platform: process.platform };
      }
      if (!existing) return denied();
      const mutation = !['read', 'list', 'stat'].includes(request.action.kind);
      const subject = adaptDeviceShareToExecutionSubject({ mode: input.permissionMode, maximum: policy.maxPermissionMode });
      const { verdict } = evaluateCapabilityPolicy(subject, 'workspaceWrite');
      if (mutation && !(verdict === 'allow' || (verdict === 'ask' && request.approved))) return denied();
      const now = Date.now();
      for (const [id, expires] of this.completed) {
        if (expires > now) break;
        this.completed.delete(id);
      }
      if (this.completed.has(key) || this.completed.size >= 8192) return denied();
      this.completed.set(key, now + 600000);
      const output = await this.workspace.run(existing.cwd, request.action, input.workingDir, abort.signal, verdict === 'deny');
      assert();
      abort.signal.throwIfAborted();
      return output;
    } finally {
      clearInterval(guard);
      this.active.delete(key);
    }
  }
}

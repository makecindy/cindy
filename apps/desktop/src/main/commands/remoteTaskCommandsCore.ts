import { z } from 'zod';
import type { TaskArchivePreview, TaskArchiveProtection, TaskArchiveSettings } from '../../shared/taskManagement.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import type { CommandTask } from './commandTask.js';

export type OperationCheck = () => void;
const operations = new AsyncLocalStorage<OperationCheck>();

export function currentDeviceOperation() {
  return operations.getStore();
}

export function withDeviceOperation<T>(check: OperationCheck, run: () => T): T {
  const parent = currentDeviceOperation();
  const checkBoth = parent ? () => { parent(); check(); } : check;
  checkBoth();
  return operations.run(checkBoth, run);
}

export function withoutDeviceOperation<T>(run: () => T): T {
  return operations.exit(run);
}

export async function runDeviceCommand<T>(
  raw: unknown,
  check: OperationCheck,
  authorize: (cwd: string) => Promise<{ allowed: boolean; workingDir?: string }>,
  execute: (command: { cmdLine: string; cwd: string }) => Promise<T>,
  tasks?: {
    read(sessionId: string): Promise<CommandTask | null>;
    runSsh?(
      command: { cmdLine: string; cwd: string | null; hostId: string },
      assertCurrent: OperationCheck,
    ): Promise<T>;
  },
) {
  check();
  const input = requireObject(raw, 'input');
  const cmdLine = requireString(input.cmdLine, 'cmdLine').trim();
  if (input.sessionId !== undefined) {
    const task = await tasks?.read(requireString(input.sessionId, 'sessionId'));
    check();
    if (!task) throwIpcError('PRECONDITION_FAILED', 'task record is unavailable; command was not run');
    if (task.remoteHostId) {
      if (!tasks?.runSsh)
        throwIpcError('UNSUPPORTED_CAPABILITY', '/cmd is not supported for SSH tasks on this device');
      const output = await tasks.runSsh(
        { cmdLine, cwd: task.workingDir, hostId: task.remoteHostId },
        check,
      );
      check();
      return output;
    }
  }
  const cwd = requireString(input.cwd, 'cwd');
  const result = await authorize(cwd);
  if (!result.allowed) throwIpcError('INVALID_PARAMS', `working directory not allowed: ${cwd}`);
  check();
  const output = await execute({ cmdLine, cwd: result.workingDir ?? cwd });
  check();
  return output;
}

export async function routeTaskCopy<Request extends { action: string }, Result>(
  request: Request, device: unknown, self: () => string | null | undefined,
  shared: (id: string) => boolean, local: (request: Request) => Promise<Result>,
  remote: (id: string, request: Request) => Promise<Result>, check: OperationCheck,
) {
  if (['receive', 'receipt', 'cancel-receive'].includes(request.action))
    throwIpcError('PERMISSION_DENIED', 'MIGRATION_ACCESS_REVOKED');
  check();
  if (device == null || device === self()) return local(request);
  if (typeof device !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(device) || shared(device))
    throw new Error('MIGRATION_TARGET_INVALID');
  return remote(device, request);
}

export async function runLocalRelayCommand<C extends { type: string }, R>(raw: unknown, ports: {
  remote(): boolean; check(): void; parse(value: unknown): C | null;
  execute(command: C): Promise<R>; changed(): void;
}) {
  if (ports.remote()) throwIpcError('PERMISSION_DENIED', 'Self-hosted relay settings are local only');
  ports.check();
  const command = ports.parse(raw);
  if (!command) throwIpcError('INVALID_PARAMS', 'Invalid self-hosted relay command');
  const result = await ports.execute(command);
  ports.check();
  if (!['state', 'check-server', 'deployment-status', 'export-agent-net-bootstrap', 'refresh-account-relays',
    'peer-agent-net', 'peer-app-update', 'self-app-update'].includes(command.type)) ports.changed();
  return result;
}

const ids = z.array(z.string().min(1).max(512)).max(20_000);
const days = z.number().int().min(1).max(365);
const owner = z.strictObject({
  ownerId: z.string().min(1).max(512),
  ownerGeneration: z.number().int().nonnegative(),
});
export const archiveRequestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('read') }),
  z.strictObject({ operation: z.literal('reset'), owner }),
  z.strictObject({ operation: z.literal('preview'), days: days.optional() }),
  z.strictObject({
    operation: z.literal('update'),
    owner,
    patch: z.strictObject({ enabled: z.boolean().optional(), days: days.optional() }),
  }),
  z.strictObject({ operation: z.literal('undo'), owner, batchId: z.string().uuid() }),
  z.strictObject({
    operation: z.literal('protect'),
    value: owner.extend({ viewed: ids, drafts: ids }),
  }),
]);

export interface ArchiveCommandPorts {
  read(): TaskArchiveSettings;
  preview(days?: number): Promise<TaskArchivePreview>;
  undo(batch: string, check: OperationCheck): Promise<{ restored: number }>;
  settings(patch: Partial<TaskArchiveSettings> | null): Promise<TaskArchiveSettings>;
  protect(value: TaskArchiveProtection): void;
  changed(): void;
}

export async function executeArchiveRequest(request: z.infer<typeof archiveRequestSchema>, check: OperationCheck, ports: ArchiveCommandPorts) {
  check();
  switch (request.operation) {
    case 'read': return ports.read();
    case 'preview': {
      const value = await ports.preview(request.days);
      check();
      return value;
    }
    case 'undo': {
      const result = await withDeviceOperation(check, () => ports.undo(request.batchId, check));
      check();
      ports.changed();
      return result;
    }
    case 'protect': return ports.protect(request.value);
    case 'reset':
    case 'update': return withDeviceOperation(check, () => ports.settings(request.operation === 'reset' ? null : request.patch));
  }
}

export function createWaitingDeviceMoves<S extends { root: string; assertCurrent(): void }>() {
  type Waiting = { recordId: string; sessionId: string; scope: S };
  const byMember = new Map<string, Waiting>();
  return {
    get: (id: string) => byMember.get(id),
    watch(record: { id: string; sessionId: string }, members: readonly string[], scope: S) {
      scope.assertCurrent();
      const original = byMember.get(record.sessionId);
      if (original?.recordId === record.id && original.scope.root === scope.root) return original;
      const pending = {recordId: record.id, sessionId: record.sessionId, scope};
      for (const member of members) byMember.set(member, pending);
      return pending;
    },
    release(id: string, expected = byMember.get(id)) {
      for (const [member, pending] of byMember) if (pending === expected) byMember.delete(member);
    },
    resume(pending: Waiting) {
      if (byMember.get(pending.sessionId) !== pending) return false;
      pending.scope.assertCurrent();
      return true;
    },
  };
}

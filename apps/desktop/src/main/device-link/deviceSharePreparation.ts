import { lstatSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { deviceSharePrepareSchema, type DeviceSharePrepare } from '../../shared/deviceShare.js';
import { MANAGED_WORKTREE_DIR_NAME } from '../../shared/managedWorktreePaths.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';
import { withWorktreeResourceLocks } from '../worktree/resourceLock.js';

const checkout = z.object({
  root: z.string(), directory: z.string(), link: z.string(), treePath: z.string(),
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
}).strict();

const intent = z.object({
  member: z.string(), grant: z.string(), input: deviceSharePrepareSchema,
  checkout: checkout.optional(), verifying: z.literal(true).optional(),
}).strict();

export type SharedCheckout = z.infer<typeof checkout>;

export interface DeviceSharePreparation {
  previous?: SharedCheckout;
  check(): void;
  begin(): void;
  confirm(value: SharedCheckout): void;
}

function denied(): never { throw new Error('DEVICE_SHARE_DENIED'); }

export function preparationIdentity(file: string, directory: boolean) {
  const stat = lstatSync(file, { bigint: true });
  if (!(directory ? stat.isDirectory() : stat.isFile()) || !stat.ino) denied();
  const identity = [stat.dev, stat.ino, stat.birthtimeNs];
  if (!directory) identity.push(stat.ctimeNs, stat.mtimeNs);
  return identity.join(':');
}

function readPending(file: string) {
  try { return intent.parse(JSON.parse(readFileSync(file, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function prepareDeviceShare<T>(
  folder: string, member: string, id: string, input: DeviceSharePrepare, assertCurrent: () => void,
  run: (preparation?: DeviceSharePreparation) => Promise<T>,
) {
  const file = path.join(folder, 'preparing', id + '.pending');
  const policy = path.join(folder, 'policy.json');
  const grant = input.useWorktree ? preparationIdentity(policy, false) : undefined;
  const target = path.join(input.projectRoot ?? input.workingDir, MANAGED_WORKTREE_DIR_NAME, id);
  const check = () => {
    assertCurrent();
    if (grant && preparationIdentity(policy, false) !== grant) denied();
  };
  return withWorktreeResourceLocks(input.useWorktree ? [file, target] : [file], async () => {
    check();
    const pending = readPending(file);
    if (pending && (pending.verifying || pending.member !== member || pending.grant !== grant || !pending.checkout ||
      JSON.stringify(pending.input) !== JSON.stringify(input))) denied();
    if (!grant) return run();
    const record = { member, grant, input };
    let started = !!pending;
    if (pending) atomicWriteFileSync(file, JSON.stringify({ ...pending, verifying: true }), { durable: true });
    const result = await run({
      previous: pending?.checkout,
      check,
      begin() {
        check();
        if (started) denied();
        atomicWriteFileSync(file, JSON.stringify(record), { durable: true });
        started = true;
      },
      confirm(value) {
        if (!started || pending) denied();
        atomicWriteFileSync(file, JSON.stringify({ ...record, checkout: value }), { durable: true });
      },
    }).catch(error => {
      if (pending && !(error instanceof Error && error.message === 'DEVICE_SHARE_TERMINATION_UNCONFIRMED')) {
        atomicWriteFileSync(file, JSON.stringify(pending), { durable: true });
      }
      throw error;
    });
    if (started) {
      try { unlinkSync(file); } catch { return result; }
    }
    return result;
  });
}

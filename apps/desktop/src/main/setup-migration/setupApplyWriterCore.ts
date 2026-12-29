import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createIpcError } from '../../shared/ipc-errors.js';
import { withSecurityBoundaryLock } from '../device-link/crossProcessLock.js';
import { readSetupExecutionMark } from './setupExecutionCore.js';
import { renameSyncWithRetry, stageExclusiveFileSync } from '../utils/atomicWriteFile.js';

export type SetupWriterBinding = { owner: string; profile: string; instance: string; document: string };
type Desktop = { writer: 'desktop'; epoch: number };
type Offered = { writer: 'host'; epoch: number; owner: string; binding: string; offer: string; token: string; claimed: false };
type Claimed = Omit<Offered, 'claimed'> & { claimed: true; claim: string };
type Role = Desktop | Offered | Claimed;
export type SetupWriterHandoff = { epoch: number; offer: string; token: string };
export type SetupWriterRetirement = {
  root: string;
  account: Pick<SetupWriterBinding, 'owner' | 'profile'>;
  admission(): void;
  summary(): string | null;
};
export type SetupWriterLease = {
  epoch: number;
  assertCurrent(): void;
  release(): Promise<void>;
  retire(input: SetupWriterRetirement): Promise<void>;
};

const FILE = 'setup-migration-writer.json';
const LOCK = 'setup-migration-apply.json.lock';
const MAX_BYTES = 4096;

function moved(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Device migration is handled by another process');
}

function digest(text: string) {
  return createHash('sha256').update(text).digest('hex');
}

function fields(values: readonly string[]) {
  if (values.some(field => typeof field !== 'string' || !field || field.length > 512)) moved();
  return digest(JSON.stringify(values));
}

const bindingOf = (binding: SetupWriterBinding) =>
  fields([binding.owner, binding.profile, binding.instance, binding.document]);
const ownerOf = (binding: Pick<SetupWriterBinding, 'owner' | 'profile'>) => fields([binding.owner, binding.profile]);

function same(left: string, right: string) {
  return left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

export function readSetupWriter(root: string): Role {
  const file = path.join(root, FILE);
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) {
    if (fs.lstatSync(file + '.bak', { bigint: true, throwIfNoEntry: false })) moved();
    return { writer: 'desktop', epoch: 0 };
  }
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES)) moved();
  let value: Role;
  try {
    value = JSON.parse(fs.readFileSync(file, 'utf8')) as Role;
  } catch {
    return moved();
  }
  const hash = (text: unknown) => typeof text === 'string' && /^[a-f0-9]{64}$/.test(text);
  if (!value || !Number.isSafeInteger(value.epoch) || value.epoch < 1) moved();
  const keys = Object.keys(value).sort().join();
  if (value.writer === 'desktop' && keys === 'epoch,writer') return value;
  if (value.writer !== 'host' || ![value.owner, value.binding, value.offer, value.token].every(hash)) moved();
  if (value.claimed === false && keys === 'binding,claimed,epoch,offer,owner,token,writer') return value;
  if (value.claimed === true && hash(value.claim) && keys === 'binding,claim,claimed,epoch,offer,owner,token,writer') return value;
  return moved();
}

function pin(directory: string) {
  const identity = () => {
    const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory()) moved();
    return `${stat.dev}:${stat.ino}:${fs.realpathSync.native(directory)}`;
  };
  const original = identity();
  return () => { if (identity() !== original) moved(); };
}

function locked<T>(directory: string, check: () => void, task: () => T) {
  check();
  return withSecurityBoundaryLock(path.join(directory, LOCK), { label: 'setup-writer', waitMs: 0, beforeAttempt: check },
    async lock => {
      if (!lock.held) throw createIpcError('PRECONDITION_FAILED', 'Migration is in progress');
      check();
      return task();
    });
}

function publish(directory: string, check: () => void, value: Role) {
  const file = path.join(directory, FILE);
  const bytes = JSON.stringify(value);
  const temp = stageExclusiveFileSync(file, bytes, 0o600);
  const created = fs.lstatSync(temp, { bigint: true });
  try {
    renameSyncWithRetry(temp, file, true, check);
  } catch (error) {
    const live = fs.lstatSync(temp, { bigint: true, throwIfNoEntry: false });
    if (live?.ino === created.ino && live.dev === created.dev) fs.unlinkSync(temp);
    throw error;
  }
  if (JSON.stringify(readSetupWriter(directory)) !== bytes) moved();
}

export function assertSetupDesktopWriter(root: string) {
  if (readSetupWriter(root).writer !== 'desktop') moved();
}

export function createSetupApplyFence(root: () => string,
  account: () => Pick<SetupWriterBinding, 'owner' | 'profile'> | null = () => null) {
  let sealing = false;
  let inflight = 0;
  const drained = new Set<() => void>();
  const offers = new Map<string, { directory: string; check: () => void; epoch: number }>();
  const pinned = (current: () => void) => {
    current();
    const directory = root();
    const physical = pin(directory);
    return {
      directory, physical,
      check() {
        current();
        if (root() !== directory) moved();
        physical();
      },
    };
  };
  const stranded = (role: Role, owner: string) => role.writer === 'host' && same(role.owner, owner) && !offers.has(role.offer);
  const reclaim = async (binding: Pick<SetupWriterBinding, 'owner' | 'profile'>, current: () => void) => {
    const owner = ownerOf(binding);
    const target = pinned(current);
    await locked(target.directory, target.check, () => {
      const role = readSetupWriter(target.directory);
      if (role.writer === 'desktop') return;
      if (!stranded(role, owner)) moved();
      publish(target.directory, target.check, { writer: 'desktop', epoch: role.epoch + 1 });
    });
  };
  const reclaimStranded = async () => {
    const directory = root();
    if (readSetupWriter(directory).writer === 'desktop') return;
    await reclaim(account() ?? moved(), () => { if (root() !== directory) moved(); });
  };
  return {
    assertWriter: () => assertSetupDesktopWriter(root()),
    reclaimStranded,
    async admit<T>(work: () => Promise<T>): Promise<T> {
      if (sealing) moved();
      if (readSetupWriter(root()).writer !== 'desktop') {
        await reclaimStranded();
        if (sealing) moved();
      }
      assertSetupDesktopWriter(root());
      inflight++;
      try {
        return await work();
      } finally {
        if (--inflight === 0) for (const resolve of [...drained]) resolve();
      }
    },
    async seal(binding: SetupWriterBinding, current: () => void): Promise<SetupWriterHandoff> {
      if (sealing) moved();
      const bound = bindingOf(binding);
      const owner = ownerOf(binding);
      const target = pinned(current);
      sealing = true;
      try {
        while (inflight) {
          await new Promise<void>(resolve => {
            const done = () => { drained.delete(done); resolve(); };
            drained.add(done);
          });
        }
        return await locked(target.directory, target.check, () => {
          const role = readSetupWriter(target.directory);
          if (role.writer !== 'desktop' && !stranded(role, owner)) moved();
          const token = randomBytes(32).toString('base64url');
          const offer = randomBytes(32).toString('hex');
          const epoch = role.epoch + 1;
          publish(target.directory, target.check,
            { writer: 'host', epoch, owner, binding: bound, offer, token: digest(token), claimed: false });
          offers.set(offer, { directory: target.directory, check: target.physical, epoch });
          return { epoch, offer, token };
        });
      } finally {
        sealing = false;
      }
    },
    async withdraw(offer: string, current: () => void) {
      const known = offers.get(offer) ?? moved();
      const check = () => { current(); known.check(); };
      await locked(known.directory, check, () => {
        const role = readSetupWriter(known.directory);
        if (role.writer !== 'host' || role.claimed || role.epoch !== known.epoch || !same(role.offer, offer)) moved();
        publish(known.directory, check, { writer: 'desktop', epoch: role.epoch + 1 });
        offers.delete(offer);
      });
    },
    recover: reclaim,
    settled(offer: string) {
      offers.delete(offer);
    },
  };
}

export async function claimSetupApplyWriter(root: string, binding: SetupWriterBinding, token: string,
  admission: () => void): Promise<SetupWriterLease> {
  const bound = bindingOf(binding);
  if (typeof token !== 'string' || token.length !== 43) moved();
  const physical = pin(root);
  const check = () => { admission(); physical(); };
  const claim = randomBytes(32).toString('hex');
  let before!: ReturnType<typeof readSetupExecutionMark>;
  const epoch = await locked(root, check, () => {
    const role = readSetupWriter(root);
    if (role.writer !== 'host' || role.claimed || !same(role.binding, bound) || !same(role.token, digest(token))) moved();
    before = readSetupExecutionMark(root);
    publish(root, check, { ...role, claimed: true, claim });
    return role.epoch;
  });
  let released = false;
  const assertCurrent = () => {
    if (released) moved();
    check();
    const role = readSetupWriter(root);
    if (role.writer !== 'host' || !role.claimed || role.epoch !== epoch || !same(role.claim, claim) ||
        !same(role.binding, bound)) moved();
  };
  return {
    epoch,
    assertCurrent,
    async release() {
      await locked(root, assertCurrent, () => {
        publish(root, assertCurrent, { writer: 'desktop', epoch: epoch + 1 });
        released = true;
      });
    },
    async retire(input) {
      if (released || input.root !== root || input.account.profile !== root) moved();
      const account = ownerOf(input.account);
      const current = () => { input.admission(); physical(); };
      await locked(root, current, () => {
        const role = readSetupWriter(root);
        if (released || role.writer !== 'host' || !role.claimed || role.epoch !== epoch || !same(role.claim, claim) ||
            !same(role.binding, bound) || !same(role.owner, account)) moved();
        const mark = readSetupExecutionMark(root);
        const reconciled = mark.stamp === before.stamp || (mark.run !== null && mark.run !== before.run &&
          mark.backup === before.backup && (mark.interrupted || mark.cancelled || (mark.settled !== null && input.summary() === mark.settled)));
        if (!reconciled) throw createIpcError('PRECONDITION_FAILED', 'Check the previous migration result before retrying');
        current();
        publish(root, current, { writer: 'desktop', epoch: epoch + 1 });
        released = true;
      });
    },
  };
}

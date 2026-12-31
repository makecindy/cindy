import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { join } from 'node:path';
import { isScopedPeer, PHONE_INBOX_CHANNEL } from '@cindy/device-link';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { writeAtomicJsonFile } from '../remote-agent/host/atomicJsonFile.js';

export const PHONE_INBOX = PHONE_INBOX_CHANNEL;
type Check = () => void;
type State = 'queued' | 'accepted' | 'completed' | 'declined' | 'cancelled' | 'failed';
interface Job {
  id: string;
  sessionId: string;
  deviceId: string;
  clientId: string;
  message: string;
  state: State;
  createdAt: number;
  result?: string;
}

interface Mailbox {
  phones: { deviceId: string; name: string; seenAt: number }[];
  jobs: Job[];
}

const keepMs = 7 * 24 * 60 * 60 * 1000;

async function transact<T>(root: string, check: Check, fn: (store: Mailbox) => T): Promise<T> {
  const file = join(root, 'phone-inbox-v1.json');
  check();
  await mkdir(root, { recursive: true, mode: 0o700 });
  return withCrossProcessLock(file + '.lock', { label: 'phone-inbox', beforeAttempt: check }, async lock => {
    if (!lock.held) throw new Error('INBOX_BUSY');
    check();
    const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    check();
    const store: Mailbox = raw ? JSON.parse(raw) : { phones: [], jobs: [] };
    const cutoff = Date.now() - keepMs;
    store.jobs = store.jobs.filter(job => job.createdAt > cutoff);
    store.phones = store.phones.filter(phone => phone.seenAt > cutoff);
    const result = fn(store);
    const body = JSON.stringify(store);
    if (raw !== body) await writeAtomicJsonFile(file, body, { mode: 0o600, assertWritable: check });
    check();
    return result;
  });
}

export interface PhoneCommand {
  action: 'devices' | 'send' | 'status' | 'cancel';
  deviceId?: string;
  message?: string;
  clientId?: string;
  jobId?: string;
}

export function phoneCommand(root: string, check: Check, sessionId: string, request: PhoneCommand): Promise<Record<string, unknown>> {
  return transact(root, check, store => {
    if (!sessionId) throw new Error('PERMISSION_DENIED');
    if (request.action === 'devices') return { devices: store.phones };
    if (request.action === 'send') {
      const { clientId, deviceId, message } = request;
      if (!clientId || clientId.length > 128 || !message?.trim() || message.length > 8000 || !deviceId)
        throw new Error('INVALID_PARAMS');
      const existing = store.jobs.find(job => job.sessionId === sessionId && job.clientId === clientId);
      if (existing) {
        if (existing.message !== message || existing.deviceId !== deviceId) throw new Error('CONFLICT');
        return { jobId: existing.id, state: existing.state };
      }
      if (!store.phones.some(phone => phone.deviceId === deviceId)) throw new Error('UNKNOWN_DEVICE');
      if (store.jobs.length >= 64) throw new Error('INBOX_FULL');
      const job: Job = { id: randomUUID(), sessionId, deviceId, clientId, message, state: 'queued', createdAt: Date.now() };
      store.jobs.push(job);
      return { jobId: job.id, state: job.state };
    }
    const job = store.jobs.find(job => job.id === request.jobId && job.sessionId === sessionId);
    if (!job) throw new Error('UNKNOWN_JOB');
    if (request.action === 'cancel' && job.state === 'queued') job.state = 'cancelled';
    return { jobId: job.id, state: job.state, result: job.result };
  });
}

interface PhoneCaller {
  controllerDeviceId: string;
  controllerName?: string;
  controllerPlatform?: string;
  channel: string;
  sharedTask?: unknown;
}

export function phoneInbox(root: string, check: Check, caller: PhoneCaller | null, raw: unknown) {
  if (!caller || caller.channel !== PHONE_INBOX || caller.sharedTask || !caller.controllerDeviceId ||
      isScopedPeer(caller.controllerDeviceId) || !isMobilePlatform(caller.controllerPlatform)) throw new Error('PERMISSION_DENIED');
  const deviceId = caller.controllerDeviceId;
  if (!raw || typeof raw !== 'object') throw new Error('INVALID_PARAMS');
  const { op, jobId, result } = raw as Record<string, unknown>;
  return transact(root, check, store => {
    if (op === 'list') {
      const phone = store.phones.find(item => item.deviceId === deviceId);
      if (!phone) {
        if (store.phones.length >= 32) throw new Error('INBOX_FULL');
        store.phones.push({ deviceId, name: caller.controllerName?.slice(0, 96) || deviceId, seenAt: Date.now() });
      } else if (Date.now() - phone.seenAt > 60_000) phone.seenAt = Date.now();
      return { jobs: store.jobs.filter(job => job.deviceId === deviceId && ['queued', 'accepted'].includes(job.state))
        .map(({ id, message, state }) => ({ id, message, state })) };
    }
    const job = store.jobs.find(job => job.id === jobId && job.deviceId === deviceId);
    if (!job) throw new Error('UNKNOWN_JOB');
    if (op === 'accept' && job.state === 'queued') {
      job.state = 'accepted';
      return { state: job.state, granted: true };
    }
    if (op === 'decline' && job.state === 'queued') job.state = 'declined';
    if ((op === 'completed' || op === 'failed') && job.state === 'accepted') {
      if (typeof result !== 'string' || result.length > 16000) throw new Error('INVALID_PARAMS');
      job.state = op;
      job.result = result;
    }
    if (!['accept', 'decline', 'completed', 'failed'].includes(String(op))) throw new Error('INVALID_PARAMS');
    return { state: job.state };
  });
}

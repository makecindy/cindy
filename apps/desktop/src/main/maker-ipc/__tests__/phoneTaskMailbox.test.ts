import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { phoneCommand, phoneInbox, PHONE_INBOX } from '../phoneTaskMailbox.js';

let root: string;
const current = () => {};
const phone = { controllerDeviceId: 'phone', controllerName: 'Sample', channel: PHONE_INBOX, controllerPlatform: 'android' };
const send = { action: 'send', deviceId: 'phone', message: 'Read the time', clientId: 'first' } as const;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'phone-mailbox-')); });
afterEach(async () => { await rm(root, { force: true, recursive: true }); });

describe('same-account phone tasks', () => {
  it('separates delivery, acceptance and result, including retried sends and completion', async () => {
    await phoneInbox(root, current, phone, { op: 'list' });
    const [a, b] = await Promise.all([phoneCommand(root, current, 'origin', send), phoneCommand(root, current, 'origin', send)]);
    expect(a).toEqual(b);
    expect(a.state).toBe('queued');
    const jobId = a.jobId as string;
    expect(await phoneInbox(root, current, phone, { op: 'list' })).toEqual({
      jobs: [{ id: jobId, message: send.message, state: 'queued' }],
    });
    expect(await phoneInbox(root, current, phone, { op: 'completed', jobId, result: 'too early' })).toEqual({ state: 'queued' });
    const claims = await Promise.all([phoneInbox(root, current, phone, { op: 'accept', jobId }),
      phoneInbox(root, current, phone, { op: 'accept', jobId })]);
    expect(claims.filter(value => 'granted' in value && value.granted)).toHaveLength(1);
    expect(await phoneInbox(root, current, phone, { op: 'accept', jobId })).toEqual({ state: 'accepted' });
    expect(await phoneCommand(root, current, 'origin', { action: 'cancel', jobId })).toMatchObject({ state: 'accepted' });
    await phoneInbox(root, current, phone, { op: 'completed', jobId, result: 'original' });
    await phoneInbox(root, current, phone, { op: 'completed', jobId, result: 'duplicate' });
    expect(await phoneCommand(root, current, 'origin', { action: 'status', jobId })).toEqual({
      jobId, state: 'completed', result: 'original',
    });
    expect(await phoneInbox(root, current, phone, { op: 'list' })).toEqual({ jobs: [] });
    await expect(phoneCommand(root, current, 'other', { action: 'status', jobId })).rejects.toThrow('UNKNOWN_JOB');
    await expect(phoneCommand(root, current, 'origin', { ...send, message: 'different' })).rejects.toThrow('CONFLICT');
  });
  it('rejects untrusted peers, stale owners and device substitution', async () => {
    for (const source of [null, { ...phone, sharedTask: {} }, { ...phone, controllerPlatform: 'linux' }, { ...phone, channel: 'other' }]) {
      expect(() => phoneInbox(root, current, source, { op: 'list' })).toThrow('PERMISSION_DENIED');
    }
    await phoneInbox(root, current, phone, { op: 'list' });
    let count = 0;
    await expect(phoneCommand(root, () => { if (++count > 2) throw new Error('owner changed'); }, 'origin', send)).rejects.toThrow('owner changed');
    expect(await phoneInbox(root, current, phone, { op: 'list' })).toEqual({ jobs: [] });
    const { jobId } = await phoneCommand(root, current, 'origin', send);
    const other = { ...phone, controllerDeviceId: 'second' };
    expect(await phoneInbox(root, current, other, { op: 'list', deviceId: 'phone' })).toEqual({ jobs: [] });
    await expect(phoneInbox(root, current, other, { op: 'accept', jobId })).rejects.toThrow('UNKNOWN_JOB');
  });
  it('cannot accept after a withdrawal or refusal', async () => {
    await phoneInbox(root, current, phone, { op: 'list' });
    const first = await phoneCommand(root, current, 'origin', send);
    const second = await phoneCommand(root, current, 'origin', { ...send, clientId: 'second' });
    await phoneCommand(root, current, 'origin', { action: 'cancel', jobId: first.jobId as string });
    await phoneInbox(root, current, phone, { op: 'decline', jobId: second.jobId });
    expect(await phoneInbox(root, current, phone, { op: 'accept', jobId: first.jobId })).toEqual({ state: 'cancelled' });
    expect(await phoneInbox(root, current, phone, { op: 'accept', jobId: second.jobId })).toEqual({ state: 'declined' });
  });
});

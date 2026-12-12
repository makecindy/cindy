import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InvokeResultPayload } from '@cindy/device-link';
import {
  assertRemoteTaskActionReceiptCurrent,
  confirmRemoteTaskActionReceiptAdmission,
  issueRemoteTaskActionReceipt,
  releaseRemoteTaskActionReceipt,
  renewTaskActionLeases,
  setTaskActionLeaseTransport,
  validateRemoteTaskActionReceipt,
} from '../remoteTaskActionReceipt.js';

type LeaseRequest = { action: string; renew: string[]; revoke: string[] };

function target(answer: (request: LeaseRequest) => { settled?: string[]; unknown?: string[] } = () => ({})) {
  const calls: Array<{ deviceId: string; request: LeaseRequest }> = [];
  const transport = vi.fn(async (deviceId: string, request: Record<string, unknown>): Promise<InvokeResultPayload> => {
    calls.push({ deviceId, request: request as LeaseRequest });
    return { ok: true, result: { settled: [], unknown: [], ...answer(request as LeaseRequest) } };
  });
  setTaskActionLeaseTransport(transport);
  return { transport, calls };
}

function issue(deviceId: string, allowed: { current: boolean }) {
  return issueRemoteTaskActionReceipt(
    { deviceId, sessionId: 'remote-task', message: 'hello', senderSessionId: 'local-task' },
    () => { if (!allowed.current) throw new Error('signed out'); },
    { lease: true },
  );
}

const issued: string[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-08T00:00:00Z'));
});

afterEach(() => {
  setTaskActionLeaseTransport(null);
  for (const id of issued.splice(0)) releaseRemoteTaskActionReceipt(id);
  vi.useRealTimers();
});

describe('task action lease on the sending computer', () => {
  it('renews live receipts and revokes one immediately when its task is no longer allowed', async () => {
    const { calls } = target();
    const keep = { current: true };
    const lose = { current: true };
    const kept = issue('lease-revoke-mac', keep);
    const lost = issue('lease-revoke-mac', lose);
    issued.push(kept, lost);
    confirmRemoteTaskActionReceiptAdmission(kept);
    confirmRemoteTaskActionReceiptAdmission(lost);

    await renewTaskActionLeases();
    expect(calls.map(call => call.request)).toEqual([{ action: 'task-action-lease', renew: [kept, lost], revoke: [] }]);

    await renewTaskActionLeases();
    expect(calls).toHaveLength(1);

    lose.current = false;
    await renewTaskActionLeases();
    expect(calls.at(-1)).toEqual({ deviceId: 'lease-revoke-mac', request: { action: 'task-action-lease', renew: [kept], revoke: [lost] } });
    await expect(assertRemoteTaskActionReceiptCurrent(lost)).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(assertRemoteTaskActionReceiptCurrent(kept)).resolves.toBeUndefined();
  });

  it('drops a receipt once the target reports it settled, and keeps one still on its way', async () => {
    let settled: string[] = [];
    const { calls } = target((request) => ({ settled, unknown: request.renew.filter(id => !settled.includes(id)) }));
    const allowed = { current: true };
    const delivered = issue('lease-settle-mac', allowed);
    const onItsWay = issue('lease-settle-mac', allowed);
    issued.push(delivered, onItsWay);
    confirmRemoteTaskActionReceiptAdmission(delivered);

    settled = [delivered];
    await renewTaskActionLeases();
    await expect(assertRemoteTaskActionReceiptCurrent(delivered)).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    await expect(assertRemoteTaskActionReceiptCurrent(onItsWay)).resolves.toBeUndefined();

    confirmRemoteTaskActionReceiptAdmission(onItsWay);
    vi.setSystemTime(Date.now() + 10_000);
    await renewTaskActionLeases();
    expect(calls).toHaveLength(2);
    await expect(assertRemoteTaskActionReceiptCurrent(onItsWay)).rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
  });

  it('keeps receipts when the target cannot be reached and never answers a reverse validation for them', async () => {
    const transport = vi.fn(async (): Promise<InvokeResultPayload> => ({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'offline' } }));
    setTaskActionLeaseTransport(transport);
    const receipt = issue('lease-offline-mac', { current: true });
    issued.push(receipt);
    confirmRemoteTaskActionReceiptAdmission(receipt);
    await renewTaskActionLeases();
    expect(transport).toHaveBeenCalledOnce();
    await expect(assertRemoteTaskActionReceiptCurrent(receipt)).resolves.toBeUndefined();
    expect(await validateRemoteTaskActionReceipt('lease-offline-mac', {
      receiptId: receipt, sessionId: 'local-task', targetSessionId: 'remote-task', message: 'hello',
    })).toBe(false);
  });

  it('ignores an unknown reply to a renewal sent before admission was confirmed', async () => {
    const earlier = Promise.withResolvers<InvokeResultPayload>();
    const transport = vi.fn(async (): Promise<InvokeResultPayload> => earlier.promise);
    const receipt = issue('lease-reordered-mac', { current: true });
    issued.push(receipt);
    setTaskActionLeaseTransport(transport);
    await renewTaskActionLeases();
    expect(transport).toHaveBeenCalledOnce();
    confirmRemoteTaskActionReceiptAdmission(receipt);
    earlier.resolve({ ok: true, result: { unknown: [receipt] } });
    await vi.advanceTimersByTimeAsync(0);
    await expect(assertRemoteTaskActionReceiptCurrent(receipt)).resolves.toBeUndefined();
  });

  it('renews a responsive target and checks revocation while a different target never responds', async () => {
    const slow = Promise.withResolvers<InvokeResultPayload>();
    const transport = vi.fn(async (deviceId: string, request: Record<string, unknown>): Promise<InvokeResultPayload> =>
      deviceId === 'slow' && (request.renew as string[]).length ? slow.promise : { ok: true, result: {} });
    setTaskActionLeaseTransport(transport);
    const allowed = { current: true };
    const slowId = issue('slow', allowed);
    const fastId = issue('fast', { current: true });
    issued.push(slowId, fastId);
    confirmRemoteTaskActionReceiptAdmission(slowId);
    confirmRemoteTaskActionReceiptAdmission(fastId);

    await vi.advanceTimersByTimeAsync(3_000);
    allowed.current = false;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(transport).toHaveBeenCalledWith('slow', { action: 'task-action-lease', renew: [], revoke: [slowId] });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(transport.mock.calls.filter(([deviceId]) => deviceId === 'fast')).toHaveLength(2);
    expect(transport.mock.calls.filter(([deviceId]) => deviceId === 'slow')).toHaveLength(2);
    slow.resolve({ ok: true, result: {} });
    await vi.advanceTimersByTimeAsync(0);
  });
});

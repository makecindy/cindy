import { makeTaskDispatch } from '@cindy/slack-hook-protocol';
import { describe, expect, it, vi } from 'vitest';

import { TaskInboxTransitionError, type InboxIngressRecord, type TaskInboxIngress } from '../../localDb/taskInboxIngress';
import { hookInboxTicket, readHookInput, serializeHookInput } from '../inbox';

function claimedRow(sealed: boolean): { row: InboxIngressRecord; payload: string } {
  const input = JSON.parse(serializeHookInput(makeTaskDispatch({
    requestId: 'unstarted', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'retry me', source: { im: 'telegram' },
  })));
  input.target = { sessionId: 'task', isNew: false, inputClientId: 'input-unstarted' };
  input.reservation = { owner: 'owner-1', token: 'token-1', sealed };
  const payload = JSON.stringify(input);
  return {
    payload,
    row: { source: 'telegram', messageId: 'unstarted', authority: 'authority-1', payload, acceptedAt: 1, phase: 'claimed' },
  };
}

describe('hook inbox ticket', () => {
  it('requeues an unstarted claim without reviving its reservation', async () => {
    const { row, payload } = claimedRow(false);
    const requeueClaim = vi.fn(async (_row: InboxIngressRecord, _payload: string) => true);
    const ticket = hookInboxTicket({ requeueClaim } as unknown as TaskInboxIngress, row, readHookInput(payload), () => {}, 'owner-1');

    await expect(ticket.requeueUnstarted?.()).resolves.toBe(true);

    expect(requeueClaim).toHaveBeenCalledOnce();
    const requeued = JSON.parse(requeueClaim.mock.calls[0]![1] as string);
    expect(requeued).not.toHaveProperty('reservation');
    expect(requeued.target).toEqual({ sessionId: 'task', isNew: false, inputClientId: 'input-unstarted' });
  });

  it('requeues a committed initial claim before surfacing a lost authority', async () => {
    const { row, payload } = claimedRow(false);
    const stored = JSON.parse(payload);
    delete stored.reservation;
    const pendingPayload = JSON.stringify(stored);
    row.payload = pendingPayload;
    row.phase = 'pending';
    const claim = vi.fn().mockRejectedValueOnce(new TaskInboxTransitionError(true, new Error('connection closed')));
    const requeueClaim = vi.fn(async (_row: InboxIngressRecord, _payload: string) => true);
    const ticket = hookInboxTicket(
      { claim, requeueClaim } as unknown as TaskInboxIngress,
      row, readHookInput(pendingPayload), () => {}, 'owner-1',
    );

    await expect(ticket.claim()).rejects.toBeInstanceOf(TaskInboxTransitionError);
    expect(requeueClaim).toHaveBeenCalledOnce();
    const requeued = JSON.parse(requeueClaim.mock.calls[0]![1] as string);
    expect(requeued).not.toHaveProperty('reservation');
    expect(requeued.target).toEqual({ sessionId: 'task', isNew: false, inputClientId: 'input-unstarted' });
  });

  it('retains a freshly bound target when requeueing an unstarted claim', async () => {
    const input = JSON.parse(serializeHookInput(makeTaskDispatch({
      requestId: 'fresh', externalKey: 'telegram:dm:bot:user:g0', workspace: 'chat', prompt: 'retry me', source: { im: 'telegram' },
    })));
    const payload = JSON.stringify(input);
    const row: InboxIngressRecord = { source: 'telegram', messageId: 'fresh', authority: 'authority-1', payload, acceptedAt: 1, phase: 'pending' };
    const updatePayload = vi.fn(async (_row: InboxIngressRecord, _payload: string, _assert: () => void) => true);
    const claim = vi.fn(async (_row: InboxIngressRecord, _assert: () => void, _payload: string, _target?: { sessionId: string; clientId: string }) => true);
    const requeueClaim = vi.fn(async (_row: InboxIngressRecord, _payload: string) => true);
    const ticket = hookInboxTicket(
      { updatePayload, claim, requeueClaim } as unknown as TaskInboxIngress,
      row, readHookInput(payload), () => {}, 'owner-1',
    );

    await expect(ticket.bindTarget('task-fresh', false)).resolves.toBe(true);
    await expect(ticket.claim()).resolves.toBe(true);
    await expect(ticket.requeueUnstarted?.()).resolves.toBe(true);

    const requeued = JSON.parse(requeueClaim.mock.calls[0]![1] as string);
    expect(requeued.target).toMatchObject({ sessionId: 'task-fresh', isNew: false });
    expect(requeued.target.inputClientId).toEqual(expect.any(String));
    expect(requeued).not.toHaveProperty('reservation');
  });

  it('requeues a committed seal before surfacing a lost authority', async () => {
    const { row, payload } = claimedRow(false);
    const updateClaim = vi.fn()
      .mockRejectedValueOnce(new TaskInboxTransitionError(true, new Error('connection closed')))
      .mockResolvedValueOnce(false);
    const requeueClaim = vi.fn(async (_row: InboxIngressRecord, _payload: string) => true);
    const ticket = hookInboxTicket(
      { updateClaim, requeueClaim } as unknown as TaskInboxIngress,
      row, readHookInput(payload), () => {}, 'owner-1',
    );

    await expect(ticket.sealClaim?.()).rejects.toBeInstanceOf(TaskInboxTransitionError);
    expect(ticket.needsSeal).toBe(true);
    expect(requeueClaim).toHaveBeenCalledOnce();
    const requeued = JSON.parse(requeueClaim.mock.calls[0]![1] as string);
    expect(requeued).not.toHaveProperty('reservation');
    expect(requeued.target).toEqual({ sessionId: 'task', isNew: false, inputClientId: 'input-unstarted' });
    await expect(ticket.sealClaim?.()).resolves.toBe(false);
  });

  it('keeps a sealed reservation out of unstarted recovery', async () => {
    const { row, payload } = claimedRow(true);
    const requeueClaim = vi.fn(async (_row: InboxIngressRecord, _payload: string) => true);
    const ticket = hookInboxTicket({ requeueClaim } as unknown as TaskInboxIngress, row, readHookInput(payload), () => {}, 'owner-1');

    await expect(ticket.requeueUnstarted?.()).resolves.toBe(false);
    expect(requeueClaim).not.toHaveBeenCalled();
  });
});

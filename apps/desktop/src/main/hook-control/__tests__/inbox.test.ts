import { makeTaskDispatch } from '@cindy/slack-hook-protocol';
import { describe, expect, it, vi } from 'vitest';

import type { InboxIngressRecord, TaskInboxIngress } from '../../localDb/taskInboxIngress';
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

  it('keeps a sealed reservation out of unstarted recovery', async () => {
    const { row, payload } = claimedRow(true);
    const requeueClaim = vi.fn(async (_row: InboxIngressRecord, _payload: string) => true);
    const ticket = hookInboxTicket({ requeueClaim } as unknown as TaskInboxIngress, row, readHookInput(payload), () => {}, 'owner-1');

    await expect(ticket.requeueUnstarted?.()).resolves.toBe(false);
    expect(requeueClaim).not.toHaveBeenCalled();
  });
});

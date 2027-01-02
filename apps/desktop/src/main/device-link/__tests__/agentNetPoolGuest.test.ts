import { afterEach, expect, it, vi } from 'vitest';
import { providerShareGuestPeer } from '@cindy/device-link';
import type { Delegation, DelegationRequest } from '@cindy/agent-net-protocol';
import {
  agentNetPoolGuest, authorizeAgentNetPoolGuest, beginPoolTurn, configureAgentNetPoolGuests,
  poolModelAllowed, revokeAgentNetPoolGuests, setAgentNetPoolGuests, type PoolGuest,
} from '../agentNetPoolGuest.js';

afterEach(() => {
  configureAgentNetPoolGuests(null);
  vi.useRealTimers();
});

function setup() {
  vi.useFakeTimers();
  const row: PoolGuest = { resourceId: 'pool-resource', memberId: 'C', sourceMemberId: 'A', sourceDeviceId: 'A1',
    memberVersion: 3, guestSubject: 'user-c', generation: 'decision-22', key: 'approved', limit: 1, models: ['offered'] };
  const approval = { id: 'decision', decidedAt: 22, shareId: 'B', deviceId: 'A1', memberId: 'A', key: row.key, state: 'approved' };
  const controller = providerShareGuestPeer(row.resourceId, row.memberId, 'C1');
  const upstream = providerShareGuestPeer('B', row.sourceMemberId, row.sourceDeviceId);
  const request: DelegationRequest = {
    id: 'request', kind: 'provider-share', networkId: 'native', hostDeviceId: 'B1', resourceId: row.resourceId,
    guestDeviceId: 'C1', guestSigningKey: 'signing', guestTransportKey: 'transport', requestedAt: Date.now(),
    scope: { memberId: row.memberId, memberVersion: row.memberVersion, guestSubject: row.guestSubject },
    expiresAt: Date.now() + 60_000,
  };
  const state = { owner: 'B', proof: { ...request } as unknown as Delegation | null, active: true };
  const revoke = vi.fn<(matches: (controller: string) => boolean) => void>();
  configureAgentNetPoolGuests({
    owner: () => state.owner, host: () => 'B1', network: () => 'native', proof: () => state.proof,
    source: peer => state.active && peer === upstream ? { providerId: 'local', shareId: 'B', memberId: 'A' } : null,
    approvals: () => [approval], revoke,
  });
  setAgentNetPoolGuests('B', [row]);
  return { state, request, row, approval, controller, upstream, revoke };
}

it('binds native admission to the approved source and exact C scope and device proof', () => {
  const { request, state, controller, upstream, row } = setup();
  expect(authorizeAgentNetPoolGuest(request)).toBe(true);
  for (const change of [{ networkId: 'elsewhere' }, { hostDeviceId: 'other' }, { kind: 'shared-task' as const },
    { scope: { ...request.scope, memberId: 'another' } }, { scope: { ...request.scope, memberVersion: 1 } },
    { scope: { ...request.scope, guestSubject: 'forged' } }]) {
    expect(authorizeAgentNetPoolGuest({ ...request, ...change })).toBe(false);
  }
  expect(agentNetPoolGuest(controller)?.access).toEqual({ providerId: 'local', shareId: 'B', memberId: 'A' });
  expect(agentNetPoolGuest(upstream)).toBeNull();
  expect(agentNetPoolGuest(providerShareGuestPeer(row.resourceId, row.memberId, 'C2'))).toBeNull();
  state.proof = null;
  expect(agentNetPoolGuest(controller)).toBeNull();
  state.active = false;
  expect(authorizeAgentNetPoolGuest(request)).toBe(false);
});

it('checks model policy and turn capacity, releasing a finished turn only once', async () => {
  const { controller } = setup();
  expect(poolModelAllowed(controller, 'offered')).toBe(true);
  expect(poolModelAllowed(controller, 'other')).toBe(false);
  const releases: Array<() => Promise<void>> = [];
  const send = () => beginPoolTurn(controller, finish => releases.push(finish));
  send();
  expect(send).toThrow('REMOTE_AGENT_BUSY');
  await releases[0]!();
  send();
  await releases[0]!();
  expect(send).toThrow('REMOTE_AGENT_BUSY');
  await releases[1]!();
});

it('withdraws the exact downstream route on rejection and requires a fresh approval after reapproval', () => {
  const { request, controller, approval, upstream, revoke } = setup();
  approval.state = 'rejected';
  expect(agentNetPoolGuest(controller)).toBeNull();
  approval.state = 'approved';
  approval.decidedAt++;
  expect(authorizeAgentNetPoolGuest(request)).toBe(false);
  revokeAgentNetPoolGuests(peer => peer === upstream, 'different');
  expect(revoke).not.toHaveBeenCalled();
  revokeAgentNetPoolGuests(peer => peer === upstream, approval.key);
  const match = revoke.mock.calls[0]![0];
  expect(match(controller)).toBe(true);
  expect(match(upstream)).toBe(false);
});

it('expires stale snapshots and rejects stale owner scopes even if the guest proof remains valid', () => {
  const { state, controller, revoke } = setup();
  state.owner = 'another';
  expect(agentNetPoolGuest(controller)).toBeNull();
  state.owner = 'B';
  vi.advanceTimersByTime(40_001);
  expect(revoke).toHaveBeenCalledOnce();
  expect(agentNetPoolGuest(controller)).toBeNull();
});

/** Unit: production query gate and host recheck scheduler, fake time and HTTP boundary.
 * Regression: initial grants and periodic peers could burst into one account's write bucket.
 * Existing delegated-access tests cover permissions, not query counts/cooldown/scope scheduling.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { createProviderShareDelegationChecks, startProviderShareDelegationRechecks,
  wakeProviderShareDelegationRechecks, type DelegationCheckResult } from '../providerShareDelegationChecks';
import { checkProviderShareDelegation, clearProviderShareDelegationChecks,
  grantProviderShareDelegation, revokeProviderShareDelegation } from '../providerShareApi';

const api = vi.hoisted(() => ({
  scope: 'account-a',
  endpoint: 'https://api.example.invalid',
  selection: 'relay-a',
  fetch: vi.fn(),
  linkedGrant: vi.fn(),
  warn: vi.fn(),
  executorProof: vi.fn<() => unknown>(() => null),
  waitExecutorProof: vi.fn<() => unknown>(() => null),
  checkAgentNet: vi.fn<() => Promise<unknown>>(async () => null),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info() {}, warn: api.warn, debug() {}, error() {} }) }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => api.scope,
  isAppSessionBoundaryPending: () => false, getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: api.scope }) }));
vi.mock('../../authManager.js', () => ({ getAuthState: () => ({ isAuthenticated: true }) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => api.endpoint }));
vi.mock('../agentNetRuntime.js', async importOriginal => ({
  ...await importOriginal<typeof import('../agentNetRuntime.js')>(),
  agentNetSelectionKey: () => api.selection,
}));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: api.fetch }));
vi.mock('../../utils/ipcValidate.js', () => ({ throwIpcError: (code: string) => { throw new Error(code); } }));
vi.mock('../agentNetSharing.js', () => ({
  agentNetProviderExecutorProof: (...args: unknown[]) => api.executorProof(...(args as [])),
  waitAgentNetProviderExecutorProof: (...args: unknown[]) => api.waitExecutorProof(...(args as [])),
  checkAgentNetProviderExecutor: (...args: unknown[]) => api.checkAgentNet(...(args as [])),
  grantAgentNetProviderExecutor: async () => null,
  revokeAgentNetProviderExecutor: async () => false,
}));
vi.mock('../agentNetLinkedShares.js', () => ({ grantLinkedProviderShareExecutor: api.linkedGrant,
  linkedProviderShareExecutorProof: () => null, revokeLinkedProviderShareExecutor: async () => false,
  waitLinkedProviderShareExecutorProof: async () => null }));

const input = { shareId: 'share', memberId: 'member', guestDeviceId: 'guest', executorDeviceId: 'executor' };
const approved = { active: true, ownerDeviceId: 'owner', generation: 'generation-1', expiresAt: 1_800_000 };
function deferred() {
  let resolve!: (value: DelegationCheckResult) => void;
  const promise = new Promise<DelegationCheckResult>(yes => { resolve = yes; });
  return { promise, resolve };
}
function harness() {
  let scope = 'account-a:cn';
  const request = vi.fn<Parameters<typeof createProviderShareDelegationChecks>[0]['request']>(async () => approved);
  const checks = createProviderShareDelegationChecks({
    captureScope: () => { const key = scope; return { key, isCurrent: () => key === scope }; },
    scopeChanged: () => new Error('scope changed'), request, random: () => 0,
  });
  return { request, checks, setScope: (value: string) => { scope = value; } };
}

let apiTestEpoch = 0;
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(0);
  api.scope = 'account-' + ++apiTestEpoch; api.endpoint = 'https://api.example.invalid';
  api.selection = 'relay-a';
  api.fetch.mockReset(); api.linkedGrant.mockReset(); api.linkedGrant.mockResolvedValue(null);
  api.executorProof.mockReset().mockReturnValue(null);
  api.waitExecutorProof.mockReset().mockReturnValue(null);
  api.checkAgentNet.mockReset().mockResolvedValue(null);
});
afterEach(() => { clearProviderShareDelegationChecks(); vi.clearAllTimers(); vi.useRealTimers(); });

describe('authenticated delegation API', () => {
  it('stops a mixed multi-executor batch after one 429 instead of amplifying rollback writes', async () => {
    api.fetch.mockRejectedValue(Object.assign(Error('limited'), { statusCode: 429, retryAt: 120_000 }));
    const work = Promise.allSettled(Array.from({ length: 32 }, (_, i) => {
      const target = { ...input, executorDeviceId: `executor-${i}` };
      return i % 3 === 0 ? grantProviderShareDelegation(target, { background: true })
        : i % 3 === 1 ? revokeProviderShareDelegation({ ...target, generation: 'old-generation' }, { background: true })
          : checkProviderShareDelegation(target);
    }));
    await vi.advanceTimersByTimeAsync(0);
    expect((await work).every(outcome => outcome.status === 'rejected')).toBe(true);
    for (let i = 0; i < 10; i++) {
      await expect(grantProviderShareDelegation(input)).rejects.toHaveProperty('retryAt', 120_000);
    }
    expect(api.fetch).toHaveBeenCalledTimes(1);
  });
  // Unit / real API entry, synthetic HTTP. Previously checks alone used the gate:
  // two identical grants and generation-specific rollbacks could flood the endpoint.
  it('joins identical writes while keeping distinct revoke generations separate', async () => {
    const generation = '11111111-1111-4111-8111-111111111111';
    api.fetch.mockResolvedValue({ expiresAt: 1_800_000, generation });
    const grants = Promise.all([grantProviderShareDelegation(input), grantProviderShareDelegation(input)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await grants).toEqual([{ expiresAt: 1_800_000, generation }, { expiresAt: 1_800_000, generation }]);
    expect(api.fetch).toHaveBeenCalledTimes(1);
    const revokes = Promise.all([
      revokeProviderShareDelegation({ ...input, generation }),
      revokeProviderShareDelegation({ ...input, generation }),
      revokeProviderShareDelegation({ ...input, generation: '22222222-2222-4222-8222-222222222222' }),
    ]);
    await vi.advanceTimersByTimeAsync(2_500); await revokes;
    expect(api.fetch.mock.calls.map(call => call[1].body.generation)).toEqual([
      undefined, generation, '22222222-2222-4222-8222-222222222222',
    ]);
  });

  it('shares Retry-After across grant, revoke and check and resumes after host rebuild', async () => {
    api.fetch.mockRejectedValueOnce(Object.assign(new Error('limited'), { statusCode: 429, retryAt: 90_000 }));
    const failed = expect(grantProviderShareDelegation(input)).rejects.toThrow('limited');
    await vi.advanceTimersByTimeAsync(0); await failed;
    clearProviderShareDelegationChecks();
    await expect(revokeProviderShareDelegation({ ...input, generation: 'old' })).rejects.toMatchObject({ retryAt: 90_000 });
    await expect(checkProviderShareDelegation(input)).rejects.toMatchObject({ retryAt: 90_000 });
    await expect(grantProviderShareDelegation({ ...input, executorDeviceId: 'another' })).rejects.toMatchObject({ retryAt: 90_000 });
    expect(api.fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(90_000);
    api.fetch.mockResolvedValue({ expiresAt: 1_800_000, generation: '11111111-1111-4111-8111-111111111111' });
    const recovered = grantProviderShareDelegation(input);
    await vi.advanceTimersByTimeAsync(0);
    await expect(recovered).resolves.toHaveProperty('expiresAt', 1_800_000);
    expect(api.fetch).toHaveBeenCalledTimes(2);
  });
  it('coalesces actual grant/recheck HTTP calls and keeps local generation out of the wire body', async () => {
    const value = { ...approved, generation: '11111111-1111-4111-8111-111111111111' };
    api.fetch.mockResolvedValue(value);
    const first = checkProviderShareDelegation(input, value.generation);
    const joined = checkProviderShareDelegation(input, value.generation);
    await vi.advanceTimersByTimeAsync(0);
    await expect(first).resolves.toEqual(value);
    await expect(joined).resolves.toEqual(value);
    expect(api.fetch).toHaveBeenCalledTimes(1);
    expect(api.fetch).toHaveBeenCalledWith('/api/device-link/provider-shares/delegations/check',
      expect.objectContaining({ method: 'POST', body: input, cache: 'no-store' }));
  });

  it('stops actual HTTP calls for other peers after a legacy 429', async () => {
    api.fetch.mockRejectedValue(Object.assign(new Error('rate limited'), { statusCode: 429 }));
    const first = expect(checkProviderShareDelegation(input)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    await first;
    await expect(checkProviderShareDelegation({ ...input, guestDeviceId: 'other' })).rejects.toThrow();
    expect(api.fetch).toHaveBeenCalledTimes(1);
  });

  // Production 2026-11-30 (`cooker02` -> `profiling`), unit: AgentNetSharingError uses
  // `status` rather than `statusCode`, and LAN `delegate: grant` can outrun the cloud
  // relay directory push. Previous tests only covered `statusCode: 429` and instant proofs.
  it('applies shared cooldown when Agent-Net delegation check returns status=429', async () => {
    api.checkAgentNet.mockRejectedValue(Object.assign(new Error('rate limited'), { status: 429, retryAt: 90_000 }));
    const first = expect(checkProviderShareDelegation(input)).rejects.toThrow('rate limited');
    await vi.advanceTimersByTimeAsync(0);
    await first;
    await expect(checkProviderShareDelegation({ ...input, guestDeviceId: 'other' }))
      .rejects.toMatchObject({ retryAt: 90_000 });
    expect(api.checkAgentNet).toHaveBeenCalledTimes(1);
    expect(api.fetch).not.toHaveBeenCalled();
  });

  it('waits for native Agent-Net relay proof on foreground check before falling back to HTTP', async () => {
    const generation = '22222222-2222-4222-8222-222222222222';
    api.waitExecutorProof.mockImplementationOnce(() => new Promise((resolve) => {
      setTimeout(() => resolve({
        active: true,
        ownerDeviceId: 'owner',
        generation,
        expiresAt: 1_800_000,
        delegation: { id: 'proof-delayed' },
      }), 50);
    }));
    const pending = checkProviderShareDelegation(input, generation);
    await vi.advanceTimersByTimeAsync(50);
    await expect(pending).resolves.toEqual({
      active: true,
      ownerDeviceId: 'owner',
      generation,
      expiresAt: 1_800_000,
      proofId: 'proof-delayed',
    });
    expect(api.checkAgentNet).not.toHaveBeenCalled();
    expect(api.fetch).not.toHaveBeenCalled();
  });

  it('recovers from a transient HTTP check error if the relay proof arrives before rejection', async () => {
    const generation = '33333333-3333-4333-8333-333333333333';
    api.fetch.mockImplementationOnce(async () => {
      api.executorProof.mockReturnValue({
        active: true,
        ownerDeviceId: 'owner',
        generation,
        expiresAt: 1_800_000,
        delegation: { id: 'proof-late' },
      });
      throw Object.assign(new Error('HTTP 503'), { statusCode: 503 });
    });
    const pending = checkProviderShareDelegation(input, generation);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toEqual({
      active: true,
      ownerDeviceId: 'owner',
      generation,
      expiresAt: 1_800_000,
      proofId: 'proof-late',
    });
  });

  // Unit / real API: an authoritative private or legacy refusal must outrank
  // a stale directory proof arriving in the error microtask. Old coverage only
  // supplied transport failures, so both denial paths could become active:true.
  it.each((['private', 'legacy'] as const).flatMap(source => [
    { source, label: '401', metadata: { statusCode: 401 } },
    { source, label: '403', metadata: { status: 403 } },
    { source, label: '404', metadata: { statusCode: 404 } },
    { source, label: 'denied despite 503', metadata: { code: 'PERMISSION_DENIED', statusCode: 503 } },
    { source, label: 'serialized denial', metadata: { code: 'IPC_ERROR' } },
    { source, label: 'unknown local error', metadata: {} },
  ]))('keeps $source $label terminal when a late proof appears', async ({ source, label, metadata }) => {
    const error = Object.assign(new Error(label === 'serialized denial'
      ? '[PERMISSION_DENIED] private owner details' : 'private owner details'), metadata);
    const reject = async () => {
      api.executorProof.mockReturnValue({ ...approved, delegation: { id: 'stale-proof' } });
      throw error;
    };
    if (source === 'private') api.checkAgentNet.mockImplementationOnce(reject);
    else api.fetch.mockImplementationOnce(reject);
    const pending = Promise.allSettled([checkProviderShareDelegation(input)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toEqual([{ status: 'rejected', reason: error }]);
    expect(api.executorProof).toHaveBeenCalledTimes(1);
    expect(api.fetch).toHaveBeenCalledTimes(source === 'private' ? 0 : 1);
  });

  it.each([
    { source: 'private', metadata: { status: 503 } },
    { source: 'legacy', metadata: { statusCode: 0, code: 'NETWORK_ERROR' } },
  ])('still recovers an explicit transient $source check from a late proof', async ({ source, metadata }) => {
    const reject = async () => {
      api.executorProof.mockReturnValue({ ...approved, delegation: { id: 'late-transient' } });
      throw Object.assign(new Error('transport unavailable'), metadata);
    };
    if (source === 'private') api.checkAgentNet.mockImplementationOnce(reject);
    else api.fetch.mockImplementationOnce(reject);
    const pending = checkProviderShareDelegation(input);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toMatchObject({ active: true, proofId: 'late-transient' });
  });

  // Unit / real API entry. #14319 review: the old pre-gate wait captured the
  // *new* owner's HTTP scope after an entire switch between ticks. Existing
  // tests only switched during an HTTP call, not during proof preparation.
  it.each(['account', 'endpoint', 'selection'] as const)(
    'rejects the original proof wait after an %s switch without sending fallback', async change => {
      let finish!: (proof: null) => void;
      api.fetch.mockResolvedValue({ active: false });
      api.waitExecutorProof.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      const pending = Promise.allSettled([checkProviderShareDelegation(input, 'rotation')]);
      await vi.advanceTimersByTimeAsync(0);
      const proofReads = api.executorProof.mock.calls.length;
      if (change === 'account') api.scope = 'account-b';
      else if (change === 'endpoint') api.endpoint = 'https://other.example.invalid';
      else api.selection = 'relay-b';
      finish(null);
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toEqual([{ status: 'rejected', reason: expect.any(ProviderShareScopeChangedError) }]);
      expect(api.executorProof).toHaveBeenCalledTimes(proofReads);
      expect(api.checkAgentNet).not.toHaveBeenCalled();
      expect(api.fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['proof', 'error'] as const)('discards a late %s from the outgoing proof wait', async outcome => {
    let finish!: (proof: unknown) => void, fail!: (error: Error) => void;
    api.waitExecutorProof.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const pending = Promise.allSettled([checkProviderShareDelegation(input, approved.generation)]);
    await vi.advanceTimersByTimeAsync(0);
    api.scope = 'replacement-owner';
    if (outcome === 'proof') finish({ ...approved, delegation: { id: 'outgoing-proof' } });
    else fail(new Error('old relay closed'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toEqual([{ status: 'rejected', reason: expect.any(ProviderShareScopeChangedError) }]);
    expect(api.checkAgentNet).not.toHaveBeenCalled();
    expect(api.fetch).not.toHaveBeenCalled();
  });

  it('keeps a late HTTP 429 on the outgoing account after the proof wait', async () => {
    const original = api.scope;
    api.fetch.mockImplementationOnce(async () => {
      api.scope = 'replacement-owner';
      throw Object.assign(new Error('late limited'), { statusCode: 429, retryAt: 90_000 });
    });
    const pending = Promise.allSettled([checkProviderShareDelegation(input)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toEqual([{ status: 'rejected', reason: expect.any(ProviderShareScopeChangedError) }]);
    api.scope = original;
    await expect(checkProviderShareDelegation({ ...input, guestDeviceId: 'another' }))
      .rejects.toMatchObject({ retryAt: 90_000 });
    expect(api.fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps 429 terminal and retains cooldown when a late local proof appears', async () => {
    api.fetch.mockImplementationOnce(async () => {
      api.executorProof.mockReturnValue({ ...approved, delegation: { id: 'late-proof' } });
      throw Object.assign(new Error('limited'), { statusCode: 429, retryAt: 90_000 });
    });
    const pending = Promise.allSettled([checkProviderShareDelegation(input)]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toMatchObject([{ status: 'rejected', reason: { statusCode: 429, retryAt: 90_000 } }]);
    api.executorProof.mockReturnValue(null);
    await expect(checkProviderShareDelegation({ ...input, guestDeviceId: 'another' }))
      .rejects.toMatchObject({ retryAt: 90_000 });
    expect(api.fetch).toHaveBeenCalledTimes(1);
  });

  // Unit / real API entry, fake time. Minimal burst of identical foreground
  // checks must share proof preparation as well as HTTP; one cancel detaches.
  it('joins proof waits and preserves the remaining callers when one cancels', async () => {
    let finish!: (proof: unknown) => void;
    const proof = { ...approved, delegation: { id: 'shared-proof' } };
    api.waitExecutorProof.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const first = new AbortController();
    const work = Promise.allSettled(Array.from({ length: 32 }, (_, i) =>
      checkProviderShareDelegation(input, approved.generation, i === 0 ? { signal: first.signal } : {})));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.waitExecutorProof).toHaveBeenCalledTimes(1);
    first.abort(new Error('caller left'));
    finish(proof);
    await vi.advanceTimersByTimeAsync(0);
    const outcomes = await work;
    expect(outcomes[0]).toMatchObject({ status: 'rejected', reason: { message: 'caller left' } });
    expect(outcomes.slice(1).every(result => result.status === 'fulfilled'
      && result.value.proofId === 'shared-proof')).toBe(true);
    expect(api.fetch).not.toHaveBeenCalled();
  });

  // The existing 128-job gate must also cap work *before* HTTP: with 130
  // distinct peers, at most one proof poller runs and overflow is deferred.
  it('bounds distinct proof waits with the existing request gate', async () => {
    api.waitExecutorProof.mockImplementation((...args: unknown[]) => {
      const signal = args[2] as AbortSignal;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const controller = new AbortController();
    const work = Promise.allSettled(Array.from({ length: 130 }, (_, i) =>
      checkProviderShareDelegation({ ...input, guestDeviceId: 'guest-' + i }, 'rotation', { signal: controller.signal })));
    await vi.advanceTimersByTimeAsync(0);
    const polls = api.waitExecutorProof.mock.calls.length;
    controller.abort(new Error('batch left'));
    await vi.advanceTimersByTimeAsync(0);
    const outcomes = await work;
    expect(polls).toBe(1);
    expect(outcomes.slice(128)).toEqual([
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ statusCode: 429 }) }),
      expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ statusCode: 429 }) }),
    ]);
    expect(api.checkAgentNet).not.toHaveBeenCalled();
    expect(api.fetch).not.toHaveBeenCalled();
  });

  // Unit / real grantProviderShareDelegation entry, synthetic Agent-Net & V1 HTTP.
  // Basis: docs/dev-rules/protocol-compatibility/agent-net-linked-provider-shares.md (mixed-mode fallback).
  // Gap: transient /grants failure previously aborted allocation/renewal or swallowed failures silently without reason classification.
  it.each([
    { label: 'timeout', error: new Error('AGENT_NET_GRANTS_TIMEOUT'), expectedReason: 'reason=timeout' },
    { label: 'exhausted CAS', error: Object.assign(new Error('changed'), { code: 'GRANT_CHANGED', status: 409 }), expectedReason: 'reason=grant_changed_exhausted' },
    { label: 'relay 503', error: Object.assign(new Error('secret-token-xyz'), { code: 'RELAY_BUSY', status: 503 }), expectedReason: 'reason=relay_error' },
  ])('falls back to V1 delegation on transient linked executor failure ($label) with a redacted warning', async ({ error, expectedReason }) => {
    api.warn.mockClear();
    const generation = '11111111-1111-4111-8111-111111111111';
    api.linkedGrant.mockRejectedValueOnce(error);
    api.fetch.mockResolvedValueOnce({ expiresAt: 1_800_000, generation });
    const fallback = grantProviderShareDelegation(input, { linkedShareExecutor: true });
    await vi.advanceTimersByTimeAsync(0);
    await expect(fallback).resolves.toEqual({ expiresAt: 1_800_000, generation });
    expect(api.fetch).toHaveBeenCalledTimes(1);
    expect(api.warn).toHaveBeenCalledTimes(1);
    const logged = String(api.warn.mock.calls[0][0]);
    expect(logged).toContain(expectedReason);
    expect(logged).not.toContain('secret-token-xyz');
  });

  it.each([
    ['cancel', 'error'], ['cancel', 'unavailable'],
    ['account', 'error'], ['account', 'unavailable'],
    ['region', 'error'], ['region', 'unavailable'],
  ] as const)('does not issue a V1 delegation after %s during an upgrade returning %s', async (change, outcome) => {
    const controller = new AbortController();
    api.linkedGrant.mockImplementationOnce(async () => {
      if (change === 'cancel') controller.abort(new Error('cancelled'));
      else if (change === 'account') api.scope = 'account-switched';
      else api.endpoint = 'https://other-region.example.invalid';
      if (outcome === 'error') throw new Error('network');
      return null;
    });
    await expect(grantProviderShareDelegation(input, { linkedShareExecutor: true, signal: controller.signal }))
      .rejects.toThrow(change === 'cancel' ? 'cancelled' : ProviderShareScopeChangedError);
    expect(api.fetch).not.toHaveBeenCalled();
  });

  // Unit: verified idempotent delegation endpoints (grant, revoke, check) must opt into
  // bounded transient 502/503/504 retry so single gateway blips do not abort allocation.
  it('opts grant, revoke, and check into single transient gateway retry', async () => {
    const generation = '11111111-1111-4111-8111-111111111111';
    api.fetch.mockImplementation(async (path: string) => {
      if (path.endsWith('/delegations/check')) return { active: true, ownerDeviceId: 'owner', expiresAt: 1_800_000, generation };
      if (path.endsWith('/delegations/revoke')) return { ok: true };
      return { expiresAt: 1_800_000, generation };
    });
    const all = Promise.all([
      grantProviderShareDelegation(input),
      revokeProviderShareDelegation({ ...input, generation }),
      checkProviderShareDelegation(input, generation),
    ]);
    await vi.advanceTimersByTimeAsync(5_000);
    await all;
    expect(api.fetch).toHaveBeenCalledTimes(3);
    expect(api.fetch.mock.calls.map(([path]) => path).sort()).toEqual([
      '/api/device-link/provider-shares/delegations',
      '/api/device-link/provider-shares/delegations/check',
      '/api/device-link/provider-shares/delegations/revoke',
    ]);
    for (const [, opts] of api.fetch.mock.calls) {
      expect(opts).toMatchObject({ transientGatewayRetries: 1 });
    }
  });

  // Production 2026-12-03, unit: a linkedShareAgentNet foreground check on an executor
  // whose Agent-Net relay is offline must reject as AGENT_NET_EXECUTOR_OFFLINE (transient
  // unavailable so O fails over) instead of returning { active: false } -> REMOTE_AGENT_INVALID.
  it('rejects foreground linkedShareAgentNet checks as AGENT_NET_EXECUTOR_OFFLINE when Agent-Net is disconnected', async () => {
    await expect(checkProviderShareDelegation(input, '11111111-1111-4111-8111-111111111111', {
      linkedShareAgentNet: true,
    })).rejects.toThrow('AGENT_NET_EXECUTOR_OFFLINE');
    expect(api.fetch).not.toHaveBeenCalled();
  });
});

describe('provider-share delegation checks', () => {
  it('gives foreground the first turn and alternates with queued repairs', async () => {
    const h = harness();
    const order: string[] = [];
    const submit = (key: string, background: boolean) => h.checks.run(key, async () => { order.push(key); }, { background });
    const work = Promise.all([submit('repair-a', true), submit('repair-b', true), submit('task-a', false), submit('task-b', false)]);
    await vi.advanceTimersByTimeAsync(3_000); await work;
    expect(order).toEqual(['task-a', 'repair-a', 'task-b', 'repair-b']);
    h.checks.clear();
  });

  it('admits a normal task even when queued background work fills the pending budget', async () => {
    const h = harness(), request = vi.fn(async () => approved);
    const repairs = Promise.allSettled(Array.from({ length: 128 }, (_, i) =>
      h.checks.run(`repair-${i}`, request, { background: true })));
    const foreground = h.checks.run('normal-task', request);
    await vi.advanceTimersByTimeAsync(0);
    await expect(foreground).resolves.toEqual(approved);
    h.checks.clear();
    const results = await repairs;
    expect(results.every(result => result.status === 'rejected')).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('cancels unsent writes but keeps a shared write needed by another caller', async () => {
    const h = harness(), first = new AbortController(), second = new AbortController();
    const request = vi.fn(async () => approved);
    const canceled = expect(h.checks.run('canceled', request, { signal: first.signal })).rejects.toThrow('stop');
    first.abort(Error('stop'));
    const detached = expect(h.checks.run('shared', request, { signal: second.signal })).rejects.toThrow('stop');
    const kept = h.checks.run('shared', request);
    second.abort(Error('stop'));
    await vi.advanceTimersByTimeAsync(0); await canceled; await detached;
    await expect(kept).resolves.toEqual(approved);
    expect(request).toHaveBeenCalledTimes(1);
    h.checks.clear();
  });

  it('does not reset an account cooldown by switching away and back', async () => {
    const h = harness();
    h.request.mockRejectedValueOnce(Object.assign(Error('limited'), { statusCode: 429, retryAt: 90_000 }));
    const failed = expect(h.checks.check(input)).rejects.toThrow('limited');
    await vi.advanceTimersByTimeAsync(0); await failed;
    h.setScope('account-b:cn');
    const other = h.checks.check(input);
    await vi.advanceTimersByTimeAsync(0); await expect(other).resolves.toEqual(approved);
    h.setScope('account-a:cn');
    await expect(h.checks.check(input)).rejects.toMatchObject({ retryAt: 90_000 });
    expect(h.request).toHaveBeenCalledTimes(2);
    h.checks.clear();
  });

  it('retains a late old-account 429 without cooling or authorizing the replacement account', async () => {
    const h = harness();
    let reject!: (error: unknown) => void;
    h.request.mockImplementationOnce(() => new Promise((_resolve, no) => { reject = no; }));
    const old = expect(h.checks.check(input)).rejects.toThrow('scope changed');
    await vi.advanceTimersByTimeAsync(0);
    h.setScope('account-b:cn');
    const replacement = h.checks.check(input);
    await vi.advanceTimersByTimeAsync(0); await old;
    await expect(replacement).resolves.toEqual(approved);
    reject(Object.assign(Error('limited'), { statusCode: 429, retryAt: 90_000 }));
    await vi.advanceTimersByTimeAsync(0);
    h.setScope('account-a:cn');
    await expect(h.checks.check(input)).rejects.toMatchObject({ retryAt: 90_000 });
    expect(h.request).toHaveBeenCalledTimes(2);
    h.checks.clear();
  });
  // Unit review regressions: the former deadline left HTTP/refresh occupying the gate;
  // disposal dropped the same account's physical tail and Retry-After budget.
  it('aborts an expired running query and lets a newer peer use the released gate', async () => {
    const h = harness();
    let signal: AbortSignal | undefined;
    h.request.mockImplementationOnce((_input, _scope, _timeout, currentSignal) => new Promise((_yes, no) => {
      signal = currentSignal;
      currentSignal.addEventListener('abort', () => no(currentSignal.reason), { once: true });
    }));
    const old = expect(h.checks.check(input)).rejects.toHaveProperty('code', 'RATE_LIMITED');
    await vi.advanceTimersByTimeAsync(14_999);
    const fresh = h.checks.check({ ...input, guestDeviceId: 'fresh' });
    await vi.advanceTimersByTimeAsync(1);
    await old;
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(750);
    await expect(fresh).resolves.toEqual(approved);
    expect(h.request).toHaveBeenCalledTimes(2);
    h.checks.clear();
  });

  it('keeps a canceled same-scope physical tail serialized across host disposal', async () => {
    const h = harness(), pending = deferred();
    h.request.mockImplementationOnce(() => pending.promise);
    const old = expect(h.checks.check(input)).rejects.toThrow('scope changed');
    await vi.advanceTimersByTimeAsync(0);
    h.checks.clear();
    await old;
    const fresh = h.checks.check(input);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.request).toHaveBeenCalledTimes(1);
    pending.resolve(approved);
    await vi.advanceTimersByTimeAsync(750);
    await expect(fresh).resolves.toEqual(approved);
    expect(h.request).toHaveBeenCalledTimes(2);
    h.checks.clear();
  });

  it('preserves Retry-After and repeated-429 backoff through same-scope host disposal', async () => {
    const h = harness();
    h.request.mockRejectedValue(Object.assign(new Error('rate limited'), { statusCode: 429 }));
    const first = expect(h.checks.check(input)).rejects.toThrow('rate limited');
    await vi.advanceTimersByTimeAsync(0); await first;
    h.checks.clear();
    const duringFirstCooldown = expect(h.checks.check(input)).rejects.toMatchObject({ retryAt: 60_000 });
    await vi.advanceTimersByTimeAsync(0); await duringFirstCooldown;
    expect(h.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    const second = expect(h.checks.check(input)).rejects.toThrow('rate limited');
    await vi.advanceTimersByTimeAsync(0); await second;
    h.checks.clear();
    const duringSecondCooldown = expect(h.checks.check(input)).rejects.toMatchObject({ retryAt: 180_000 });
    await vi.advanceTimersByTimeAsync(0); await duringSecondCooldown;
    h.checks.clear();
  });

  it('joins only in-flight identical generations and never caches an authorization result', async () => {
    const h = harness(), pending = deferred();
    h.request.mockImplementationOnce(() => pending.promise);
    const first = h.checks.check(input, 'generation-1');
    const joined = h.checks.check(input, 'generation-1');
    const newer = h.checks.check(input, 'generation-2');
    expect(joined).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.request).toHaveBeenCalledTimes(1);
    pending.resolve(approved);
    await expect(first).resolves.toEqual(approved);
    await vi.advanceTimersByTimeAsync(750);
    await newer;
    expect(h.request).toHaveBeenCalledTimes(2);
    const fresh = h.checks.check(input, 'generation-1');
    await vi.advanceTimersByTimeAsync(750);
    await fresh;
    expect(h.request).toHaveBeenCalledTimes(3);
    h.checks.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([undefined, 0, 120_000])('stops the whole queued batch on 429 and obeys retryAt=%s', async retryAt => {
    const h = harness();
    h.request.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { statusCode: 429, retryAt }));
    const outcomes = Promise.allSettled([
      h.checks.check(input), h.checks.check({ ...input, guestDeviceId: 'guest-b' }),
    ]);
    await vi.advanceTimersByTimeAsync(0);
    expect((await outcomes).map(x => x.status)).toEqual(['rejected', 'rejected']);
    expect(h.request).toHaveBeenCalledTimes(1);
    const delay = retryAt || 60_000;
    await vi.advanceTimersByTimeAsync(delay - 1);
    await expect(h.checks.check(input)).rejects.toMatchObject({ code: 'RATE_LIMITED', retryAt: delay });
    expect(h.request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const recovered = h.checks.check(input);
    await vi.advanceTimersByTimeAsync(0);
    await expect(recovered).resolves.toEqual(approved);
    h.checks.clear();
  });

  it('backs off repeated legacy 429 responses without retrying them automatically', async () => {
    const h = harness();
    h.request.mockRejectedValue(Object.assign(new Error('rate limited'), { statusCode: 429 }));
    for (const delay of [60_000, 120_000, 240_000, 300_000, 300_000]) {
      const now = Date.now();
      const rejected = expect(h.checks.check(input)).rejects.toThrow('rate limited');
      await vi.advanceTimersByTimeAsync(0);
      await rejected;
      await expect(h.checks.check(input)).rejects.toMatchObject({ retryAt: now + delay });
      const calls = h.request.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay);
      expect(h.request).toHaveBeenCalledTimes(calls);
    }
    h.checks.clear();
  });

  it.each(['account-b:cn', 'account-a:global'])('discards queued/late old-scope results and isolates %s', async scope => {
    const h = harness(), late = deferred();
    h.request.mockImplementationOnce(() => late.promise);
    const old = Promise.allSettled([h.checks.check(input), h.checks.check({ ...input, guestDeviceId: 'old-queued' })]);
    await vi.advanceTimersByTimeAsync(0);
    h.setScope(scope);
    const fresh = h.checks.check(input);
    await vi.advanceTimersByTimeAsync(0);
    await expect(fresh).resolves.toEqual(approved);
    expect((await old).map(x => x.status)).toEqual(['rejected', 'rejected']);
    late.resolve({ active: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.request).toHaveBeenCalledTimes(2);
    h.checks.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires waiting checks without sending them or installing a late result', async () => {
    const h = harness(), late = deferred();
    h.request.mockImplementationOnce(() => late.promise);
    const outcomes = Promise.allSettled([h.checks.check(input), h.checks.check({ ...input, guestDeviceId: 'waiting' })]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await outcomes).every(x => x.status === 'rejected')).toBe(true);
    late.resolve(approved);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.request).toHaveBeenCalledTimes(1);
    h.checks.clear();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds pending checks and cancels all of them on host disposal', async () => {
    const h = harness(), late = deferred();
    h.request.mockImplementation(() => late.promise);
    const jobs = Promise.allSettled(Array.from({ length: 128 }, (_, i) => h.checks.check({ ...input, guestDeviceId: `guest-${i}` })));
    await expect(h.checks.check(input)).rejects.toHaveProperty('code', 'RATE_LIMITED');
    h.checks.clear();
    expect((await jobs).every(x => x.status === 'rejected')).toBe(true);
    expect(h.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  // Unit: consecutive 502/503/504 responses apply gentle queue spacing per scope so queued
  // delegation backlogs do not hammer an unhealthy gateway, without poisoning 429 retryAt
  // or slowing a switched account, and reset immediately on recovery.
  it('applies gentle queue spacing on consecutive gateway 502/503/504 and resets on recovery', async () => {
    const h = harness();
    const calls: number[] = [];
    h.request
      .mockImplementationOnce(async () => { calls.push(Date.now()); throw Object.assign(new Error('bad gateway'), { statusCode: 502 }); })
      .mockImplementationOnce(async () => { calls.push(Date.now()); throw Object.assign(new Error('service unavailable'), { statusCode: 503 }); })
      .mockImplementationOnce(async () => { calls.push(Date.now()); throw Object.assign(new Error('gateway timeout'), { statusCode: 504 }); })
      .mockImplementationOnce(async () => { calls.push(Date.now()); return approved; })
      .mockImplementationOnce(async () => { calls.push(Date.now()); return approved; });

    const outcomes = Promise.allSettled([
      h.checks.check({ ...input, guestDeviceId: 'guest-1' }),
      h.checks.check({ ...input, guestDeviceId: 'guest-2' }),
      h.checks.check({ ...input, guestDeviceId: 'guest-3' }),
      h.checks.check({ ...input, guestDeviceId: 'guest-4' }),
      h.checks.check({ ...input, guestDeviceId: 'guest-5' }),
    ]);

    await vi.advanceTimersByTimeAsync(12_000);
    const settled = await outcomes;
    expect(settled.map(item => item.status)).toEqual(['rejected', 'rejected', 'rejected', 'fulfilled', 'fulfilled']);
    // 1st fails (502) -> +1500ms; 2nd fails (503) -> +3000ms (t=4500);
    // 3rd fails (504) -> +6000ms (t=10500); 4th succeeds -> normal +750ms (t=11250).
    expect(calls).toEqual([0, 1_500, 4_500, 10_500, 11_250]);
    expect(h.checks.retryAt()).toBe(0);
    h.checks.clear();
  });
});

describe('periodic delegation rechecks', () => {
  const lease = (peer: string, sessionId: string) => ({ peer, sessionId,
    lease: { ownerDeviceId: 'owner', nonce: sessionId, generation: 'generation-1' } });

  it('spreads peers, checks same-peer tasks once, and invalidates only the rejected peer', async () => {
    const a = lease('a', 'one'), b = lease('a', 'two'), healthy = lease('healthy', 'three');
    const check = vi.fn(async (item: typeof a) => ({ active: item.peer !== 'a', ownerDeviceId: 'owner' }));
    const invalidate = vi.fn();
    const stop = startProviderShareDelegationRechecks({ leases: () => [a, b, healthy], check, invalidate,
      random: vi.fn().mockReturnValueOnce(0).mockReturnValueOnce(0.99) });
    await vi.advanceTimersByTimeAsync(29_999);
    expect(check).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(1);
    expect(invalidate.mock.calls.map(([item]) => item.sessionId)).toEqual(['one', 'two']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(check).toHaveBeenCalledTimes(2);
    expect(check).toHaveBeenLastCalledWith(healthy);
    expect(invalidate).toHaveBeenCalledTimes(2);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never overlaps slow checks; disposal ignores their late rejection result', async () => {
    const pending = deferred();
    const check = vi.fn(() => pending.promise), invalidate = vi.fn();
    const stop = startProviderShareDelegationRechecks({ leases: () => [lease('a', 'one'), lease('b', 'two')],
      check, invalidate, random: () => 0 });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(check).toHaveBeenCalledTimes(1);
    stop();
    pending.resolve({ active: false });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(invalidate).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  /**
   * 测试价值
   * - 生产入口与可观察结果：`wakeProviderShareDelegationRechecks()` 立即唤醒被本地 404 退避（非 429）推迟的
   *   `startProviderShareDelegationRechecks` 后台检查；同时严格保留服务端 429 限流期限与共享 `minRetryAt`，
   *   且不提前触发正常 60s 周期中的健康租约。
   * - Bug／规则依据：PR #14803 Greptile review P2（`wakeAgentNetSharing()` 清空 `executorNotFoundBackoff` 后，
   *   `startProviderShareDelegationRechecks` 的 `due` 排期仍停留在旧的 30m 期限上）。
   * - 现有覆盖缺口：已有用例未覆盖 `retryAt` 推迟后的唤醒及 404 本地退避与 429 服务端限流的区分。
   * - 最小失败输入：404 推迟 30 分钟的租约 + 429 推迟 5 分钟的租约 + 健康租约，在推迟窗口内调用 `wakeProviderShareDelegationRechecks()`。
   * - tier：unit（fake timers，无网络 I/O）。
   */
  it('wakes locally 404-deferred rechecks immediately while preserving server 429 deadlines and healthy cadences', async () => {
    const notFoundPeer = lease('not-found', 'one');
    const ratePeer = lease('rate-limited', 'two');
    const healthyPeer = lease('healthy', 'three');
    let sharedFloor = 0;
    const check = vi.fn(async (item: typeof notFoundPeer) => {
      const now = Date.now();
      if (item.peer === 'not-found' && check.mock.calls.filter(([arg]) => arg.peer === 'not-found').length === 1) {
        throw Object.assign(new Error('NOT_FOUND'), { status: 404, retryAt: now + 30 * 60_000 });
      }
      if (item.peer === 'rate-limited') {
        throw Object.assign(new Error('RATE_LIMITED'), { status: 429, code: 'RATE_LIMITED', retryAt: now + 5 * 60_000 });
      }
      return { active: true, ownerDeviceId: 'owner' };
    });
    const invalidate = vi.fn();
    const stop = startProviderShareDelegationRechecks({
      leases: () => [notFoundPeer, ratePeer, healthyPeer],
      check,
      invalidate,
      minRetryAt: () => sharedFloor,
      random: () => 0,
    });
    try {
      // Initial checks at t=30s, 31s, 32s run once per peer.
      await vi.advanceTimersByTimeAsync(33_000);
      expect(check.mock.calls.map(([arg]) => arg.peer)).toEqual(['not-found', 'rate-limited', 'healthy']);

      // Advance 5s: still well inside 30m (404), 5m (429), and 60s (healthy) windows.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(check).toHaveBeenCalledTimes(3);

      // Wake pulls forward ONLY the 404-deferred peer; 429 and healthy peers do not fire early.
      wakeProviderShareDelegationRechecks();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(check.mock.calls.map(([arg]) => arg.peer)).toEqual(['not-found', 'rate-limited', 'healthy', 'not-found']);

      // When shared account 429 floor is active, wake respects sharedFloor instead of probing early.
      const callsBefore = check.mock.calls.length;
      check.mockImplementationOnce(async () => {
        throw Object.assign(new Error('NOT_FOUND'), { status: 404, retryAt: Date.now() + 30 * 60_000 });
      });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(check.mock.calls.slice(callsBefore).map(([arg]) => arg.peer)).toContain('not-found');
      const afterSecond404 = check.mock.calls.length;
      sharedFloor = Date.now() + 120_000;
      wakeProviderShareDelegationRechecks();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(check.mock.calls.slice(afterSecond404).filter(([arg]) => arg.peer === 'not-found')).toHaveLength(0);
    } finally {
      stop();
    }
  });
});

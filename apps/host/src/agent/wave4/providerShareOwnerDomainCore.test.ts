import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, type ProviderShareOwned } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { RemoteAgentHost } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { createHostShareGuestRuntime, type HostShareGuestGate } from '../../assembly/provider-share-guest-runtime.js';
import { createHostProviderShareOwnerAccess } from '../../assembly/provider-share-owner-access.js';
import type { ShareGuestGateView } from './providerShareGuestAdmissionCore.js';
import {
  createActiveKeyedSourceCache,
  createProviderShareOwnerDomainCore,
  type OwnerDomainDelegationHandle,
  type OwnerDomainService,
} from './providerShareOwnerDomainCore.js';
import { createProviderShareOwnerInboundCore } from './providerShareOwnerInboundCore.js';
import type {
  OwnerInboundJointActiveSession,
  OwnerInboundJointDelegationPort,
  OwnerInboundJointGuests,
  OwnerInboundJointSession,
} from './providerShareOwnerInboundJointCore.js';

test('createActiveKeyedSourceCache preserves exact object identity per active session and invalidates on rotation or null', () => {
  const cache = createActiveKeyedSourceCache<{ id: string }, { tag: string }>();
  const a1 = { id: 'a1' };
  const a2 = { id: 'a2' };
  let builds = 0;

  const first = cache.get(a1, active => {
    builds++;
    return { tag: `${active.id}:${builds}` };
  });
  assert.ok(first);
  assert.equal(builds, 1);

  const second = cache.get(a1, active => {
    builds++;
    return { tag: `${active.id}:${builds}` };
  });
  assert.equal(second, first);
  assert.equal(builds, 1);

  const rotated = cache.get(a2, active => {
    builds++;
    return { tag: `${active.id}:${builds}` };
  });
  assert.ok(rotated);
  assert.notEqual(rotated, first);
  assert.equal(builds, 2);

  assert.equal(cache.get(null, () => ({ tag: 'never' })), null);
  assert.equal(cache.peek(), null);

  const rebuilt = cache.get(a2, active => {
    builds++;
    return { tag: `${active.id}:${builds}` };
  });
  assert.ok(rebuilt);
  assert.notEqual(rebuilt, rotated);
  assert.equal(builds, 3);

  cache.invalidate();
  assert.equal(cache.peek(), null);
});

test('createProviderShareOwnerDomainCore caches access/execution/journal per active session and aborts delegation on rotation, stop, handover, and close', async () => {
  let activeSeq = 0;
  const makeActive = (): OwnerInboundJointActiveSession => {
    const id = ++activeSeq;
    return {
      command: {
        lifecycle: {
          runtimeKey: () => `rk-${id}`,
          loaded: () => [],
        },
        owner: {
          capture: () => () => {
            if (currentActive !== active) throw new Error('rotated');
          },
        },
      },
      writable: () => true,
      reconciled: () => true,
      check() {
        if (currentActive !== active) throw new Error('rotated');
      },
    };
  };
  let currentActive: OwnerInboundJointActiveSession | null = null;
  let active = makeActive();

  const counts = { access: 0, execution: 0, journal: 0, delegation: 0, noteGeneration: 0 };
  let readAccess!: () => { tag: string } | null;
  let readExecution!: () => { tag: string } | null;
  let readJournal!: () => { tag: string } | null;
  let readRunHost!: () => RemoteAgentHost | null;
  const delegationSignals: AbortSignal[] = [];

  const dummyAccess: ProviderShareAccessPort = {
    guestAccess: () => null,
    catalogGuestAccess: () => null,
    hasShares: () => false,
    revision: () => 1,
    ensureKnown: async () => {},
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { view: { loaded: () => [] }, access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => { throw new Error('unused'); },
      reshare: {
        sync: async () => ({ entries: [] }),
        allows: () => false,
      },
    },
  };

  let wiredGuests: OwnerInboundJointGuests | undefined;
  let liveGetter!: () => OwnerInboundJointSession | null;
  const fakeHost = {
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;

  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: boolean },
    { tag: string },
    { tag: string },
    { tag: string },
    { bound: object },
    { bound: object },
    { noteGenerationChange(): Promise<boolean>; enforceAccessChange(): Promise<void> }
  >({
    factories: {
      wireShares(guests) {
        wiredGuests = guests({ attr: 1 }, { bind: 1 });
        const svc: OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }> = {
          current: () => currentActive,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          guests: wiredGuests,
          async start() {
            active = makeActive();
            currentActive = active;
            return true;
          },
          async stop() {
            currentActive = null;
            return true;
          },
          async handover(step) {
            if (!step.ok) return false;
            active = makeActive();
            currentActive = active;
            return true;
          },
          async close() {
            currentActive = null;
          },
        };
        return svc;
      },
      createGuestRuntime(input) {
        readRunHost = input.runHost;
        readExecution = input.execution;
        readJournal = input.journal;
        input.access({ view: true });
        return dummyGuests;
      },
      createOwnerAccess(live) {
        readAccess = live;
        return dummyAccess;
      },
      createDelegationSession({ active: bound, signal, isCurrent }) {
        counts.delegation++;
        delegationSignals.push(signal);
        const port: OwnerInboundJointDelegationPort = {
          signal,
          guestAccess: () => (isCurrent() ? { shareId: 's', memberId: 'm', providerId: 'p' } : null),
          taskAccess: () => null,
          fence: () => 'none',
          leases: () => [],
          invalidate() {},
          proof: () => null,
          locallyProven: () => false,
        };
        const handle: OwnerDomainDelegationHandle<{ bound: object }, { bound: object }> = {
          signal,
          delegation: { bound },
          lease: { bound },
          port,
        };
        return handle;
      },
      createInbound(live) {
        liveGetter = live;
        return {
          async noteGenerationChange() {
            counts.noteGeneration++;
            return true;
          },
          async enforceAccessChange() {},
        };
      },
    },
    sources: {
      ownerScope: () => 'cloud:owner-1',
      ownerDeviceId: () => 'owner-dev-1',
      models: {
        read: () => ({ models: null, providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: ({ active: a }) => ({ tag: `access:${++counts.access}:${a === currentActive}` }),
      buildExecutionInput: ({ active: a }) => ({ tag: `exec:${++counts.execution}:${a === currentActive}` }),
      buildJournalInput: ({ active: a }) => ({ tag: `journal:${++counts.journal}:${a === currentActive}` }),
      warn() {},
    },
  });

  domain.attachRunHost(fakeHost);
  assert.equal(readRunHost(), fakeHost);
  assert.equal(liveGetter(), null);
  assert.equal(domain.currentDelegation(), null);

  assert.equal(await domain.start(), true);
  const s1 = liveGetter();
  assert.ok(s1);
  assert.equal(s1.access, dummyAccess);
  assert.equal(s1.guest, dummyGuests.guest);

  const a1 = readAccess();
  assert.equal(readAccess(), a1);
  const e1 = readExecution();
  assert.equal(readExecution(), e1);
  const j1 = readJournal();
  assert.equal(readJournal(), j1);
  assert.deepEqual([counts.access, counts.execution, counts.journal], [1, 1, 1]);

  const d1 = domain.currentDelegation();
  assert.ok(d1);
  assert.equal(s1.delegation, d1.port);
  assert.equal(d1.signal.aborted, false);
  assert.equal(counts.delegation, 1);

  assert.equal(await domain.handover({ ok: true }), true);
  assert.equal(d1.signal.aborted, true);
  const s2 = liveGetter();
  assert.ok(s2);
  assert.notEqual(s2, s1);
  const d2 = domain.currentDelegation();
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(d2.signal.aborted, false);
  assert.notEqual(readExecution(), e1);
  assert.notEqual(readJournal(), j1);
  assert.equal(counts.execution, 2);
  assert.equal(counts.journal, 2);

  assert.equal(await domain.stop(), true);
  assert.equal(d2.signal.aborted, true);
  assert.equal(domain.currentDelegation(), null);
  assert.equal(liveGetter(), null);
  assert.equal(readExecution(), null);
  assert.equal(readJournal(), null);

  assert.equal(await domain.start(), true);
  const d3 = domain.currentDelegation();
  assert.ok(d3);
  await domain.close();
  assert.equal(d3.signal.aborted, true);
  assert.equal(liveGetter(), null);
  assert.ok(counts.noteGeneration >= 2);
});

test('createProviderShareOwnerDomainCore blocks re-entrant rebuilds while draining, preserves state on concurrent illegal transitions, and syncs on error', async () => {
  const makeActive = (tag: string): OwnerInboundJointActiveSession => ({
    command: {
      lifecycle: {
        runtimeKey: () => tag,
        loaded: () => [],
      },
      owner: {
        capture: () => () => {},
      },
    },
    writable: () => true,
    reconciled: () => true,
    check() {},
  });

  let currentActive: OwnerInboundJointActiveSession | null = null;
  let stopGate: (() => void) | null = null;
  let handoverGate: (() => void) | null = null;
  let busy = false;
  let failNextStart = false;
  let failNextStop = false;
  let delegationBuilds = 0;
  let executionBuilds = 0;
  let journalBuilds = 0;
  let accessBuilds = 0;
  let noteGenerationCalls = 0;
  const createdSignals: AbortSignal[] = [];

  let readExecution!: () => { tag: string } | null;
  let readJournal!: () => { tag: string } | null;
  let readAccess!: () => { tag: string } | null;
  let liveGetter!: () => OwnerInboundJointSession | null;

  const dummyAccess: ProviderShareAccessPort = {
    guestAccess: () => null,
    ensureKnown: async () => {},
    hasShares: () => false,
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => false, models: async () => [], restricted: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };

  let ownerScope = 'scope-a';
  let ownerDeviceId = 'dev-a';
  const fakeHost = {
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;

  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: number },
    { tag: string },
    { tag: string },
    { tag: string },
    { bound: object },
    { bound: object },
    { noteGenerationChange(): Promise<boolean>; enforceAccessChange(): Promise<void> }
  >({
    factories: {
      wireShares(guests) {
        const wiredGuests = guests({ attr: 1 }, { bind: 1 });
        return {
          current: () => currentActive,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          guests: wiredGuests,
          start() {
            if (busy) throw new Error('Share service unavailable');
            if (failNextStart) {
              failNextStart = false;
              return Promise.reject(new Error('start boom'));
            }
            currentActive = makeActive(`rk-${delegationBuilds + 1}`);
            return Promise.resolve(true);
          },
          stop() {
            if (busy) throw new Error('Share service unavailable');
            if (failNextStop) {
              failNextStop = false;
              return Promise.reject(new Error('stop boom'));
            }
            busy = true;
            return new Promise<boolean>(resolve => {
              stopGate = () => {
                currentActive = null;
                busy = false;
                resolve(true);
              };
            });
          },
          handover(step) {
            if (busy) throw new Error('Share service unavailable');
            busy = true;
            return new Promise<boolean>(resolve => {
              handoverGate = () => {
                currentActive = step.ok ? makeActive(`rk-handover-${delegationBuilds + 1}`) : null;
                busy = false;
                resolve(step.ok);
              };
            });
          },
          async close() {
            currentActive = null;
            busy = false;
          },
        };
      },
      createGuestRuntime(input) {
        readExecution = input.execution;
        readJournal = input.journal;
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess(live) {
        readAccess = live;
        return dummyAccess;
      },
      createDelegationSession({ active, signal }) {
        delegationBuilds++;
        createdSignals.push(signal);
        return {
          signal,
          delegation: { bound: active },
          lease: { bound: active },
          port: {
            signal,
            guestAccess: () => null,
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound(live) {
        liveGetter = live;
        return {
          async noteGenerationChange() {
            noteGenerationCalls++;
            return true;
          },
          async enforceAccessChange() {},
        };
      },
    },
    sources: {
      ownerScope: () => ownerScope,
      ownerDeviceId: () => ownerDeviceId,
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: ({ ownerScope: s, ownerDeviceId: d }) => {
        accessBuilds++;
        return { tag: `${s}:${d}:${accessBuilds}` };
      },
      buildExecutionInput: ({ ownerScope: s, ownerDeviceId: d }) => {
        executionBuilds++;
        return { tag: `${s}:${d}:${executionBuilds}` };
      },
      buildJournalInput: ({ ownerScope: s, ownerDeviceId: d }) => {
        journalBuilds++;
        return { tag: `${s}:${d}:${journalBuilds}` };
      },
      warn() {},
    },
  });

  domain.attachRunHost(fakeHost);
  assert.equal(await domain.start(), true);
  const d1 = domain.currentDelegation();
  assert.ok(d1);
  assert.equal(delegationBuilds, 1);

  const a1 = readAccess();
  const e1 = readExecution();
  const j1 = readJournal();
  assert.equal(a1?.tag, 'scope-a:dev-a:1');
  assert.equal(e1?.tag, 'scope-a:dev-a:1');
  assert.equal(j1?.tag, 'scope-a:dev-a:1');

  ownerScope = 'scope-b';
  assert.equal(readAccess()?.tag, 'scope-b:dev-a:2');
  assert.equal(readExecution()?.tag, 'scope-b:dev-a:2');
  assert.equal(readJournal()?.tag, 'scope-b:dev-a:2');
  ownerDeviceId = 'dev-b';
  assert.equal(readAccess()?.tag, 'scope-b:dev-b:3');
  assert.equal(readExecution()?.tag, 'scope-b:dev-b:3');
  assert.equal(readJournal()?.tag, 'scope-b:dev-b:3');
  const dIdentity = domain.currentDelegation();
  assert.ok(dIdentity);
  assert.equal(d1.signal.aborted, true);
  assert.equal(delegationBuilds, 2);

  const stopPromise = domain.stop();
  assert.equal(dIdentity.signal.aborted, true);
  assert.equal(domain.currentDelegation(), null);
  assert.equal(liveGetter(), null);
  assert.equal(readAccess(), null);
  assert.equal(readExecution(), null);
  assert.equal(readJournal(), null);
  assert.equal(delegationBuilds, 2);
  await assert.rejects(() => domain.handover({ ok: true }), /Share service unavailable/);
  stopGate!();
  assert.equal(await stopPromise, true);
  assert.equal(createdSignals.every(s => s.aborted), true);

  assert.equal(await domain.start(), true);
  const dAfterRestart = domain.currentDelegation();
  assert.ok(dAfterRestart);
  assert.equal(dAfterRestart.signal.aborted, false);
  const buildsBeforeHandover = delegationBuilds;

  const handoverPromise = domain.handover({ ok: true });
  assert.equal(dAfterRestart.signal.aborted, true);
  assert.equal(domain.currentDelegation(), null);
  assert.equal(liveGetter(), null);
  assert.equal(delegationBuilds, buildsBeforeHandover);
  await assert.rejects(() => domain.stop(), /Share service unavailable/);
  handoverGate!();
  assert.equal(await handoverPromise, true);
  const dAfterHandover = domain.currentDelegation();
  assert.ok(dAfterHandover);
  assert.equal(dAfterHandover.signal.aborted, false);

  busy = true;
  await assert.rejects(() => domain.stop(), /Share service unavailable/);
  assert.equal(dAfterHandover.signal.aborted, false);
  busy = false;

  const notesBeforeError = noteGenerationCalls;
  failNextStop = true;
  await assert.rejects(() => domain.stop(), /stop boom/);
  assert.ok(noteGenerationCalls > notesBeforeError);
  assert.ok(domain.currentDelegation());

  const notesBeforeStartErr = noteGenerationCalls;
  failNextStart = true;
  await assert.rejects(() => domain.start(), /start boom/);
  assert.ok(noteGenerationCalls > notesBeforeStartErr);

  await domain.close();
  assert.equal(createdSignals.every(s => s.aborted), true);
});

test('createProviderShareOwnerDomainCore owns access-change cleanup with warning, bounded retry, coalescing, transition/cleanup separation, non-silent close, and self-aborted delegation rebuild', async () => {
  const makeActive = (tag: string): OwnerInboundJointActiveSession => ({
    command: {
      lifecycle: {
        runtimeKey: () => tag,
        loaded: () => [],
      },
      owner: {
        capture: () => () => {},
      },
    },
    writable: () => true,
    reconciled: () => true,
    check() {},
  });

  let currentActive: OwnerInboundJointActiveSession | null = null;
  let ownerScope = 'scope-a';
  let ownerDeviceId = 'dev-a';
  let stopGate: (() => void) | null = null;
  let delegationBuilds = 0;
  let returnNullDelegation = false;
  const delegHooks: { isCurrent: (() => boolean) | null; controller: AbortController | null } = {
    isCurrent: null,
    controller: null,
  };
  const warnings: string[] = [];
  const scheduled: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];

  let enforceFailsRemaining = 0;
  let noteGenFailsRemaining = 0;
  let noteGenReturnsRotated = false;
  let enforceCalls = 0;
  let noteGenCalls = 0;
  let inFlightEnforceGate: (() => void) | null = null;
  let pauseNextEnforce = false;

  const dummyAccess: ProviderShareAccessPort = {
    guestAccess: () => null,
    ensureKnown: async () => {},
    hasShares: () => false,
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => false, models: async () => [], restricted: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };
  const fakeHost = {
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;

  let liveGetter!: () => OwnerInboundJointSession | null;
  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: number },
    { tag: string },
    { tag: string },
    { tag: string },
    { bound: object; checkAlive(): boolean },
    { bound: object },
    { noteGenerationChange(host: unknown, force?: boolean): Promise<boolean>; enforceAccessChange(host: unknown): Promise<void> }
  >({
    factories: {
      wireShares(guests) {
        const wiredGuests = guests({ attr: 1 }, { bind: 1 });
        return {
          current: () => currentActive,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          guests: wiredGuests,
          async start() {
            currentActive = makeActive(`rk-${delegationBuilds + 1}`);
            return true;
          },
          stop() {
            return new Promise<boolean>(resolve => {
              stopGate = () => {
                currentActive = null;
                resolve(true);
              };
            });
          },
          async handover(step) {
            if (!step.ok) return false;
            currentActive = makeActive(`rk-handover-${delegationBuilds + 1}`);
            return true;
          },
          async close() {
            currentActive = null;
          },
        };
      },
      createGuestRuntime(input) {
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess: () => dummyAccess,
      createDelegationSession({ active, signal, isCurrent }) {
        delegationBuilds++;
        if (returnNullDelegation) return null;
        const own = new AbortController();
        signal.addEventListener('abort', () => own.abort(), { once: true });
        delegHooks.isCurrent = isCurrent;
        delegHooks.controller = own;
        const checkAlive = () => {
          if (!isCurrent()) own.abort();
          return !own.signal.aborted;
        };
        return {
          signal: own.signal,
          delegation: { bound: active, checkAlive },
          lease: { bound: active },
          port: {
            signal: own.signal,
            guestAccess: () => (checkAlive() ? { shareId: 's', memberId: 'm', providerId: 'p' } : null),
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound(live) {
        liveGetter = live;
        return {
          async noteGenerationChange() {
            noteGenCalls++;
            if (noteGenFailsRemaining > 0) {
              noteGenFailsRemaining--;
              throw new Error('note-gen-failed');
            }
            return noteGenReturnsRotated;
          },
          async enforceAccessChange() {
            enforceCalls++;
            if (pauseNextEnforce) {
              pauseNextEnforce = false;
              await new Promise<void>(resolve => { inFlightEnforceGate = resolve; });
            }
            if (enforceFailsRemaining > 0) {
              enforceFailsRemaining--;
              throw new Error('enforce-failed');
            }
          },
        };
      },
    },
    sources: {
      ownerScope: () => ownerScope,
      ownerDeviceId: () => ownerDeviceId,
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({ tag: 'a' }),
      buildExecutionInput: () => ({ tag: 'e' }),
      buildJournalInput: () => ({ tag: 'j' }),
      warn: msg => { warnings.push(msg); },
    },
    cleanup: {
      maxRetries: 2,
      retryDelayMs: attempt => attempt * 10,
      scheduleTimer(fn, delayMs) {
        const entry = { fn, delayMs, cancelled: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer(handle) {
        const entry = handle as unknown as { cancelled: boolean };
        entry.cancelled = true;
      },
    },
  });

  const drainNextScheduled = async () => {
    const next = scheduled.find(item => !item.cancelled);
    assert.ok(next, 'expected a scheduled bounded retry timer');
    next.cancelled = true;
    next.fn();
    await new Promise(resolve => setImmediate(resolve));
  };

  domain.attachRunHost(fakeHost);
  assert.equal(await domain.start(), true);

  const d1 = domain.currentDelegation();
  assert.ok(d1);
  assert.equal(domain.currentDelegation(), d1);
  assert.equal(delegationBuilds, 1);

  ownerScope = '';
  assert.equal(d1.delegation.checkAlive(), false);
  assert.equal(d1.signal.aborted, true);
  assert.equal(delegHooks.isCurrent?.(), false);
  ownerScope = 'scope-a';
  const d2 = domain.currentDelegation();
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(d2.signal.aborted, false);
  assert.equal(delegationBuilds, 2);
  assert.equal(liveGetter()?.delegation, d2.port);
  assert.equal(domain.currentDelegation(), d2);

  returnNullDelegation = true;
  delegHooks.controller!.abort();
  assert.equal(domain.currentDelegation(), null);
  assert.equal(delegationBuilds, 3);
  returnNullDelegation = false;
  const d3 = domain.currentDelegation();
  assert.ok(d3);
  assert.equal(delegationBuilds, 4);

  const stopDuringSelfAbort = domain.stop();
  assert.equal(domain.currentDelegation(), null);
  assert.equal(delegationBuilds, 4);
  stopGate!();
  assert.equal(await stopDuringSelfAbort, true);

  noteGenFailsRemaining = 1;
  assert.equal(await domain.start(), true, 'transition result must not reject when post-transition cleanup fails');
  assert.equal(domain.cleanupState().pending, true);
  assert.ok(domain.cleanupState().failures >= 1);
  assert.match(String(domain.cleanupState().lastError), /note-gen-failed/);
  assert.ok(warnings.some(msg => msg.includes('note-gen-failed')));
  await drainNextScheduled();
  assert.equal(domain.cleanupState().pending, false);

  enforceFailsRemaining = 4;
  const rFail = await domain.syncAccess();
  assert.equal(rFail.ok, false);
  assert.equal(rFail.pending, true);
  assert.equal(domain.cleanupState().pending, true);
  await drainNextScheduled();
  assert.equal(domain.cleanupState().pending, true);
  await drainNextScheduled();
  assert.equal(domain.cleanupState().pending, true);
  assert.equal(scheduled.some(item => !item.cancelled), false, 'retries must stop after maxRetries');
  assert.equal(domain.cleanupState().retryScheduled, false);

  enforceFailsRemaining = 0;
  const rCompensated = await domain.syncAccess();
  assert.equal(rCompensated.ok, true);
  assert.equal(rCompensated.pending, false);
  assert.equal(domain.cleanupState().pending, false);

  const enforceBeforeCoalesce = enforceCalls;
  pauseNextEnforce = true;
  const firstSync = domain.syncAccess();
  await new Promise(resolve => setImmediate(resolve));
  const secondSync = domain.syncAccess();
  inFlightEnforceGate!();
  const [res1, res2] = await Promise.all([firstSync, secondSync]);
  assert.equal(res1.ok, true);
  assert.equal(res2.ok, true);
  assert.equal(enforceCalls, enforceBeforeCoalesce + 2, 'new change arriving during in-flight cleanup must not be dropped');

  noteGenFailsRemaining = 1;
  const warningsBeforeClose = warnings.length;
  const closeResult = await domain.close();
  assert.equal(closeResult.ok, false);
  assert.equal(closeResult.pending, true);
  assert.match(String(closeResult.error), /note-gen-failed/);
  assert.equal(domain.cleanupState().pending, true);
  assert.ok(warnings.length > warningsBeforeClose, 'close() must warn on cleanup failure');
  await drainNextScheduled();
  assert.equal(domain.cleanupState().pending, false);
  assert.ok(noteGenCalls > 0);
});

test('createProviderShareOwnerDomainCore review hardening: concurrent close/syncAccess supersedes failing in-flight cleanup, attachRunHost swap re-runs on new host, syncDelegation throws stay contained, and self-aborted isCurrent never resurrects', async () => {
  const makeActive = (tag: string): OwnerInboundJointActiveSession => ({
    command: {
      lifecycle: { runtimeKey: () => tag, loaded: () => [] },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check() {},
  });

  let currentActive: OwnerInboundJointActiveSession | null = null;
  let ownerScope = 'scope-a';
  let throwOnOwnerScope = false;
  const warnings: string[] = [];
  const scheduled: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];
  const delegHooks: { isCurrent: (() => boolean) | null } = { isCurrent: null };
  const hostCalls: Array<{ host: string; op: string; force?: boolean }> = [];
  let releaseHost1Enforce: (() => void) | null = null;
  let pauseHost1Enforce = false;
  let host1FailAfterRelease = false;

  const makeHost = (name: string) => ({
    name,
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  }) as unknown as RemoteAgentHost & { readonly name: string };
  const host1 = makeHost('host1');
  const host2 = makeHost('host2');

  const dummyAccess: ProviderShareAccessPort = {
    guestAccess: () => null,
    ensureKnown: async () => {},
    hasShares: () => false,
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => false, models: async () => [], restricted: () => false },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };

  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: number },
    { tag: string },
    { tag: string },
    { tag: string },
    { checkAlive(): boolean },
    { bound: object },
    { noteGenerationChange(host: unknown, force?: boolean): Promise<boolean>; enforceAccessChange(host: unknown): Promise<void> }
  >({
    factories: {
      wireShares(guests) {
        const wiredGuests = guests({ attr: 1 }, { bind: 1 });
        return {
          current: () => currentActive,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          guests: wiredGuests,
          async start() {
            currentActive = makeActive('rk-hardening');
            return true;
          },
          async stop() {
            currentActive = null;
            return true;
          },
          async handover() {
            currentActive = makeActive('rk-hardening-2');
            return true;
          },
          async close() {
            currentActive = null;
          },
        };
      },
      createGuestRuntime(input) {
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess: () => dummyAccess,
      createDelegationSession({ active, signal, isCurrent }) {
        const own = new AbortController();
        signal.addEventListener('abort', () => own.abort(), { once: true });
        delegHooks.isCurrent = isCurrent;
        const checkAlive = () => {
          if (!isCurrent()) own.abort();
          return !own.signal.aborted;
        };
        return {
          signal: own.signal,
          delegation: { checkAlive },
          lease: { bound: active },
          port: {
            signal: own.signal,
            guestAccess: () => null,
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound() {
        return {
          async noteGenerationChange(host, force) {
            const name = (host as { name: string }).name;
            hostCalls.push({ host: name, op: 'noteGen', force });
            return false;
          },
          async enforceAccessChange(host) {
            const name = (host as { name: string }).name;
            hostCalls.push({ host: name, op: 'enforce' });
            if (name === 'host1' && pauseHost1Enforce) {
              pauseHost1Enforce = false;
              await new Promise<void>(resolve => { releaseHost1Enforce = resolve; });
              if (host1FailAfterRelease) throw new Error('host1-enforce-failed');
            }
          },
        };
      },
    },
    sources: {
      ownerScope: () => {
        if (throwOnOwnerScope) throw new Error('ownerScope-boom');
        return ownerScope;
      },
      ownerDeviceId: () => 'dev-a',
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({ tag: 'a' }),
      buildExecutionInput: () => ({ tag: 'e' }),
      buildJournalInput: () => ({ tag: 'j' }),
      warn: msg => { warnings.push(msg); },
    },
    cleanup: {
      maxRetries: 0,
      retryDelayMs: Number.NaN,
      scheduleTimer(fn, delayMs) {
        const entry = { fn, delayMs, cancelled: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer(handle) {
        (handle as unknown as { cancelled: boolean }).cancelled = true;
      },
    },
  });

  domain.attachRunHost(host1);
  assert.equal(await domain.start(), true);

  const d1 = domain.currentDelegation();
  assert.ok(d1);
  const oldIsCurrent = delegHooks.isCurrent!;
  ownerScope = '';
  assert.equal(d1.delegation.checkAlive(), false);
  ownerScope = 'scope-a';
  assert.equal(oldIsCurrent(), false, 'self-aborted handle isCurrent() must stay false even after identity recovers before syncDelegation');

  throwOnOwnerScope = true;
  const syncWhenScopeThrows = await domain.syncAccess();
  assert.equal(syncWhenScopeThrows.ok, false);
  assert.equal(syncWhenScopeThrows.pending, true);
  assert.ok(warnings.some(msg => msg.includes('ownerScope-boom')));
  throwOnOwnerScope = false;

  releaseHost1Enforce = null;
  pauseHost1Enforce = true;
  host1FailAfterRelease = false;
  const swapSync = domain.syncAccess();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseHost1Enforce);
  domain.attachRunHost(host2);
  const release1: () => void = releaseHost1Enforce;
  release1();
  const swapResult = await swapSync;
  assert.equal(swapResult.ok, true);
  assert.equal(hostCalls.some(c => c.host === 'host2' && c.op === 'enforce'), true, 'swapped host2 must still receive pending cleanup');

  domain.attachRunHost(host1);
  releaseHost1Enforce = null;
  pauseHost1Enforce = true;
  host1FailAfterRelease = true;
  const failingSync = domain.syncAccess();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseHost1Enforce);
  const closeWhileFailing = domain.close();
  const release2: () => void = releaseHost1Enforce;
  release2();
  const [, closeRes] = await Promise.all([failingSync, closeWhileFailing]);
  assert.equal(closeRes.ok, true, 'concurrent close() must run forced noteGenerationChange instead of inheriting earlier failure');
  assert.equal(hostCalls.some(c => c.host === 'host1' && c.op === 'noteGen' && c.force === true), true);
  assert.equal(warnings.some(msg => msg.includes('retry:retry:')), false);
});

test('syncDelegation does not rebuild a missing or self-aborted handle during profile hold and keeps existing live handle readable', async () => {
  let held = false;
  let ownerScope = 'scope-a';
  let builds = 0;
  let current: OwnerInboundJointActiveSession | null = null;
  const active: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: { runtimeKey: () => (held ? null : 'rk-1'), loaded: () => [] },
      owner: { capture: () => () => { if (held) throw new Error('held'); } },
    },
    writable: () => !held,
    reconciled: () => !held,
    check: () => { if (held) throw new Error('held'); },
  };
  const dummyAccess = {
    guestAccess: () => null,
    catalogGuestAccess: () => null,
    revision: () => 1,
    ensureKnown: async () => {},
    hasShares: () => false,
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => true },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };

  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: number },
    { tag: string },
    { tag: string },
    { tag: string },
    { checkAlive(): boolean },
    { id: number },
    { noteGenerationChange(host: unknown, force?: boolean): Promise<boolean>; enforceAccessChange(host: unknown): Promise<void> }
  >({
    factories: {
      wireShares(buildGuests) {
        const guests = buildGuests({ attr: 1 }, { bind: 1 });
        return {
          current: () => current,
          guests,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          async start() { current = active; return true; },
          async stop() { current = null; return true; },
          async handover() { return true; },
          async close() { current = null; },
        };
      },
      createGuestRuntime(input) {
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess: () => dummyAccess,
      createDelegationSession({ signal, isCurrent }) {
        builds++;
        const own = new AbortController();
        signal.addEventListener('abort', () => own.abort(), { once: true });
        return {
          signal: own.signal,
          delegation: {
            checkAlive() {
              if (!isCurrent()) own.abort();
              return !own.signal.aborted;
            },
          },
          lease: { id: builds },
          port: {
            signal: own.signal,
            guestAccess: () => null,
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound: () => ({
        noteGenerationChange: async () => false,
        enforceAccessChange: async () => {},
      }),
    },
    sources: {
      ownerScope: () => ownerScope,
      ownerDeviceId: () => 'dev-a',
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({ tag: 'a' }),
      buildExecutionInput: () => ({ tag: 'e' }),
      buildJournalInput: () => ({ tag: 'j' }),
      warn() {},
    },
  });

  held = true;
  assert.equal(await domain.start(), true);
  assert.equal(domain.currentDelegation(), null, 'must not build a new delegation handle while started under profile hold');
  assert.equal(builds, 0);

  held = false;
  const d1 = domain.currentDelegation();
  assert.ok(d1);
  assert.equal(builds, 1);

  held = true;
  assert.equal(domain.currentDelegation(), d1, 'existing live delegation handle stays readable during hold without rebuild');
  assert.equal(builds, 1);

  ownerScope = '';
  assert.equal(d1.delegation.checkAlive(), false);
  ownerScope = 'scope-a';
  assert.equal(d1.signal.aborted, true);
  assert.equal(domain.currentDelegation(), null, 'self-aborted handle must not rebuild during profile hold');
  assert.equal(domain.session.live()?.delegation ?? null, null);
  assert.equal(builds, 1);

  held = false;
  const d2 = domain.currentDelegation();
  assert.ok(d2);
  assert.notEqual(d2, d1);
  assert.equal(builds, 2);
  assert.equal(domain.currentDelegation(), d2);
  assert.equal(builds, 2);
});

test('host swap during in-flight generation rotation still forces cleanup onto newly attached host2 after host1 advances observed epoch', async () => {
  let current: OwnerInboundJointActiveSession | null = null;
  const active: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: { runtimeKey: () => 'rk-1', loaded: () => [] },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check() {},
  };
  const dummyAccess = {
    guestAccess: () => null,
    catalogGuestAccess: () => null,
    revision: () => 1,
    ensureKnown: async () => {},
    hasShares: () => false,
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => true },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };

  let generationEpoch = 1;
  let observedEpoch = 1;
  let releaseHost1: (() => void) | null = null;
  let releaseHost1Enforce: (() => void) | null = null;
  const cleanedHosts: Array<{ host: string; op: 'noteGen' | 'enforce'; force?: boolean }> = [];
  const host1 = {
    name: 'host1',
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;
  const host2 = {
    name: 'host2',
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;

  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: number },
    { tag: string },
    { tag: string },
    { tag: string },
    unknown,
    unknown,
    { noteGenerationChange(host: unknown, force?: boolean): Promise<boolean>; enforceAccessChange(host: unknown): Promise<void> }
  >({
    factories: {
      wireShares(buildGuests) {
        const guests = buildGuests({ attr: 1 }, { bind: 1 });
        return {
          current: () => current,
          guests,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          async start() { current = active; return true; },
          async stop() { current = null; return true; },
          async handover() { return true; },
          async close() { current = null; },
        };
      },
      createGuestRuntime(input) {
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess: () => dummyAccess,
      createInbound: () => ({
        async noteGenerationChange(host, force) {
          const target = generationEpoch;
          const rotated = force === true || target !== observedEpoch;
          if (!rotated) return false;
          const name = (host as { name: string }).name;
          if (name === 'host1') {
            await new Promise<void>(resolve => { releaseHost1 = resolve; });
          }
          cleanedHosts.push({ host: name, op: 'noteGen', force: force === true });
          if (target > observedEpoch) observedEpoch = target;
          return true;
        },
        async enforceAccessChange(host) {
          const name = (host as { name: string }).name;
          if (name === 'host1') {
            await new Promise<void>(resolve => { releaseHost1Enforce = resolve; });
          }
          cleanedHosts.push({ host: name, op: 'enforce' });
        },
      }),
    },
    sources: {
      ownerScope: () => 'scope-a',
      ownerDeviceId: () => 'dev-a',
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => generationEpoch,
      modelAvailable: () => true,
      buildAccessInput: () => ({ tag: 'a' }),
      buildExecutionInput: () => ({ tag: 'e' }),
      buildJournalInput: () => ({ tag: 'j' }),
      warn() {},
    },
  });

  domain.attachRunHost(host1);
  assert.equal(await domain.start(), true);

  generationEpoch = 2;
  const pendingRotation = domain.syncGeneration();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseHost1);
  domain.attachRunHost(host2);
  const release1: () => void = releaseHost1;
  releaseHost1 = null;
  release1();
  assert.equal(await pendingRotation, true);
  assert.deepEqual(cleanedHosts, [
    { host: 'host1', op: 'noteGen', force: false },
    { host: 'host2', op: 'noteGen', force: true },
  ]);

  cleanedHosts.length = 0;
  const postResetAccess = await domain.syncAccess();
  assert.equal(postResetAccess.ok, true);
  assert.deepEqual(cleanedHosts, [{ host: 'host2', op: 'enforce' }], 'forceSwappedHost must reset after host2 succeeds');

  cleanedHosts.length = 0;
  domain.attachRunHost(host1);
  generationEpoch = 3;
  const detachMidRotation = domain.syncGeneration();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseHost1);
  domain.attachRunHost(null);
  const release2: () => void = releaseHost1;
  releaseHost1 = null;
  release2();
  await detachMidRotation;
  assert.equal(domain.cleanupState().pending, true);
  domain.attachRunHost(host2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(cleanedHosts, [
    { host: 'host1', op: 'noteGen', force: false },
    { host: 'host2', op: 'noteGen', force: true },
  ], 'host1 -> null -> host2 must still carry forced generation cleanup to host2');

  cleanedHosts.length = 0;
  domain.attachRunHost(host1);
  const accessOnlySwap = domain.syncAccess();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseHost1Enforce);
  domain.attachRunHost(host2);
  const releaseEnforce: () => void = releaseHost1Enforce;
  releaseHost1Enforce = null;
  releaseEnforce();
  assert.equal((await accessOnlySwap).ok, true);
  assert.deepEqual(cleanedHosts, [
    { host: 'host1', op: 'enforce' },
    { host: 'host2', op: 'enforce' },
  ], 'access-only swap must not escalate to forced generation kill on host2');
});

test('concurrent and repeated close() drain wiredService and run forced close cleanup only once while still allowing cleanup retry after transient failure', async () => {
  let current: OwnerInboundJointActiveSession | null = null;
  const active: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: { runtimeKey: () => 'rk-close-once', loaded: () => [] },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check() {},
  };
  const dummyAccess = {
    guestAccess: () => null,
    catalogGuestAccess: () => null,
    revision: () => 1,
    ensureKnown: async () => {},
    hasShares: () => false,
  };
  const dummyGuests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access: dummyAccess, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => true },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };

  let serviceCloseCalls = 0;
  let releaseServiceClose: (() => void) | null = null;
  let releaseStop: (() => void) | null = null;
  let noteGenCalls = 0;
  let failFirstCleanup = true;
  const host = {
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;

  const domain = createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    { attr: number },
    { bind: number },
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, { ok: boolean }>,
    { ok: boolean },
    { view: number },
    { tag: string },
    { tag: string },
    { tag: string },
    unknown,
    unknown,
    { noteGenerationChange(host: unknown, force?: boolean): Promise<boolean>; enforceAccessChange(host: unknown): Promise<void> }
  >({
    factories: {
      wireShares(buildGuests) {
        const guests = buildGuests({ attr: 1 }, { bind: 1 });
        return {
          current: () => current,
          guests,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          async start() { current = active; return true; },
          async stop() {
            await new Promise<void>(resolve => { releaseStop = resolve; });
            current = null;
            return true;
          },
          async handover() { return true; },
          async close() {
            serviceCloseCalls++;
            await new Promise<void>(resolve => { releaseServiceClose = resolve; });
            current = null;
          },
        };
      },
      createGuestRuntime(input) {
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess: () => dummyAccess,
      createInbound: () => ({
        async noteGenerationChange(_host, force) {
          if (force) {
            noteGenCalls++;
            if (failFirstCleanup) {
              failFirstCleanup = false;
              throw new Error('transient-close-cleanup-fail');
            }
            return true;
          }
          return false;
        },
        async enforceAccessChange() {},
      }),
    },
    sources: {
      ownerScope: () => 'scope-close',
      ownerDeviceId: () => 'dev-close',
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({ tag: 'a' }),
      buildExecutionInput: () => ({ tag: 'e' }),
      buildJournalInput: () => ({ tag: 'j' }),
      warn() {},
    },
    cleanup: { maxRetries: 0 },
  });

  domain.attachRunHost(host);
  assert.equal(await domain.start(), true);

  const stopping = domain.stop();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseStop);

  const c1 = domain.close();
  const c2 = domain.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(serviceCloseCalls, 1, 'concurrent close() must invoke wiredService.close() only once');
  assert.ok(releaseServiceClose);
  const finishClose: () => void = releaseServiceClose;
  finishClose();
  const [res1, res2] = await Promise.all([c1, c2]);
  assert.equal(res1.ok, false);
  assert.equal(res1.pending, true);
  assert.equal(res2.ok, false);
  assert.equal(serviceCloseCalls, 1);
  assert.equal(noteGenCalls, 1);

  const retryClose = await domain.close();
  assert.equal(retryClose.ok, true);
  assert.equal(retryClose.pending, false);
  assert.equal(serviceCloseCalls, 1, 'retry close() after cleanup failure must not re-drain wiredService.close()');
  assert.equal(noteGenCalls, 2);

  const finishStop: () => void = releaseStop;
  finishStop();
  assert.equal(await stopping, true);
  assert.equal(noteGenCalls, 2, 'stop() completing after close() must not trigger extra cleanup');

  const repeatClose = await domain.close();
  assert.equal(repeatClose.ok, true);
  assert.equal(repeatClose.pending, false);
  assert.equal(serviceCloseCalls, 1, 'repeated close() after clean close must not re-drain');
  assert.equal(noteGenCalls, 2, 'repeated close() after clean close must not re-run forced cleanup');
});

test('createProviderShareOwnerDomainCore never swallows cleanup on sync attachRunHost or microtask exit window, protects stop/handover during start, and contains delegation factory throws', async () => {
  const host = { id: 'host-race' } as unknown as RemoteAgentHost;
  const warnings: string[] = [];
  const active1: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: { runtimeKey: () => 'rk-1', loaded: () => [] },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check: () => {},
  };
  let active: OwnerInboundJointActiveSession | null = active1;
  let releaseStart: (() => void) | null = null;
  let releaseStop: (() => void) | null = null;
  let throwDelegation = false;
  const observedSignals: AbortSignal[] = [];
  const cleanupCalls: string[] = [];
  let triggerMicrotaskSyncOnce = false;
  let microtaskSyncPromise: Promise<unknown> | null = null;
  let failCloseServiceOnce = true;
  let failCloseCleanupOnce = true;

  const dummyAccess = {
    guestAccess: () => null,
    denial: () => null,
    ensureKnown: async () => {},
    hasShares: () => true,
  };
  const dummyGuests = {
    admission: {
      access: dummyAccess,
      state: () => ({ phase: 'ready', epoch: 1 }),
      view: { accessStamp: () => '1:1', loaded: () => [] },
    },
    guest: {} as never,
    lifecycle: {
      effects: {
        pruneReshares: async () => {},
      },
    },
  } as unknown as OwnerInboundJointGuests;

  let domain!: ReturnType<typeof createProviderShareOwnerDomainCore<
    OwnerInboundJointActiveSession,
    OwnerInboundJointGuests,
    unknown,
    unknown,
    OwnerDomainService<OwnerInboundJointActiveSession, OwnerInboundJointGuests, string>,
    string,
    unknown,
    unknown,
    unknown,
    unknown,
    { id: string },
    { id: string },
    { noteGenerationChange(host: unknown, force?: boolean): Promise<boolean>; enforceAccessChange(host: unknown): Promise<void> }
  >>;

  domain = createProviderShareOwnerDomainCore({
    factories: {
      wireShares(buildGuests) {
        const guests = buildGuests({}, {});
        return {
          current: () => active,
          authority: { capture: () => ({ check: () => {} }) },
          usage: { reader: () => ({ memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }) }) },
          guests,
          async start() {
            await new Promise<void>(resolve => { releaseStart = resolve; });
            return true;
          },
          async stop() {
            await new Promise<void>(resolve => { releaseStop = resolve; });
            active = null;
            return true;
          },
          async handover() {
            active = {
              command: {
                lifecycle: { runtimeKey: () => 'rk-2', loaded: () => [] },
                owner: { capture: () => () => {} },
              },
              writable: () => true,
              reconciled: () => true,
              check: () => {},
            };
            return true;
          },
          async close() {
            active = null;
            if (failCloseServiceOnce) {
              failCloseServiceOnce = false;
              throw new Error('service-close-boom');
            }
          },
        };
      },
      createGuestRuntime(input) {
        input.access({ view: 1 });
        return dummyGuests;
      },
      createOwnerAccess: () => dummyAccess,
      createDelegationSession(input) {
        observedSignals.push(input.signal);
        if (throwDelegation) {
          throw new Error('delegation-init-boom');
        }
        return {
          signal: input.signal,
          delegation: { id: `deleg-${observedSignals.length}` },
          lease: { id: `lease-${observedSignals.length}` },
          port: {
            signal: input.signal,
            taskAccess: () => null,
            fence: () => () => {},
            proof: () => 'legacy' as const,
            guestAccess: () => null,
            locallyProven: () => false,
            leases: () => [],
            invalidate: () => {},
          } as never,
        };
      },
      createInbound: live => ({
        async noteGenerationChange(_host: unknown, force?: boolean) {
          cleanupCalls.push(`gen:${force === true ? 'force' : 'normal'}:${live() ? live()!.runtimeKey() : 'null'}`);
          if (force && failCloseCleanupOnce) {
            failCloseCleanupOnce = false;
            throw new Error('close-cleanup-transient');
          }
          return force === true;
        },
        async enforceAccessChange() {
          cleanupCalls.push('access');
          if (triggerMicrotaskSyncOnce) {
            triggerMicrotaskSyncOnce = false;
            queueMicrotask(() => {
              microtaskSyncPromise = domain.syncAccess();
            });
          }
        },
      }),
    },
    sources: {
      ownerScope: () => 'scope-race',
      ownerDeviceId: () => 'dev-race',
      models: {
        read: () => ({ models: [], providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({ tag: 'a' }),
      buildExecutionInput: () => ({ tag: 'e' }),
      buildJournalInput: () => ({ tag: 'j' }),
      warn(message) { warnings.push(message); },
    },
    cleanup: { maxRetries: 0 },
  });

  const noHostCleanup = domain.syncAccess();
  domain.attachRunHost(host);
  const noHostRes = await noHostCleanup;
  assert.equal(noHostRes.pending, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(domain.cleanupState().pending, false, 'sync attachRunHost immediately after no-host syncAccess must execute pending cleanup');
  assert.ok(cleanupCalls.includes('access'));

  cleanupCalls.length = 0;
  triggerMicrotaskSyncOnce = true;
  const firstSync = await domain.syncAccess();
  assert.equal(firstSync.ok, true);
  assert.ok(microtaskSyncPromise);
  await microtaskSyncPromise;
  assert.equal(domain.cleanupState().pending, false, 'same-tick microtask syncAccess in runCleanup exit window must not be swallowed');
  assert.equal(cleanupCalls.filter(c => c === 'access').length, 2);

  const d1 = domain.currentDelegation();
  assert.ok(d1);
  assert.equal(d1.signal.aborted, false);
  cleanupCalls.length = 0;

  const starting = domain.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(releaseStart);

  const stopping = domain.stop();
  assert.equal(d1.signal.aborted, true, 'stop() during in-flight start() must abort active delegation immediately');
  assert.equal(domain.session.live(), null, 'stop() during in-flight start() must set retiringActive and hide retiring session');

  const finishStart: () => void = releaseStart;
  finishStart();
  assert.equal(await starting, true);
  assert.deepEqual([...cleanupCalls], [], 'start() finishing during in-flight stop() must not run premature finalizeTransition');

  assert.ok(releaseStop);
  const finishStop: () => void = releaseStop;
  finishStop();
  assert.equal(await stopping, true);
  assert.ok(cleanupCalls.includes('gen:normal:null'), 'stop() during start() must finalize generation cleanup after active clears');

  active = {
    command: {
      lifecycle: { runtimeKey: () => 'rk-3', loaded: () => [] },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check: () => {},
  };
  throwDelegation = true;
  const priorSignals = observedSignals.length;
  const liveSession = domain.session.live();
  assert.ok(liveSession);
  assert.equal(liveSession.delegation, null, 'session.delegation must contain factory throws and fail closed');
  assert.equal(observedSignals.length, priorSignals + 1);
  assert.equal(observedSignals.at(-1)!.aborted, true, 'throwing createDelegationSession must abort its controller signal');
  assert.ok(warnings.some(msg => msg.includes('delegation-init-boom')));

  throwDelegation = false;
  await assert.rejects(() => domain.close(), /service-close-boom/);
  assert.equal(domain.cleanupState().pending, true);
  const secondClose = await domain.close();
  assert.equal(secondClose.ok, true, 'retry close() after service close failure must not re-throw stale service error');
  assert.equal(secondClose.pending, false);
});

test('persistent createDelegationSession failures never block inbound revocation and preserve pending delegation retry state until recovery', async () => {
  const peerValid = providerShareGuestPeer('share-1', 'member-valid', 'guest-1');
  const peerRevoked1 = providerShareGuestPeer('share-1', 'member-revoked-1', 'guest-2');
  const peerRevoked2 = providerShareGuestPeer('share-1', 'member-revoked-2', 'guest-3');
  const normalPeer = 'owner-laptop-1';
  const revokedMembers = new Set<string>([peerRevoked1]);
  const aborted: string[] = [];
  let revalidations = 0;
  let throwDelegation = true;
  let delegationAttempts = 0;
  const warnings: string[] = [];
  const scheduled: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];

  const active: OwnerInboundJointActiveSession = {
    command: {
      lifecycle: { runtimeKey: () => 'rk-deleg-fail', loaded: () => [] },
      owner: { capture: () => () => {} },
    },
    writable: () => true,
    reconciled: () => true,
    check() {},
  };
  let current: OwnerInboundJointActiveSession | null = null;
  const access: ProviderShareAccessPort = {
    guestAccess: controller => {
      if (controller === peerValid || (controller === peerRevoked2 && !revokedMembers.has(peerRevoked2))) {
        return { shareId: 'share-1', memberId: controller === peerValid ? 'member-valid' : 'member-revoked-2', providerId: 'prov-1' };
      }
      return null;
    },
    denial: controller => (revokedMembers.has(controller) ? 'member-revoked' : null),
    revision: () => 1,
    ensureKnown: async () => {},
    hasShares: () => true,
  };
  const guests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access, state: () => ({ phase: 'ready' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => true },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };
  const runningControllers = new Set([peerValid, peerRevoked1, peerRevoked2, normalPeer]);
  const host = {
    async revalidateModelAccess() {
      revalidations++;
    },
    async abortControllers(match: (controller: string) => boolean) {
      for (const controller of [...runningControllers]) {
        if (match(controller)) {
          runningControllers.delete(controller);
          aborted.push(controller);
        }
      }
    },
    async abortReshare() {},
  } as unknown as RemoteAgentHost;

  const domain = createProviderShareOwnerDomainCore({
    factories: {
      wireShares(buildGuests) {
        const wired = buildGuests({}, {});
        return {
          current: () => current,
          guests: wired,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          async start() { current = active; return true; },
          async stop() { current = null; return true; },
          async handover() { return true; },
          async close() { current = null; },
        };
      },
      createGuestRuntime(input) {
        input.access({});
        return guests;
      },
      createOwnerAccess: () => access,
      createDelegationSession({ signal }) {
        delegationAttempts++;
        if (throwDelegation) throw new Error('persistent-delegation-init-error');
        return {
          signal,
          delegation: { ok: true },
          lease: { ok: true },
          port: {
            signal,
            guestAccess: () => null,
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound: live => createProviderShareOwnerInboundCore(live, {
        current: () => true,
        assertCurrent() {},
        refuseWhileHeld() {},
        isControllerAuthorized: controller => controller === normalPeer,
        pluginEngines: {
          supportsHostToolsOnly: () => false,
          isOffered: () => true,
          start: async () => ({ close: async () => {} }) as never,
        },
        pluginRemoteUse: {
          isOfferedToGuests: () => true,
          isModelTurnedOff: () => false,
        },
      }),
    },
    sources: {
      ownerScope: () => 'scope-deleg-fail',
      ownerDeviceId: () => 'dev-deleg-fail',
      models: {
        read: () => ({ models: null, providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({}),
      buildExecutionInput: () => ({}),
      buildJournalInput: () => ({}),
      warn(message) { warnings.push(message); },
    },
    cleanup: {
      maxRetries: 1,
      retryDelayMs: 10,
      scheduleTimer(fn, delayMs) {
        const entry = { fn, delayMs, cancelled: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer(handle) {
        (handle as unknown as { cancelled: boolean }).cancelled = true;
      },
    },
  });

  domain.attachRunHost(host);
  assert.equal(await domain.start(), true);

  const firstRes = await domain.syncAccess();
  assert.equal(firstRes.ok, false);
  assert.equal(firstRes.pending, true);
  assert.deepEqual(aborted, [peerRevoked1], 'revoked guest must be aborted immediately even when createDelegationSession throws');
  assert.equal(runningControllers.has(peerValid), true);
  assert.equal(runningControllers.has(peerRevoked2), true);
  assert.equal(runningControllers.has(normalPeer), true);
  assert.ok(revalidations >= 1);
  assert.equal(domain.cleanupState().pending, true);
  assert.equal(domain.cleanupState().pendingAccessChange, false, 'inbound access revocation already completed');
  assert.equal(domain.cleanupState().pendingGenerationChange, false);
  assert.equal(domain.cleanupState().retryScheduled, true);

  const retryTimer = scheduled.find(item => !item.cancelled);
  assert.ok(retryTimer);
  retryTimer.cancelled = true;
  const revalidationsBeforeRetry = revalidations;
  retryTimer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(revalidations, revalidationsBeforeRetry, 'delegation-only retry must not redundantly re-run completed inbound revocation');
  assert.equal(domain.cleanupState().pending, true);
  assert.equal(domain.cleanupState().retryScheduled, false, 'retry budget exhausted while delegation failure persists');

  revokedMembers.add(peerRevoked2);
  const secondRes = await domain.syncAccess();
  assert.equal(secondRes.ok, false);
  assert.equal(secondRes.pending, true);
  assert.deepEqual(aborted, [peerRevoked1, peerRevoked2], 'new revocation after retry exhaustion must still revoke immediately');
  assert.equal(runningControllers.has(peerValid), true);

  throwDelegation = false;
  const recoverTimer = scheduled.find(item => !item.cancelled);
  assert.ok(recoverTimer);
  recoverTimer.cancelled = true;
  recoverTimer.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(domain.cleanupState().pending, false);
  assert.equal(domain.cleanupState().retryScheduled, false);
  assert.ok(domain.currentDelegation());
  assert.ok(delegationAttempts >= 3);
  assert.ok(warnings.some(msg => msg.includes('persistent-delegation-init-error')));
});

test('pending delegation sync on unwritable active exits cleanup loop without spinning, uses bounded retry, and clears when session invalidates', async () => {
  const peerGuest = providerShareGuestPeer('share-spin', 'member-1', 'guest-1');
  const normalPeer = 'owner-laptop-spin';
  let writable = true;
  let alive = true;
  let throwDelegation = true;
  let writableCalls = 0;
  let spinDetected = false;
  let delegationBuilds = 0;
  const scheduled: Array<{ fn: () => void; delayMs: number; cancelled: boolean }> = [];
  const aborted: string[] = [];
  const running = new Set([peerGuest, normalPeer]);

  let current: (OwnerInboundJointActiveSession & { alive(): boolean }) | null = null;
  const active: OwnerInboundJointActiveSession & { alive(): boolean } = {
    command: {
      lifecycle: { runtimeKey: () => (writable && alive ? 'rk-spin' : null), loaded: () => [] },
      owner: { capture: () => () => { if (!alive) throw new Error('retired'); } },
    },
    alive: () => alive,
    writable: () => {
      writableCalls++;
      if (writableCalls > 25) {
        spinDetected = true;
        current = null;
        return false;
      }
      return alive && writable;
    },
    reconciled: () => alive && writable,
    check() { if (!alive || !writable) throw new Error('unwritable'); },
  };
  const access: ProviderShareAccessPort = {
    guestAccess: controller => (writable && alive && controller === peerGuest
      ? { shareId: 'share-spin', memberId: 'member-1', providerId: 'prov-1' }
      : null),
    denial: controller => (writable && alive && controller === peerGuest ? null : 'host-not-running'),
    revision: () => 1,
    ensureKnown: async () => {},
    hasShares: () => true,
  };
  const guests: OwnerInboundJointGuests = {
    lifecycle: { effects: { pruneReshares: async () => {} } },
    admission: { access, state: () => ({ phase: writable && alive ? 'ready' : 'idle' }) },
    guest: {
      providerAccess: { resolve: async () => null, isAllowed: () => true },
      bindGuestProviderRoute: async () => null,
      captureGuestExecution: () => ({ current: () => true, recordGuestUsage() {} }),
      reshare: { canUse: () => false, sync: async () => ({ entries: [] }), allows: () => false },
    },
  };
  const host = {
    async revalidateModelAccess() {},
    async abortControllers(match: (controller: string) => boolean) {
      for (const controller of [...running]) {
        if (match(controller)) {
          running.delete(controller);
          aborted.push(controller);
        }
      }
    },
    async abortReshare() {},
  } as unknown as RemoteAgentHost;

  const domain = createProviderShareOwnerDomainCore({
    factories: {
      wireShares(buildGuests) {
        const wired = buildGuests({}, {});
        return {
          current: () => current,
          guests: wired,
          authority: { capture: () => ({ check() {} }) },
          usage: {
            reader: () => ({
              memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            }),
          },
          async start() { current = active; return true; },
          async stop() { current = null; return true; },
          async handover() { return true; },
          async close() { current = null; },
        };
      },
      createGuestRuntime(input) {
        input.access({});
        return guests;
      },
      createOwnerAccess: () => access,
      createDelegationSession({ signal }) {
        delegationBuilds++;
        if (throwDelegation) throw new Error('deleg-unwritable-boom');
        return {
          signal,
          delegation: { ok: true },
          lease: { ok: true },
          port: {
            signal,
            guestAccess: () => null,
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound: live => createProviderShareOwnerInboundCore(live, {
        current: () => true,
        assertCurrent() {},
        refuseWhileHeld() {},
        isControllerAuthorized: controller => controller === normalPeer,
        pluginEngines: {
          supportsHostToolsOnly: () => false,
          isOffered: () => true,
          start: async () => ({ close: async () => {} }) as never,
        },
        pluginRemoteUse: {
          isOfferedToGuests: () => true,
          isModelTurnedOff: () => false,
        },
      }),
    },
    sources: {
      ownerScope: () => 'scope-spin',
      ownerDeviceId: () => 'dev-spin',
      models: {
        read: () => ({ models: null, providerModels: null, memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
        allows: () => true,
      },
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: () => ({}),
      buildExecutionInput: () => ({}),
      buildJournalInput: () => ({}),
      warn() {},
    },
    cleanup: {
      maxRetries: 2,
      retryDelayMs: 5,
      scheduleTimer(fn, delayMs) {
        const entry = { fn, delayMs, cancelled: false };
        scheduled.push(entry);
        return entry as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer(handle) {
        (handle as unknown as { cancelled: boolean }).cancelled = true;
      },
    },
  });

  domain.attachRunHost(host);
  assert.equal(await domain.start(), true);

  const initialFail = await domain.syncAccess();
  assert.equal(initialFail.ok, false);
  assert.equal(initialFail.pending, true);
  assert.equal(domain.cleanupState().pending, true);

  writableCalls = 0;
  writable = false;
  const unwritableRes = await domain.syncAccess();
  assert.equal(spinDetected, false, 'cleanup loop must exit immediately instead of spinning when only delegationSyncPending remains on unwritable session');
  assert.ok(writableCalls <= 6, `expected bounded writable checks, got ${writableCalls}`);
  assert.equal(unwritableRes.ok, true);
  assert.equal(unwritableRes.pending, true);
  assert.equal(unwritableRes.rotated, true);
  assert.deepEqual(aborted, [peerGuest], 'unwritable hold still aborts guest controllers');
  assert.equal(running.has(normalPeer), true);
  assert.equal(domain.cleanupState().pending, true);
  assert.equal(domain.cleanupState().pendingAccessChange, false);
  assert.equal(domain.cleanupState().pendingGenerationChange, false);
  assert.equal(domain.cleanupState().retryScheduled, true);

  const retry1 = scheduled.find(item => !item.cancelled);
  assert.ok(retry1);
  retry1.cancelled = true;
  writableCalls = 0;
  retry1.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spinDetected, false);
  assert.equal(domain.cleanupState().pending, true);
  assert.equal(domain.cleanupState().retryScheduled, true);

  const retry2 = scheduled.find(item => !item.cancelled);
  assert.ok(retry2);
  retry2.cancelled = true;
  retry2.fn();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(spinDetected, false);
  assert.equal(domain.cleanupState().pending, true);
  assert.equal(domain.cleanupState().retryScheduled, false, 'bounded retries must stop once maxRetries is exhausted');

  writable = true;
  throwDelegation = false;
  const recoveredRes = await domain.syncAccess();
  assert.equal(recoveredRes.ok, true);
  assert.equal(recoveredRes.pending, false);
  assert.ok(domain.currentDelegation());
  assert.ok(delegationBuilds >= 2);

  throwDelegation = true;
  const failBeforeInvalid = await domain.stop();
  assert.equal(failBeforeInvalid, true);
  assert.equal(await domain.start(), true);
  const failedAgain = await domain.syncAccess();
  assert.equal(failedAgain.ok, false);
  assert.equal(failedAgain.pending, true);

  writableCalls = 0;
  alive = false;
  const invalidatedRes = await domain.syncAccess();
  assert.equal(spinDetected, false);
  assert.equal(invalidatedRes.ok, true);
  assert.equal(invalidatedRes.pending, false, 'invalidated session must clear delegationSyncPending immediately');
  assert.equal(domain.cleanupState().pending, false);
  assert.equal(domain.cleanupState().retryScheduled, false);
});

test('real createShareGuestAdmission + guest runtime: hold fences and aborts guests, keeps delegation read-only query available, keeps old grants invalid after unhold, and re-admits only after recovery', async () => {
  const peerOwned = providerShareGuestPeer('share-real-hold', 'member-real', 'guest-real-1');
  const peerDeleg = providerShareGuestPeer('share-deleg-hold', 'member-deleg', 'guest-deleg-1');
  const normalPeer = 'owner-laptop-real-hold';

  let held = false;
  let alive = true;
  let scopeSeq = 1;
  let readSeq = 0;
  let lastReadFinished = 0;
  let ownedLoaded = true;
  let delegationBuilds = 0;
  const warnings: string[] = [];
  const aborted: string[] = [];
  let running = new Set([peerOwned, peerDeleg, normalPeer]);

  const ownedShare: ProviderShareOwned = {
    shareId: 'share-real-hold',
    providerId: 'prov-real',
    providerLabel: 'Real Hold Share',
    hostDeviceId: 'dev-real-hold',
    createdAt: '2026-12-27T00:00:00.000Z',
    requests: [],
    members: [{
      memberId: 'member-real',
      displayName: 'Alice',
      avatarUrl: null,
      region: 'global',
      status: 'active',
      joinedAt: '2026-12-27T00:00:00.000Z',
    }],
  };

  const currentScopeKey = () => (!held && alive ? `rk-real-${scopeSeq}` : null);
  const accessLifecycle = (): ShareGuestGateView & { refresh(reason?: string): Promise<void>; lastReadFinished(): number } => ({
    guestAccess: peer => {
      if (held || !alive || !ownedLoaded) return { denied: 'host-not-running' };
      if (peer === peerOwned) {
        return {
          access: {
            shareId: 'share-real-hold',
            memberId: 'member-real',
            providerId: 'prov-real',
            joinedAt: '2026-12-27T00:00:00.000Z',
          },
        };
      }
      return { denied: 'share-unknown' };
    },
    captureGuest: peer => {
      if (held || !alive || !ownedLoaded || peer !== peerOwned) throw new Error('guest unavailable');
      const capturedSeq = scopeSeq;
      return {
        access: {
          shareId: 'share-real-hold',
          memberId: 'member-real',
          providerId: 'prov-real',
          joinedAt: '2026-12-27T00:00:00.000Z',
        },
        assertCurrent() {
          if (held || !alive || scopeSeq !== capturedSeq) throw new Error('inner grant expired');
        },
      };
    },
    captureExecutionGuest: peer => {
      if (held || !alive || !ownedLoaded || peer !== peerOwned) throw new Error('execution unavailable');
      const capturedSeq = scopeSeq;
      return {
        access: {
          shareId: 'share-real-hold',
          memberId: 'member-real',
          providerId: 'prov-real',
          joinedAt: '2026-12-27T00:00:00.000Z',
        },
        assertCurrent() {
          if (held || !alive || scopeSeq !== capturedSeq) throw new Error('inner execution grant expired');
        },
      };
    },
    accessStamp: () => currentScopeKey(),
    loaded: () => (ownedLoaded ? [ownedShare] : null),
    complete: () => (ownedLoaded ? [ownedShare] : null),
    async refresh() {
      readSeq++;
      lastReadFinished = readSeq;
      ownedLoaded = true;
    },
    lastReadFinished: () => lastReadFinished,
  });

  const gate: HostShareGuestGate = {
    lifecycle: accessLifecycle(),
    open: () => !held && alive,
    readSequence: () => readSeq,
  };

  let guestRuntime!: ReturnType<typeof createHostShareGuestRuntime>;
  const active: OwnerInboundJointActiveSession & { alive(): boolean } = {
    command: {
      lifecycle: {
        runtimeKey: () => currentScopeKey(),
        loaded: () => (ownedLoaded ? [ownedShare] : null),
      },
      owner: { capture: () => () => { if (!alive) throw new Error('owner retired'); } },
    },
    alive: () => alive,
    writable: () => alive && !held,
    reconciled: () => alive && !held && guestRuntime.admission.state().phase === 'ready',
    check() { if (!alive || held) throw new Error('held'); },
  };
  let current: (OwnerInboundJointActiveSession & { alive(): boolean }) | null = null;

  const host = {
    async revalidateModelAccess() {},
    async abortControllers(match: (controller: string) => boolean) {
      for (const controller of [...running]) {
        if (match(controller)) {
          running.delete(controller);
          aborted.push(controller);
        }
      }
    },
    async abortReshare() {},
    async purgeControllers() {},
    activeControllers: () => [...running],
    turnRunningControllers: () => [],
  } as unknown as RemoteAgentHost;

  const models = {
    read: () => ({ models: ['model-ok'], providerModels: ['model-ok'], memberBudget: null, memberTokenLimit: null, ownerTokenLimit: null }),
    allows: () => true,
  };

  let inboundRef!: ReturnType<typeof createProviderShareOwnerInboundCore>;
  const liveLeaseRow = {
    peer: peerDeleg,
    sessionId: 'deleg-hold-sess',
    ownerDeviceId: 'remote-owner-pc',
    access: { shareId: 'share-deleg-hold', memberId: 'member-deleg', providerId: 'prov-deleg' },
    model: 'codex-ok',
    generation: 'gen-hold-1',
    cleanupEpoch: 1,
    nonce: 'nonce-7',
    availability: false,
    standbyOnly: false,
    wallUntil: Date.now() + 60_000,
    monoUntil: 999_999,
  };

  interface RealHoldBinding {
    scope(): { key: string; ownerScope: string; ownerDeviceId: string } | null;
    usage: {
      preload(): Promise<void>;
      reader(): {
        memberTokenSnapshot(): { available: boolean; models: never[]; windowStart: string; windowEnd: string; nextWindowAt: number };
        listPendingMemberCleanup(): never[];
      };
      transact(): Promise<never>;
      withWriter(work: (check: () => void) => Promise<void>): Promise<void>;
      openUsage(check: () => void): {
        preload(): Promise<void>;
        listActiveDirectReceiptRoutes(): never[];
      };
    };
    captureWritable(): () => void;
    reconcileLinked(): Promise<void>;
  }

  const domain = createProviderShareOwnerDomainCore({
    factories: {
      wireShares(buildGuests: (attribution: Record<string, never>, binding: RealHoldBinding) => ReturnType<typeof createHostShareGuestRuntime>) {
        const usage: RealHoldBinding['usage'] = {
          preload: async () => {},
          reader: () => ({
            memberTokenSnapshot: () => ({ available: true, models: [], windowStart: '', windowEnd: '', nextWindowAt: 0 }),
            listPendingMemberCleanup: () => [],
          }),
          transact: async () => { throw new Error('unexpected usage transact'); },
          withWriter: async work => {
            await work(() => { if (!alive || held) throw new Error('not writable'); });
          },
          openUsage: check => ({
            preload: async () => { check(); },
            listActiveDirectReceiptRoutes: () => {
              check();
              return [];
            },
          }),
        };
        const binding: RealHoldBinding = {
          scope: () => {
            const key = currentScopeKey();
            return key ? { key, ownerScope: 'scope-real-hold', ownerDeviceId: 'dev-real-hold' } : null;
          },
          usage,
          captureWritable: () => () => { if (!alive || held) throw new Error('not writable'); },
          reconcileLinked: async () => {},
        };
        guestRuntime = buildGuests({}, binding);
        guestRuntime.bind(gate);
        return {
          current: () => current,
          guests: guestRuntime,
          authority: { capture: () => ({ check() { if (!alive || held) throw new Error('held'); } }) },
          usage,
          async start() {
            current = active;
            await guestRuntime.admission.recover();
            return guestRuntime.admission.state().phase === 'ready';
          },
          async stop() { current = null; return true; },
          async handover() { current = active; return true; },
          async close() {
            current = null;
            guestRuntime.close();
          },
        };
      },
      createGuestRuntime({ binding, runHost, access, execution, journal, warn }) {
        return createHostShareGuestRuntime({
          scope: binding.scope,
          usage: binding.usage as never,
          captureWritable: binding.captureWritable,
          reconcileLinked: binding.reconcileLinked,
          runHost,
          access,
          execution: execution as never,
          journal: journal as never,
          warn,
        });
      },
      createOwnerAccess: live => createHostProviderShareOwnerAccess(live as never),
      createDelegationSession({ signal }) {
        delegationBuilds++;
        return {
          signal,
          delegation: { ok: true },
          lease: { ok: true },
          port: {
            signal,
            guestAccess: peer => (peer === peerDeleg ? liveLeaseRow.access : null),
            taskAccess: () => null,
            fence: () => 'none',
            leases: () => [liveLeaseRow],
            invalidate() {},
            proof: () => null,
            locallyProven: () => false,
          },
        };
      },
      createInbound: live => {
        inboundRef = createProviderShareOwnerInboundCore(live, {
          current: () => true,
          assertCurrent() {},
          refuseWhileHeld() { if (held) throw new Error('Profile held'); },
          businessWriteHold: () => held,
          isControllerAuthorized: controller => controller === normalPeer,
          pluginEngines: {
            supportsHostToolsOnly: () => false,
            isOffered: () => true,
            start: async () => ({ close: async () => {} }) as never,
          },
          pluginRemoteUse: {
            isOfferedToGuests: () => true,
            isModelTurnedOff: () => false,
          },
        });
        return inboundRef;
      },
    },
    sources: {
      ownerScope: () => 'scope-real-hold',
      ownerDeviceId: () => 'dev-real-hold',
      models,
      policyRevision: () => 1,
      modelAvailable: () => true,
      buildAccessInput: ({ active: currentActive, lifecycle, ownerScope }) => ({
        lifecycle,
        scopeKey: () => ownerScope,
        policyRevision: () => 1,
        captureOwner: currentActive.command.owner.capture,
        remoteControlEnabled: () => true,
        models,
      }),
      buildExecutionInput: ({ active: currentActive }) => ({
        models,
        policyRevision: () => 1,
        ownerLifetime: () => 1,
        captureOwner: currentActive.command.owner.capture,
        providerAllowed: (id: string) => id === 'prov-real',
        readProviders: async () => [],
        modelAvailable: () => true,
        reshares: {
          read: () => [],
          sync: () => ({ entries: [] }),
          prune: () => [],
          abortRuns: async () => {},
          requested() {},
          changed() {},
          warn() {},
        },
      }),
      buildJournalInput: ({ active: currentActive }) => ({
        captureOwner: currentActive.command.owner.capture,
        policyRevision: () => 1,
        executorAllowed: () => false,
        targetAllowed: () => false,
        standbyLimit: () => null,
        transport: {
          forget: async () => true,
          renew: async () => { throw new Error('unexpected renew'); },
          grant: async () => {},
          disarm: async () => {},
          revoke: async () => {},
          revokePair: async () => {},
        },
      }),
      warn(msg) { warnings.push(msg); },
    },
  });

  domain.attachRunHost(host);
  assert.equal(await domain.start(), true);
  assert.equal(guestRuntime.admission.state().phase, 'ready');
  assert.equal(inboundRef.isControllerAuthorized(peerOwned), true);
  const oldGrant = guestRuntime.admission.view.captureGuest(peerOwned);
  oldGrant.assertCurrent();
  const d1 = domain.currentDelegation();
  assert.ok(d1);
  assert.equal(delegationBuilds, 1);
  assert.equal(inboundRef.dispatchDelegationPorts.delegatedProviderShareLeases().length, 1);

  held = true;
  const holdRotated = await domain.syncGeneration();
  assert.equal(holdRotated, true, 'hold must be treated as a generation fence that aborts guests');
  assert.equal(domain.cleanupState().pending, false, 'hold cleanup completes without leaving pending work');
  assert.equal(running.has(peerOwned), false, 'running owned guest must be aborted on hold');
  assert.equal(running.has(peerDeleg), false, 'running delegated guest must be aborted on hold');
  assert.equal(running.has(normalPeer), true, 'normal same-account peer must stay alive during hold');
  assert.notEqual(guestRuntime.admission.state().phase, 'ready', 'real createShareGuestAdmission must reset out of ready on hold');
  assert.equal(inboundRef.isControllerAuthorized(peerOwned), false, 'no new owned guest admission allowed during hold');
  assert.equal(inboundRef.isControllerAuthorized(peerDeleg), false, 'no new delegated guest admission allowed during hold');
  assert.throws(() => oldGrant.assertCurrent(), /expired|unavailable/i);
  assert.equal(d1.signal.aborted, false, 'existing live delegation handle stays alive for read-only queries during hold');
  assert.equal(domain.currentDelegation(), d1);
  assert.equal(delegationBuilds, 1, 'hold must not rebuild delegation handle');
  const heldLeases = inboundRef.dispatchDelegationPorts.delegatedProviderShareLeases();
  assert.equal(heldLeases.length, 1, 'read-only delegation metadata query remains available during hold');
  assert.equal(heldLeases[0]!.peer, peerDeleg);

  scopeSeq++;
  held = false;
  assert.throws(() => oldGrant.assertCurrent(), /expired|unavailable/i, 'old grant must remain invalid after unhold before recovery');
  assert.equal(inboundRef.isControllerAuthorized(peerOwned), false, 'new guest must not be admitted after unhold until real admission recovery completes');

  await guestRuntime.admission.recover();
  assert.equal(guestRuntime.admission.state().phase, 'ready');
  assert.throws(() => oldGrant.assertCurrent(), /expired|unavailable/i, 'old pre-hold grant must never become valid again after recovery');
  assert.equal(inboundRef.isControllerAuthorized(peerOwned), true, 'fresh guest admitted only after real recovery completes');
  const freshGrant = guestRuntime.admission.view.captureGuest(peerOwned);
  freshGrant.assertCurrent();
  assert.equal(running.has(normalPeer), true);
  assert.deepEqual(warnings, []);

  await domain.close();
});

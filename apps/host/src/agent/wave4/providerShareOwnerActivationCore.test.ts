import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteAgentHost } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { createProviderShareOwnerActivationCore } from './providerShareOwnerActivationCore.js';
import type {
  OwnerDomainCleanupResult,
  OwnerDomainCleanupState,
  OwnerDomainInboundControl,
  OwnerDomainService,
  ProviderShareOwnerDomain,
} from './providerShareOwnerDomainCore.js';
import type {
  OwnerInboundJointActiveSession,
  OwnerInboundJointGuests,
  OwnerInboundJointSession,
} from './providerShareOwnerInboundJointCore.js';

interface FakeActive extends OwnerInboundJointActiveSession {
  readonly id: string;
}

interface FakeService extends OwnerDomainService<FakeActive, OwnerInboundJointGuests, string> {
  readonly id: string;
  closeCalls: number;
}

interface FakeInbound extends OwnerDomainInboundControl {
  readonly live: () => OwnerInboundJointSession | null;
  readonly noteCalls: Array<{ host: unknown; force?: boolean }>;
  readonly enforceCalls: unknown[];
}

function makeSession(id: string): OwnerInboundJointSession {
  return {
    ownerScope: `cloud:${id}`,
    ownerDeviceId: `dev-${id}`,
    runtimeKey: () => `rk-${id}`,
    policyRevision: () => 1,
    captureOwner: () => () => {},
    captureReadOwner: () => () => {},
    captureWritable: () => () => {},
    access: {} as never,
    guest: {} as never,
    pruneReshares: async () => {},
    models: {
      read: () => ({
        models: null,
        providerModels: null,
        memberBudget: null,
        memberTokenLimit: null,
        ownerTokenLimit: null,
      }),
      allows: () => true,
    },
    assertPluginEngineBudget: () => {},
  };
}

function makeFakeHost(id: string): RemoteAgentHost {
  return {
    id,
    revalidateModelAccess: async () => {},
    abortControllers: async () => {},
    abortReshare: async () => {},
  } as unknown as RemoteAgentHost;
}

function makeCoreHarness(opts: {
  startResult?: (id: string) => Promise<boolean>;
  handoverResult?: (id: string, step: string) => Promise<boolean>;
  closeResult?: (id: string) => Promise<OwnerDomainCleanupResult>;
  beforeCreateDomain?: (id: string, wire: (slots?: Record<string, unknown>) => FakeService) => void;
  skipWire?: () => boolean;
  onServiceStarted?: (service: FakeService) => void;
} = {}) {
  let seq = 0;
  const domains: Array<{
    readonly id: string;
    readonly service: FakeService;
    readonly attachedHosts: Array<RemoteAgentHost | null>;
    startCalls: number;
    closeCalls: number;
    handoverCalls: string[];
    syncAccessCalls: Array<{ force?: boolean } | undefined>;
    syncGenerationCalls: number;
    delegation: { id: string } | null;
    closed: boolean;
  }> = [];

  let inbound!: FakeInbound;

  const core = createProviderShareOwnerActivationCore<
    FakeActive,
    OwnerInboundJointGuests,
    FakeService,
    string,
    { id: string },
    { id: string },
    FakeInbound,
    Record<string, unknown>
  >({
    createInbound(live) {
      inbound = {
        live,
        noteCalls: [],
        enforceCalls: [],
        async noteGenerationChange(host, force) {
          inbound.noteCalls.push({ host, force });
          return true;
        },
        async enforceAccessChange(host) {
          inbound.enforceCalls.push(host);
        },
      };
      return inbound;
    },
    createDomain({ wire, inbound: sharedInbound }) {
      const id = `run-${++seq}`;
      opts.beforeCreateDomain?.(id, wire);
      const service = opts.skipWire?.() ? (undefined as unknown as FakeService) : wire({ guests: () => ({} as never) });
      const session = makeSession(id);
      const record = {
        id,
        service,
        attachedHosts: [] as Array<RemoteAgentHost | null>,
        startCalls: 0,
        closeCalls: 0,
        handoverCalls: [] as string[],
        syncAccessCalls: [] as Array<{ force?: boolean } | undefined>,
        syncGenerationCalls: 0,
        delegation: { id: `deleg-${id}` },
        closed: false,
      };
      domains.push(record);

      let cleanupState: OwnerDomainCleanupState = {
        pending: false,
        pendingAccessChange: false,
        pendingGenerationChange: false,
        retryScheduled: false,
        attempts: 0,
        failures: 0,
        lastError: undefined,
      };

      const domain: ProviderShareOwnerDomain<
        FakeActive,
        OwnerInboundJointGuests,
        FakeService,
        string,
        { id: string },
        { id: string },
        FakeInbound
      > = {
        service,
        session: {
          live: () => (record.closed ? null : session),
        },
        inbound: sharedInbound,
        attachRunHost(host) {
          record.attachedHosts.push(host);
        },
        currentDelegation: () => (record.closed || !record.delegation
          ? null
          : {
            signal: new AbortController().signal,
            delegation: record.delegation,
            lease: { id: `lease-${id}` },
            port: {} as never,
          }),
        async syncAccess(options) {
          record.syncAccessCalls.push(options);
          return { ok: true, rotated: false, pending: false, attempts: 1 };
        },
        cleanupState: () => cleanupState,
        async syncGeneration() {
          record.syncGenerationCalls++;
          return true;
        },
        async start() {
          record.startCalls++;
          if (opts.startResult) return opts.startResult(id);
          return true;
        },
        async stop() {
          return true;
        },
        async handover(step) {
          record.handoverCalls.push(step);
          if (opts.handoverResult) return opts.handoverResult(id, step);
          return true;
        },
        async close() {
          record.closeCalls++;
          record.closed = true;
          await service.close();
          const res = opts.closeResult
            ? await opts.closeResult(id)
            : { ok: true, rotated: true, pending: false, attempts: 1 };
          cleanupState = {
            ...cleanupState,
            pending: res.pending,
            attempts: res.attempts,
            failures: res.ok ? cleanupState.failures : cleanupState.failures + 1,
            lastError: res.error,
          };
          return res;
        },
      };
      return domain;
    },
    ...(opts.onServiceStarted ? { onServiceStarted: opts.onServiceStarted } : {}),
  });

  function makeWire(id: string) {
    let active: FakeActive | null = {
      id: `active-${id}`,
      command: {
        lifecycle: { runtimeKey: () => `rk-${id}`, loaded: () => [] },
        owner: { capture: () => () => {} },
      },
      writable: () => true,
      reconciled: () => true,
      check: () => {},
    };
    const service: FakeService = {
      id: `service-${id}`,
      closeCalls: 0,
      current: () => active,
      authority: { capture: () => ({ check: () => {} }) },
      usage: { reader: () => ({ memberTokenSnapshot: () => ({}) as never }) },
      start: async () => true,
      stop: async () => true,
      handover: async () => true,
      async close() {
        service.closeCalls++;
        active = null;
      },
    };
    const wire = (_slots?: Record<string, unknown>) => service;
    const setActive = (next: FakeActive | null) => { active = next; };
    return { wire, service, setActive };
  }

  return { core, domains, inbound: () => inbound, makeWire };
}

test('createProviderShareOwnerActivationCore fails closed before compose, binds single run, forwards runHost & controls, and deduplicates close', async () => {
  const h = makeCoreHarness();
  assert.equal(h.core.active(), null);
  assert.equal(h.inbound().live(), null);
  assert.equal(h.core.currentDelegation(), null);
  await assert.rejects(() => h.core.handover('step-1'), /no active run/);

  const host1 = makeFakeHost('h1');
  const host2 = makeFakeHost('h2');
  h.core.attachRunHost(host1);

  const w1 = h.makeWire('1');
  const run1 = h.core.compose(w1.wire);
  assert.equal(h.domains.length, 1);
  assert.equal(h.core.active()?.service, w1.service);
  assert.equal(h.inbound().live()?.ownerScope, 'cloud:run-1');
  assert.equal(run1.current()?.id, 'active-1');
  assert.deepEqual(h.domains[0]!.attachedHosts, [host1]);

  assert.throws(() => h.core.compose(h.makeWire('dup').wire), /already has an active run/);

  h.core.attachRunHost(host2);
  assert.deepEqual(h.domains[0]!.attachedHosts, [host1, host2]);

  assert.equal(await run1.start(), true);
  assert.equal(h.core.currentDelegation()?.delegation.id, 'deleg-run-1');
  assert.equal((await h.core.syncAccess({ force: true })).ok, true);
  assert.equal(await h.core.syncGeneration(), true);
  assert.equal(await h.core.handover('handover-1'), true);
  assert.deepEqual(h.domains[0]!.handoverCalls, ['handover-1']);

  await Promise.all([run1.close(), run1.close()]);
  await run1.close();
  assert.equal(h.domains[0]!.closeCalls, 1);
  assert.equal(w1.service.closeCalls, 1);
  assert.equal(run1.current(), undefined);
  assert.equal(h.core.active(), null);
  assert.equal(h.inbound().live(), null);
  assert.equal(h.domains[0]!.attachedHosts.at(-1), null);
});

test('createProviderShareOwnerActivationCore rolls back on compose/start failure and allows clean retry, while blocking compose after controller close', async () => {
  let failStage: 'before-wire' | 'after-wire' | 'skip-wire' | 'start-throw' | 'none' = 'before-wire';
  const h = makeCoreHarness({
    beforeCreateDomain: (_id, wire) => {
      if (failStage === 'before-wire') throw new Error('boom before wire');
      if (failStage === 'after-wire') {
        wire();
        throw new Error('boom after wire');
      }
    },
    skipWire: () => failStage === 'skip-wire',
    startResult: async () => {
      if (failStage === 'start-throw') throw new Error('start boom');
      return true;
    },
  });

  const host = makeFakeHost('h-retry');
  h.core.attachRunHost(host);

  assert.throws(() => h.core.compose(h.makeWire('fail-1').wire), /boom before wire/);
  assert.equal(h.core.active(), null);
  assert.equal(h.inbound().live(), null);

  failStage = 'after-wire';
  assert.throws(() => h.core.compose(h.makeWire('fail-2').wire), /boom after wire/);
  assert.equal(h.core.active(), null);
  assert.equal(h.inbound().live(), null);

  failStage = 'skip-wire';
  assert.throws(() => h.core.compose(h.makeWire('fail-3').wire), /did not wire/);
  assert.equal(h.core.active(), null);

  failStage = 'start-throw';
  const wStartFail = h.makeWire('start-fail');
  const runStartFail = h.core.compose(wStartFail.wire);
  await assert.rejects(() => runStartFail.start(), /start boom/);
  assert.equal(h.core.active(), null);
  assert.equal(h.inbound().live(), null);
  assert.equal(runStartFail.current(), undefined);
  assert.equal(wStartFail.service.closeCalls, 1);

  failStage = 'none';
  const wOk = h.makeWire('ok');
  const runOk = h.core.compose(wOk.wire);
  assert.equal(await runOk.start(), true);
  assert.equal(h.core.active()?.service, wOk.service);
  assert.equal(h.inbound().live()?.ownerScope, 'cloud:run-5');

  await Promise.all([h.core.close(), runOk.close(), h.core.close()]);
  assert.equal(wOk.service.closeCalls, 1);
  assert.equal(h.core.active(), null);
  assert.equal(h.inbound().live(), null);
  assert.throws(() => h.core.compose(h.makeWire('after-close').wire), /closed/);
});

test('createProviderShareOwnerActivationCore retries close after transient cleanup pending and detaches stale domain on re-compose', async () => {
  let closeAttempts = 0;
  const h = makeCoreHarness({
    closeResult: async () => {
      closeAttempts++;
      if (closeAttempts === 1) {
        return { ok: false, rotated: false, pending: true, attempts: 1, error: new Error('transient') };
      }
      return { ok: true, rotated: true, pending: false, attempts: 2 };
    },
  });

  const host = makeFakeHost('h-transient');
  h.core.attachRunHost(host);

  const w1 = h.makeWire('t1');
  const run1 = h.core.compose(w1.wire);
  assert.equal(await run1.start(), true);

  await run1.close();
  assert.equal(h.domains[0]!.closeCalls, 1);
  assert.equal(h.domains[0]!.attachedHosts.at(-1), host, 'host stays attached for cleanup retry while pending');
  assert.equal(h.core.active(), null);
  assert.equal(h.core.cleanupState().pending, true);
  assert.equal(h.core.cleanupState().attempts, 1);

  assert.throws(() => h.core.compose(() => { throw new Error('re-compose failed before wire'); }), /re-compose failed/);
  assert.equal(h.domains[0]!.attachedHosts.at(-1), host, 'failed re-compose must not detach pending retired domain runHost');

  const w2 = h.makeWire('t2');
  const run2 = h.core.compose(w2.wire);
  assert.equal(h.domains[0]!.attachedHosts.at(-1), null, 're-compose detaches prior retired domain runHost');
  assert.deepEqual(h.domains[1]!.attachedHosts, [host]);
  assert.equal(await run2.start(), true);

  await run1.close();
  assert.equal(h.domains[0]!.closeCalls, 2);
  await h.core.close();
  assert.equal(h.domains[1]!.closeCalls, 1);
  assert.equal(h.core.active(), null);

  const preClose = makeCoreHarness();
  preClose.core.attachRunHost(makeFakeHost('h-pre'));
  await Promise.all([preClose.core.close(), preClose.core.close()]);
  assert.equal(preClose.inbound().noteCalls.length, 1);

  const startGate = Promise.withResolvers<boolean>();
  const startEntered = Promise.withResolvers<void>();
  const race = makeCoreHarness({
    startResult: async () => {
      startEntered.resolve();
      return startGate.promise;
    },
  });
  const wRace = race.makeWire('race');
  const runRace = race.core.compose(wRace.wire);
  const startTask = runRace.start();
  await startEntered.promise;
  const closeTask = race.core.close();
  startGate.resolve(true);
  await assert.rejects(() => startTask, (err: { code?: string }) => err?.code === 'PRECONDITION_FAILED');
  await closeTask;
  assert.equal(wRace.service.closeCalls, 1);
  assert.equal(race.core.active(), null);
});

test('createProviderShareOwnerActivationCore invokes onServiceStarted once on start and once on confirmed handover, never on duplicate start, failed start, rejected handover, or concurrent close', async () => {
  const startedServices: string[] = [];
  let shouldFailStart = true;
  let handoverAllow = true;
  let handoverGate: PromiseWithResolvers<boolean> | null = null;
  let handoverEntered: PromiseWithResolvers<void> | null = null;

  const h = makeCoreHarness({
    startResult: async () => {
      if (shouldFailStart) throw new Error('start failed');
      return true;
    },
    handoverResult: async () => {
      if (handoverGate) {
        handoverEntered?.resolve();
        return handoverGate.promise;
      }
      return handoverAllow;
    },
    onServiceStarted(service) {
      startedServices.push(service.id);
    },
  });

  const wFail = h.makeWire('fail');
  const runFail = h.core.compose(wFail.wire);
  assert.deepEqual(startedServices, []);
  await assert.rejects(() => runFail.start(), /start failed/);
  assert.deepEqual(startedServices, []);

  shouldFailStart = false;
  const w1 = h.makeWire('ok');
  const run1 = h.core.compose(w1.wire);
  assert.deepEqual(startedServices, []);
  assert.equal(await run1.start(), true);
  assert.deepEqual(startedServices, ['service-ok']);
  assert.equal(await run1.start(), true);
  assert.deepEqual(startedServices, ['service-ok']);

  handoverAllow = false;
  assert.equal(await h.core.handover('reject'), false);
  assert.deepEqual(startedServices, ['service-ok']);

  handoverAllow = true;
  assert.equal(await h.core.handover('accept'), true);
  assert.deepEqual(startedServices, ['service-ok', 'service-ok']);

  const swapStarted: string[] = [];
  let swapReplacement = true;
  let setSwapActive: ((next: FakeActive | null) => void) | null = null;
  const hSwap = makeCoreHarness({
    startResult: async () => {
      if (shouldFailStart) {
        setSwapActive?.(null);
      }
      return false;
    },
    handoverResult: async () => {
      if (swapReplacement) {
        setSwapActive?.({
          id: 'active-swap-next',
          command: {
            lifecycle: { runtimeKey: () => 'rk-swap-next', loaded: () => [] },
            owner: { capture: () => () => {} },
          },
          writable: () => true,
          reconciled: () => false,
          check: () => {},
        });
        return false;
      }
      setSwapActive?.(null);
      return false;
    },
    onServiceStarted(service) {
      swapStarted.push(service.id);
    },
  });

  shouldFailStart = true;
  const wEmpty = hSwap.makeWire('empty-start');
  setSwapActive = wEmpty.setActive;
  const runEmpty = hSwap.core.compose(wEmpty.wire);
  assert.equal(await runEmpty.start(), false);
  assert.deepEqual([...swapStarted], []);
  await runEmpty.close();

  shouldFailStart = false;
  const wSwap = hSwap.makeWire('swap');
  setSwapActive = wSwap.setActive;
  const runSwap = hSwap.core.compose(wSwap.wire);
  assert.equal(await runSwap.start(), false);
  assert.deepEqual([...swapStarted], ['service-swap']);

  swapReplacement = true;
  assert.equal(await hSwap.core.handover('offline-handover'), false);
  assert.deepEqual([...swapStarted], ['service-swap', 'service-swap']);

  swapReplacement = false;
  assert.equal(await hSwap.core.handover('drained-reject'), false);
  assert.deepEqual([...swapStarted], ['service-swap', 'service-swap']);
  await hSwap.core.close();

  handoverGate = Promise.withResolvers<boolean>();
  handoverEntered = Promise.withResolvers<void>();
  const raceHandover = h.core.handover('race-close');
  await handoverEntered.promise;
  const closing = h.core.close();
  handoverGate.resolve(true);
  assert.equal(await raceHandover, true);
  await closing;
  assert.deepEqual([...startedServices], ['service-ok', 'service-ok']);
});

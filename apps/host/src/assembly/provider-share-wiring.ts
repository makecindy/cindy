import type { ProviderShareAccessPort } from '../../../desktop/src/main/device-link/dispatch.js';
import {
  createShareRecoveryRetry,
  type ShareRecoveryRetryOptions,
} from '../agent/wave4/providerShareRecoveryRetryCore.js';
import type { ShareGuestGateView } from '../agent/wave4/providerShareGuestAdmissionCore.js';
import type { ShareMemberEffects } from '../agent/wave4/providerShareMembershipCore.js';
import type { RemoteAgentHostDeps } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { ProviderShareOwned } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ShareUsageLedgerWriter, ShareUsageWriteView } from '../agent/wave4/providerShareUsageLedgerCore.js';
import type { ShareVaultRoster } from '../agent/wave4/providerShareVaultLinkedCore.js';
import type { DomainAdmissionLease } from './domain-admission.js';
import { captureDomainAdmission } from './domain-admission.js';
import { createHostShareVault, type HostShareVaultSources } from './provider-share-vault.js';
import { createHostShareUsageLedger, type HostShareUsageLedger } from './provider-share-usage.js';

type Check = () => void;
type Capture = ShareUsageWriteView['capture'];
type Authority = {
  receiptScoped: boolean;
  capture(caller?: Check): ReturnType<Capture>;
  invalidate(): void;
  close(): void;
};

export interface AccountGrant {
  authority: Authority;
  writes(writer: Pick<ShareUsageLedgerWriter, 'transact'>): Pick<ShareUsageLedgerWriter, 'transact'>;
}

type Round = { signal: AbortSignal; assertCurrent(): void };
type Transfer = {
  confirmRetired(round: Round): boolean | Promise<boolean>;
  deadline?: Promise<unknown>;
};

export interface ServiceWriter extends ShareUsageLedgerWriter {
  usageFile: string;
  openView(): ShareUsageWriteView;
  handover(input: Transfer): Promise<'handed' | 'refused'>;
  close(): Promise<unknown>;
}

type Raw = {
  sequence: number;
  revision: number;
  key: string;
  complete(): readonly ProviderShareOwned[] | null;
};

type ServiceCommand = {
  start(): Promise<void>;
  stop(): Promise<void>;
  lifecycle: {
    rawOwned(): Raw | null;
    listSource(shareId: string): 'legacy' | 'agent-net' | 'unknown';
    runtimeKey(): string | null;
    refresh(reason: string): Promise<void>;
    complete(): readonly ProviderShareOwned[] | null;
    guestAccess: ShareVaultRoster['guestAccess'];
    onRuntimeChanged(listener: Check): Check;
    onMembersChanged?(listener: (members: readonly unknown[] | null) => void): Check;
  };
  reconnect: { open(): boolean };
};

type Standby = {
  ready(): boolean;
  connected(): Promise<boolean>;
  disconnected(): void;
  refresh(): Promise<boolean>;
  halt(): void;
  close(): void;
};

type Vault = ReturnType<typeof createHostShareVault>;
type VaultInputs = Pick<HostShareVaultSources, 'linkedSharesFile'> & {
  routes: Omit<HostShareVaultSources['routes'], 'captureRead'>;
  linked: Omit<HostShareVaultSources['linked'], 'roster' | 'authorizeGuest'>;
  codec(): NonNullable<ReturnType<HostShareVaultSources['current']>>['codec'];
};

export type ConnectedGuests = ShareGuestGateView & { refresh(reason?: string): Promise<void>; lastReadFinished(): number };

export interface BoundGuests {
  lifecycle: { effects: ShareMemberEffects };
  admission: { view: ShareGuestGateView; readonly access?: ProviderShareAccessPort; state(): { phase: string }; recover(): Promise<void> };
  guest: Required<Pick<RemoteAgentHostDeps, 'providerAccess' | 'bindGuestProviderRoute' | 'captureGuestExecution' | 'reshare'>>;
  bind(gate: { lifecycle: ConnectedGuests; open(): boolean; readSequence(): number }): void;
  settled(): Promise<void>;
  close(): void;
}

type GuestBinding = {
  usage: HostShareUsageLedger;
  scope(): { key: string; ownerScope: string; ownerDeviceId: string } | null;
  captureWritable(): Check;
  reconcileLinked: ShareMemberEffects['reconcileLinked'];
  handover: { generation(): number; pending(): boolean; settle(check: Check): Promise<void> };
};

export interface ShareAssemblyInputs<W extends ServiceWriter, G extends AccountGrant, P> {
  guests?(attribution: P, binding: GuestBinding): BoundGuests;
  admission(): DomainAdmissionLease | null;
  writer(input: { authority: Authority; admission(): DomainAdmissionLease | null; userDataDir: string }): W;
  attribution(input: { writer: W; usage: HostShareUsageLedger; grant: G }): P;
  vault: VaultInputs;
  standby?(input: {
    writer: NoInfer<W>; vault: Vault; check: Check; capture(): Check;
    owner: string; device: string; signal: AbortSignal;
  }): Standby;
  recovery?: Pick<ShareRecoveryRetryOptions, 'timers' | 'delaysMs' | 'maxSignalRetries'>;
  ready?(): void;
}

interface ServiceInputs<W extends ServiceWriter, G extends AccountGrant, P, C extends ServiceCommand>
  extends ShareAssemblyInputs<W, G, P> {
  profile: string;
  stamp(): HostIpcOwnerStamp;
  ownerScope(): string;
  captureRead(): Check;
  device(): string | null | undefined;
  online(): boolean;
  held(): boolean;
  subscribe(listener: Check): Check;
  boundary(listener: Check): Check;
  sequence(): number;
  grant(epoch: () => string | null): G;
  command(input: {
    guests?: BoundGuests;
    connect(view: ConnectedGuests): void;
    writer: W; refresh(): Promise<boolean>; recoverAfterAbort(): Promise<boolean>; instance: number; usage: HostShareUsageLedger; authority: G['authority']; vault: Vault;
    reconcile: Vault['reconcileLinked']; attribution: P; check: Check;
  }): C;
}

function unavailable(): never {
  throw new Error('Share service unavailable');
}

export function assembleShareService<W extends ServiceWriter, G extends AccountGrant, P, C extends ServiceCommand>(
  deps: ServiceInputs<W, G, P, C>,
) {
  const stamp = { ...deps.stamp() };
  const device = deps.device();
  if (!stamp.dataOwnerId || !device) unavailable();
  const admission = deps.admission();
  const profileCheck = captureDomainAdmission(deps.profile, admission);
  let closed = false;
  function sameAccount() {
    const now = deps.stamp();
    return !closed && stamp.dataOwnerId === now.dataOwnerId && stamp.ownerGeneration === now.ownerGeneration
      && deps.device() === device && admission === deps.admission();
  }
  function checkAccount() {
    if (!sameAccount()) unavailable();
    profileCheck();
  }
  let active: ReturnType<typeof open> | undefined;
  let number = 0;
  const epoch = (): string | null => {
    if (!active || !active.writable()) return null;
    return active.command.lifecycle.runtimeKey();
  };
  const grant = deps.grant(epoch);
  const writer = deps.writer({
    userDataDir: deps.profile, authority: grant.authority,
    admission: () => sameAccount() ? admission : null,
  });
  const usage = createHostShareUsageLedger({ writer, epoch });
  const attribution = deps.attribution({ writer, usage, grant });

  const live = () => active ?? unavailable();
  let connected: ConnectedGuests | undefined;
  const gate = () => active && connected ? connected : unavailable();
  const guests = deps.guests?.(attribution, {
    usage,
    scope() {
      const key = epoch();
      return key && device ? { key, ownerScope: deps.ownerScope(), ownerDeviceId: device } : null;
    },
    captureWritable() {
      const current = live();
      const permit = grant.authority.capture();
      return () => { current.check(); permit.check(); };
    },
    reconcileLinked: (rows, check) => live().vault.reconcileLinked(rows, check),
    handover: {
      generation: () => writer.state().generation,
      pending: () => !active || active.vault.awaitingRoster(),
      settle: check => live().settle(check),
    },
  });
  guests?.bind({
    readSequence: deps.sequence, open: () => active?.reconciled() === true,
    lifecycle: {
      guestAccess: peer => gate().guestAccess(peer),
      captureGuest: peer => gate().captureGuest(peer),
      captureExecutionGuest: peer => gate().captureExecutionGuest(peer),
      accessStamp: () => gate().accessStamp(), loaded: () => gate().loaded(), complete: () => gate().complete(),
      refresh: reason => gate().refresh(reason), lastReadFinished: () => gate().lastReadFinished(),
    },
  });

  function open() {
    checkAccount();
    const id = ++number;
    const generation = writer.state().generation;
    const controller = new AbortController();
    const identity = Object.freeze({
      owner: stamp.dataOwnerId ?? unavailable(), ownerGeneration: stamp.ownerGeneration, device: device ?? unavailable(),
      codec: deps.vault.codec(), signal: controller.signal,
    });
    const current = () => sameAccount() && !controller.signal.aborted && deps.vault.codec() === identity.codec ? identity : null;
    let ready: Raw | null = null;
    let settle: ((check: Check) => Promise<void>) | undefined;
    let revision = 0;
    let last: { raw: Raw; value: ShareVaultRoster } | undefined;
    let command: C;
    function alive() {
      try {
        checkAccount();
        const state = writer.state();
        return number === id && !!current() && state.phase === 'open' && state.generation === generation;
      } catch { return false; }
    }
    function writable() {
      try {
        return alive() && !deps.held();
      } catch { return false; }
    }
    function check() {
      if (!writable()) unavailable();
      grant.authority.capture().check();
    }
    function roster(): ShareVaultRoster | null {
      const raw = command.lifecycle.rawOwned();
      if (!raw) return null;
      if (last && raw.sequence === last.raw.sequence && raw.revision === last.raw.revision && raw.key === last.raw.key) return last.value;
      const value = Object.freeze({
        epoch: identity, complete: raw.complete, guestAccess: command.lifecycle.guestAccess,
        check() {
          check();
          if (!raw.complete()) unavailable();
        },
      });
      last = { raw, value };
      return value;
    }
    function reconciled() {
      check();
      return !!ready && ready.key === command.lifecycle.runtimeKey() && !vault.awaitingRoster()
        && command.reconnect.open() && !!command.lifecycle.complete() && !!command.lifecycle.rawOwned()?.complete();
    }
    const vault = createHostShareVault({
      ...deps.vault, routes: { ...deps.vault.routes, captureRead: deps.captureRead }, current, writer, profile: deps.profile, profileAdmission: deps.admission,
      linked: {
        ...deps.vault.linked, roster,
        authorizeGuest(controller) {
          if (!guests || !reconciled()) unavailable();
          const guest = guests.admission.view.captureGuest(controller);
          const permit = grant.authority.capture();
          return {
            check() { check(); permit.check(); guest.assertCurrent(); },
            receipt() { permit.receipt(); guest.assertCurrent(); },
          };
        },
      },
    });
    try {
      command = deps.command({ writer, refresh, recoverAfterAbort, guests, connect(view) { connected = view; }, instance: id, usage, authority: grant.authority, vault, reconcile: vault.reconcileLinked, attribution, check });
    } catch (error) {
      vault.retire();
      throw error;
    }
    let standby: Standby | undefined;
    try {
      standby = deps.standby?.({
        writer, vault, check, owner: identity.owner, device: identity.device, signal: controller.signal,
        capture: () => grant.authority.capture(check).check,
      });
    } catch (error) {
      controller.abort();
      vault.retire();
      void command.stop().catch(() => undefined);
      throw error;
    }
    let pending = Promise.resolve(false);
    let started = false;
    let refreshing: { token: number; key: string | null } | undefined;
    const retry = createShareRecoveryRetry({
      ...deps.recovery,
      canRetry: () => started && !controller.signal.aborted && sameAccount() && !deps.held() && deps.online() && writable(),
      run: () => scheduleRefresh(command.lifecycle.runtimeKey(), true),
    });
    function invalidate() {
      revision++;
      ready = null;
      refreshing = undefined;
    }
    function scheduleRefresh(initialKey: string | null, fromRetry = false) {
      if (!fromRetry) retry.begin();
      invalidate();
      const token = revision;
      const target = { token, key: initialKey };
      refreshing = target;
      const verify = () => {
        check();
        if (token !== revision || !deps.online()) unavailable();
      };
      const run = async () => {
        verify();
        const mark = deps.sequence();
        await command.lifecycle.refresh('management');
        verify();
        let raw = command.lifecycle.rawOwned();
        if (raw && raw.sequence <= mark) {
          await command.lifecycle.refresh('management');
          verify();
          raw = command.lifecycle.rawOwned();
        }
        if (!raw || raw.sequence <= mark || !command.lifecycle.complete()) unavailable();
        const rows = raw.complete() ?? unavailable();
        await vault.withRoutes(verify, async ports => {
          const routes = ports.agentNet;
          for (const row of rows) {
            const source = command.lifecycle.listSource(row.shareId);
            const host = routes.route(row.shareId);
            if (source === 'legacy') {
              if (host || !routes.allowsLegacy()) unavailable();
            } else if (source !== 'agent-net' || !host || host.hostDeviceId !== row.hostDeviceId) unavailable();
            const matches = (kind: 'members' | 'requests' | 'invitations', key: string) => {
              const alias = routes.alias(kind, key);
              if (host ? alias?.resourceId !== row.shareId : alias !== null) unavailable();
            };
            for (const member of row.members) matches('members', member.memberId);
            for (const request of row.requests) {
              matches('requests', request.requestId);
              if (request.linkId) matches('invitations', request.linkId);
            }
            for (const link of row.links ?? []) if (link.linkId) matches('invitations', link.linkId);
          }
          ports.check();
        });
        verify();
        if (!raw.complete()) unavailable();
        if (!vault.awaitingRoster()) {
          await vault.reconcileLinked(new Map(rows.map(row => [row.shareId, new Set(row.members.map(m => m.memberId))])), verify);
        }
        verify();
        if (!raw.complete()) unavailable();
        return { raw, snapshot: roster() ?? unavailable() };
      };
      pending = pending.then(async () => {
        if (token !== revision || deps.held() || !deps.online()) unavailable();
        if (!command.lifecycle.runtimeKey()) await command.lifecycle.refresh('boundary');
        const opened = command.lifecycle.runtimeKey();
        if (!opened || (target.key !== null && target.key !== opened)) unavailable();
        target.key = opened;
        verify();
        await standby?.refresh();
        verify();
        settle = async guard => {
          let next: Raw | undefined;
          await vault.refreshAfterHandover(async () => {
            const read = await run();
            next = read.raw;
            return read.snapshot;
          }, () => { verify(); guard(); });
          verify();
          if (!next?.complete()) unavailable();
          ready = next;
        };
        try {
          if (!vault.awaitingRoster()) {
            const next = (await run()).raw;
            verify();
            ready = next;
          } else if (!guests) await settle(verify);
          verify();
          await guests?.admission.recover();
          verify();
          const ok = reconciled();
          if (!ok && token === revision) ready = null;
          return ok;
        } finally { settle = undefined; }
      }).catch(() => {
        if (token === revision) ready = null;
        return false;
      }).then(ok => {
        if (token !== revision) return ok;
        if (ok) {
          retry.succeeded();
          deps.ready?.();
        }
        else if (!fromRetry) retry.failed();
        return ok;
      }).finally(() => {
        if (refreshing === target) refreshing = undefined;
      });
      return pending;
    }
    function refresh() {
      return scheduleRefresh(null);
    }
    function recoverAfterAbort() {
      const at = revision;
      return pending.then(ok => {
        if (controller.signal.aborted || revision !== at || !deps.online() || deps.held() || !writable()) return false;
        try {
          if (ok && reconciled() && (!guests || guests.admission.state().phase === 'ready')) return true;
        } catch {}
        return refresh();
      });
    }
    const relay = deps.subscribe(() => {
      invalidate();
      if (!deps.online()) {
        retry.cancel();
        standby?.disconnected();
      } else {
        void standby?.connected().catch(() => false);
        void refresh();
      }
    });
    const boundary = deps.boundary(() => {
      invalidate();
      retry.cancel();
      standby?.halt();
      if (sameAccount() && !deps.held()) void refresh();
    });
    const runtimeChanged = command.lifecycle.onRuntimeChanged(() => {
      if (controller.signal.aborted) return;
      const key = command.lifecycle.runtimeKey();
      if (!key) {
        if (refreshing && refreshing.token === revision && refreshing.key === null) return;
        invalidate();
        retry.cancel();
        return;
      }
      if (refreshing && refreshing.token === revision) {
        if (refreshing.key === key) return;
        if (refreshing.key === null) {
          refreshing.key = key;
          return;
        }
      }
      if (ready && ready.key === key) return;
      invalidate();
      retry.cancel();
      if (started && sameAccount() && !deps.held() && deps.online() && writable()) void scheduleRefresh(key);
    });
    const membersChanged = command.lifecycle.onMembersChanged?.(members => {
      if (controller.signal.aborted || !members) return;
      retry.signal();
    });
    let stopping: Promise<void> | undefined;
    function halt() {
      invalidate();
      retry.cancel();
      standby?.halt();
    }
    function drain() {
      if (stopping) return stopping;
      halt();
      retry.stop();
      relay();
      boundary();
      runtimeChanged();
      membersChanged?.();
      standby?.close();
      controller.abort();
      vault.retire();
      stopping = Promise.all([command.stop(), pending]).then(() => undefined);
      return stopping;
    }
    return {
      command, vault, refresh, halt, drain, alive, writable, standby, check,
      settle: (guard: Check): Promise<void> => (settle ?? unavailable())(guard),
      settled: () => pending,
      async start() {
        await command.start();
        if (controller.signal.aborted || writer.state().generation !== generation) return false;
        if (deps.online()) await standby?.connected();
        if (controller.signal.aborted || writer.state().generation !== generation) return false;
        started = true;
        return refresh();
      },
      reconciled() {
        try { return reconciled(); } catch { return false; }
      },
      reachable() {
        try { check(); return deps.online(); } catch { return false; }
      },
      guest() {
        if (!guests || !reconciled() || guests.admission.state().phase !== 'ready') unavailable();
        return guests.guest;
      },
    };
  }

  let transition: Promise<boolean> | undefined;
  function start() {
    checkAccount();
    if (transition || active || writer.state().phase !== 'open') unavailable();
    active = open();
    return active.start();
  }
  async function drain() {
    const previous = active;
    await previous?.drain();
    if (active === previous) { active = undefined; connected = undefined; }
    guests?.admission.state();
    await guests?.settled();
  }
  function stop() {
    if (transition || closed) unavailable();
    const task = drain().then(() => true).finally(() => { transition = undefined; });
    transition = task;
    return task;
  }
  function handover(step: Transfer) {
    checkAccount();
    if (transition) unavailable();
    active?.halt();
    const task = writer.handover({
      deadline: step.deadline,
      async confirmRetired(round) {
        await drain();
        round.assertCurrent();
        return step.confirmRetired(round);
      },
    }).then(async result => {
      if (result !== 'handed' || closed) return false;
      active = open();
      return active.start();
    }).finally(() => { transition = undefined; });
    transition = task;
    return task;
  }
  let ending: Promise<void> | undefined;
  function close() {
    if (ending) return ending;
    closed = true;
    unsubscribe();
    guests?.close();
    grant.authority.close();
    active?.halt();
    ending = writer.close().then(drain);
    return ending;
  }
  const unsubscribe = deps.boundary(() => {
    if (!sameAccount()) void close();
  });
  return {
    start, close, writer, usage, attribution, guests, authority: grant.authority,
    handover, stop,
    current: () => active,
  };
}

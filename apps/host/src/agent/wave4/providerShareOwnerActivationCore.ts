import type { RemoteAgentHost } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type {
  OwnerDomainCleanupResult,
  OwnerDomainCleanupState,
  OwnerDomainDelegationHandle,
  OwnerDomainInboundControl,
  OwnerDomainService,
  ProviderShareOwnerDomain,
} from './providerShareOwnerDomainCore.js';
import type {
  OwnerInboundJointActiveSession,
  OwnerInboundJointGuests,
  OwnerInboundJointSession,
} from './providerShareOwnerInboundJointCore.js';

export const PROVIDER_SHARE_OWNER_ACTIVATION_CORE_NOTES = {
  role: '把分享域统一启动入口的 owner.compose(wire) 接到属主接收域（createHostShareOwnerDomain）与设备链路可复用入站端口，复用同一份分享服务、同一份来宾运行时与单一 B6 用量写者。',
  lifecycle: '单次 compose 只允许接一次活跃 run；构造或 start 失败时立刻清空活跃引用并回收，不阻断调用方随新链路重试 open；close 与 retire 并发或重复调用去重为单次排空，且在强清完成后才解绑 runHost。',
  deviceLink: '对外只暴露一份稳定的入站端口（由单一 inbound 实例按 live() 动态读取当前活跃 composed 属主域）：未启动、启动失败、换号退役或关闭后自动 fail-closed，普通非分享同账号对端不受影响。',
} as const;

export interface ActivationShareServiceRun<TActive = unknown> {
  current(): TActive | undefined;
  start(): Promise<boolean>;
  close(): Promise<void>;
}

export interface ProviderShareOwnerActivationCoreDeps<
  TActive extends OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests,
  TService extends OwnerDomainService<TActive, TGuests, THandoverStep>,
  THandoverStep,
  TDelegation,
  TLease,
  TInbound extends OwnerDomainInboundControl,
  TSlots,
> {
  createInbound(live: () => OwnerInboundJointSession | null): TInbound;
  createDomain(input: {
    readonly wire: (slots?: TSlots) => TService;
    readonly inbound: TInbound;
  }): ProviderShareOwnerDomain<TActive, TGuests, TService, THandoverStep, TDelegation, TLease, TInbound>;
  onServiceStarted?(service: TService): void;
}

const IDLE_CLEANUP_STATE: OwnerDomainCleanupState = Object.freeze({
  pending: false,
  pendingAccessChange: false,
  pendingGenerationChange: false,
  retryScheduled: false,
  attempts: 0,
  failures: 0,
  lastError: undefined,
});

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createProviderShareOwnerActivationCore<
  TActive extends OwnerInboundJointActiveSession,
  TGuests extends OwnerInboundJointGuests,
  TService extends OwnerDomainService<TActive, TGuests, THandoverStep>,
  THandoverStep,
  TDelegation,
  TLease,
  TInbound extends OwnerDomainInboundControl,
  TSlots,
>(
  deps: ProviderShareOwnerActivationCoreDeps<
    TActive,
    TGuests,
    TService,
    THandoverStep,
    TDelegation,
    TLease,
    TInbound,
    TSlots
  >,
) {
  type Domain = ProviderShareOwnerDomain<TActive, TGuests, TService, THandoverStep, TDelegation, TLease, TInbound>;

  interface ActiveRun {
    readonly domain: Domain;
    isClosed(): boolean;
    isClosing(): boolean;
    isCloseDone(): boolean;
    closeRun(): Promise<void>;
  }

  let controllerClosed = false;
  let activeRun: ActiveRun | null = null;
  let lastRun: ActiveRun | null = null;
  let attachedRunHost: RemoteAgentHost | null = null;
  let controllerCloseTask: Promise<void> | null = null;

  const inbound = deps.createInbound(() => {
    if (controllerClosed || !activeRun || activeRun.isClosed()) return null;
    return activeRun.domain.session.live();
  });

  function compose(wire: (slots?: TSlots) => TService): ActivationShareServiceRun<TActive> {
    if (controllerClosed) {
      unavailable('Provider share owner activation is closed');
    }
    if (activeRun && !activeRun.isClosed()) {
      unavailable('Provider share owner activation already has an active run');
    }
    if (lastRun?.isClosing()) {
      unavailable('Provider share owner activation previous run is still closing');
    }

    let wiredCount = 0;
    const guardedWire = (slots?: TSlots): TService => {
      if (wiredCount > 0) {
        unavailable('Provider share owner activation wire can only be called once');
      }
      wiredCount++;
      return wire(slots);
    };

    const domain = deps.createDomain({ wire: guardedWire, inbound });
    if (wiredCount !== 1) {
      unavailable('Provider share owner activation did not wire the share service');
    }

    let runClosed = false;
    let closeDone = false;
    let startNotified = false;
    let inFlightClose: Promise<void> | null = null;

    function closeRun(): Promise<void> {
      runClosed = true;
      if (activeRun === run) activeRun = null;
      if (closeDone) return Promise.resolve();
      if (inFlightClose) return inFlightClose;
      let task!: Promise<void>;
      task = (async () => {
        try {
          const result = await domain.close();
          if (result.ok && !result.pending) {
            closeDone = true;
          }
        } finally {
          if (closeDone || !attachedRunHost) {
            domain.attachRunHost(null);
          }
          if (inFlightClose === task) inFlightClose = null;
        }
      })();
      inFlightClose = task;
      return task;
    }

    const run: ActiveRun = {
      domain,
      isClosed: () => runClosed || controllerClosed,
      isClosing: () => inFlightClose !== null,
      isCloseDone: () => closeDone,
      closeRun,
    };

    if (lastRun) {
      lastRun.domain.attachRunHost(null);
    }
    activeRun = run;
    lastRun = run;
    if (attachedRunHost) {
      domain.attachRunHost(attachedRunHost);
    }

    return {
      current() {
        if (runClosed || controllerClosed || activeRun !== run) return undefined;
        return domain.service.current() ?? undefined;
      },
      async start() {
        if (runClosed || controllerClosed || activeRun !== run) {
          unavailable('Provider share owner activation run is no longer active');
        }
        try {
          const reconciled = await domain.start();
          if (runClosed || controllerClosed || activeRun !== run) {
            await closeRun().catch(() => undefined);
            unavailable('Provider share owner activation run is no longer active');
          }
          if (!startNotified && domain.service.current() != null) {
            startNotified = true;
            deps.onServiceStarted?.(domain.service);
          }
          return reconciled;
        } catch (error) {
          await closeRun().catch(() => undefined);
          throw error;
        }
      },
      close: closeRun,
    };
  }

  function attachRunHost(host: RemoteAgentHost | null): void {
    attachedRunHost = host;
    if (activeRun && !activeRun.isClosed()) {
      activeRun.domain.attachRunHost(host);
    } else if (lastRun && !lastRun.isCloseDone()) {
      lastRun.domain.attachRunHost(host);
    }
  }

  function active(): Domain | null {
    if (controllerClosed || !activeRun || activeRun.isClosed()) return null;
    return activeRun.domain;
  }

  function currentDelegation(): OwnerDomainDelegationHandle<TDelegation, TLease> | null {
    return active()?.currentDelegation() ?? null;
  }

  async function syncAccess(options?: { readonly force?: boolean }): Promise<OwnerDomainCleanupResult> {
    const current = active();
    if (current) return current.syncAccess(options);
    if (!attachedRunHost) {
      return { ok: true, rotated: false, pending: false, attempts: 0 };
    }
    const rotated = await inbound.noteGenerationChange(attachedRunHost, options?.force === true ? true : undefined);
    if (!rotated) {
      await inbound.enforceAccessChange(attachedRunHost);
    }
    return { ok: true, rotated, pending: false, attempts: 1 };
  }

  async function syncGeneration(): Promise<boolean> {
    const current = active();
    if (current) return current.syncGeneration();
    if (!attachedRunHost) return false;
    return inbound.noteGenerationChange(attachedRunHost, false);
  }

  function cleanupState(): OwnerDomainCleanupState {
    return (activeRun ?? lastRun)?.domain.cleanupState() ?? IDLE_CLEANUP_STATE;
  }

  async function handover(step: THandoverStep): Promise<boolean> {
    const current = active();
    if (!current) {
      throw new Error('Provider share owner activation has no active run for handover');
    }
    const previousActive = current.service.current() ?? null;
    const handedOver = await current.handover(step);
    const nextActive = current.service.current() ?? null;
    if (active() === current && nextActive !== null && (handedOver || nextActive !== previousActive)) {
      deps.onServiceStarted?.(current.service);
    }
    return handedOver;
  }

  function close(): Promise<void> {
    controllerClosed = true;
    if (controllerCloseTask) return controllerCloseTask;
    const target = activeRun ?? lastRun;
    activeRun = null;
    if (!target) {
      if (!attachedRunHost) return Promise.resolve();
      const host = attachedRunHost;
      let task!: Promise<void>;
      task = (async () => {
        try {
          await inbound.noteGenerationChange(host, true);
          if (attachedRunHost === host) attachedRunHost = null;
        } finally {
          if (controllerCloseTask === task) controllerCloseTask = null;
        }
      })();
      controllerCloseTask = task;
      return task;
    }
    let task!: Promise<void>;
    task = (async () => {
      try {
        await target.closeRun();
        if (target.isCloseDone()) attachedRunHost = null;
      } finally {
        if (controllerCloseTask === task) controllerCloseTask = null;
      }
    })();
    controllerCloseTask = task;
    return task;
  }

  return {
    compose,
    inbound,
    attachRunHost,
    active,
    currentDelegation,
    syncAccess,
    syncGeneration,
    cleanupState,
    handover,
    close,
  };
}

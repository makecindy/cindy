import type { KeyObject } from 'node:crypto';
import { readImRuntimePorts } from '../../../desktop/src/main/im/shared/runtimePorts.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createImRegionalOffer } from '../agent/wave4/imRegionalOffer.js';
import {
  createRegionalWindowAttach,
  isRegionalWindowKeySource,
  type RegionalWindowKeySource,
} from '../agent/wave4/imRegionalWindowAttachCore.js';
import type { ImRegionalRuntimePorts } from '../agent/wave4/imRegionalRuntimeCore.js';
import type { createEventHub } from '../events.mjs';
import type { createHostConfirmations } from '../host-confirmations.js';
import { hostOutbound } from '../outbound.mjs';
import type { HostAssemblyContext } from './context.js';
import { createImRegionalMount, type ImRegionalOwnerAttachment } from './im-regional-mount.js';
import type { ImRegionalAssemblyOffer } from './im-regional.js';

type OfferInputs = Parameters<typeof createImRegionalOffer>[0];
type BaseOffer = NonNullable<ReturnType<typeof createImRegionalOffer>>;
type Confirmations = Pick<
  ReturnType<typeof createHostConfirmations>,
  'captureDocument' | 'sendToDocument'
> & Partial<Pick<ReturnType<typeof createHostConfirmations>, 'canSendToDocument'>>;

export interface HostImRegionalProductionPorts {
  readonly instanceId: string;
  readonly profileDir: string;
  readonly version: string;
  readonly isPackaged: boolean;
  readonly outboundFetch: OfferInputs['outboundFetch'];
  readonly policy?: OfferInputs['policy'];
  readonly eventHub: Pick<ReturnType<typeof createEventHub>, 'publish'>;
  readonly log: { warn(message: string): void };
  admission: ImRegionalRuntimePorts['admission'];
  realm: ImRegionalRuntimePorts['realm'];
  holdGeneration: ImRegionalRuntimePorts['holdGeneration'];
  assertWritable: ImRegionalRuntimePorts['assertWritable'];
  publicKey(): KeyObject | undefined;
  telegram(): OfferInputs['telegram'];
  subscribeOwnerStop?: (listener: () => void) => () => void;
  onTeammatesReady?(): void;
  offerPatch?(offer: BaseOffer): Partial<ImRegionalAssemblyOffer>;
}

export interface HostImRegionalOwnerStartInput {
  credentials: ImRegionalRuntimePorts['credentials'];
  current(): boolean;
  confirmations: Confirmations | null;
  publicKey?: KeyObject;
}

export type HostImRegionalProduction = ReturnType<typeof createHostImRegionalProduction>;

export function createHostImRegionalProduction(ports: HostImRegionalProductionPorts) {
  let activeAttachment: ImRegionalOwnerAttachment | null = null;
  let pendingOffer: ImRegionalAssemblyOffer | undefined;
  let ownerStopDrain: Promise<void> | null = null;

  const mount = createImRegionalMount({
    instance: () => ports.instanceId,
    admission: ports.admission,
    realm: ports.realm,
    holdGeneration: ports.holdGeneration,
    assertWritable: ports.assertWritable,
    offer: () => pendingOffer,
    warn: message => ports.log.warn(message),
  });

  const offOwnerStop = ports.subscribeOwnerStop?.(() => {
    ownerStopDrain ??= mount.hold.mayRelease()
      .catch(() => false)
      .then(() => mount.drainCurrent().catch(() => { ports.log.warn('Regional IM retirement pending'); }))
      .finally(() => { ownerStopDrain = null; });
  });

  function buildOffer(current: () => boolean, pinned?: KeyObject): ImRegionalAssemblyOffer | undefined {
    const publicKey = pinned ?? ports.publicKey();
    const telegram = ports.telegram();
    if (!publicKey || !telegram) return undefined;
    const base = createImRegionalOffer({
      profile: ports.profileDir,
      version: ports.version,
      isPackaged: ports.isPackaged,
      outboundFetch: ports.outboundFetch,
      policy: ports.policy,
      publish(owner, channel, payload) {
        ports.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp: owner });
      },
      pluginEngineName(providerId) {
        return readImRuntimePorts().listPluginEngineViews().find(engine => engine.providerId === providerId)?.name ?? null;
      },
      instanceId: ports.instanceId,
      publicKey,
      current,
      telegram,
    });
    if (!base) return undefined;
    const patched = ports.offerPatch?.(base);
    return {
      ...base,
      teammatesDrained: row => row.phase === 'active'
        && row.target === ports.instanceId
        && row.source === base.peerInstance,
      onTeammatesReady: ports.onTeammatesReady,
      ...(patched ?? {}),
    };
  }

  return {
    endpoint: () => mount.endpoint(),
    isAttachedHost: () => Boolean(ports.publicKey()),
    hold: mount.hold,
    whenTeammatesReady: () => mount.whenTeammatesReady(),
    capture: () => mount.capture(),
    startOwner(input: HostImRegionalOwnerStartInput): ImRegionalOwnerAttachment | undefined {
      if (!input.confirmations) return undefined;
      const offer = buildOffer(input.current, input.publicKey);
      if (!offer) return undefined;
      pendingOffer = offer;
      try {
        const attachment = mount.startForProductionOwner({
          credentials: input.credentials,
          current: input.current,
          captureDocument: input.confirmations.captureDocument,
          sendToDocument: input.confirmations.sendToDocument,
          canSendToDocument: input.confirmations.canSendToDocument,
          offer,
        });
        activeAttachment = attachment;
        return attachment;
      } finally {
        pendingOffer = undefined;
      }
    },
    async closeOwner(): Promise<void> {
      const current = activeAttachment;
      activeAttachment = null;
      await ownerStopDrain;
      await mount.hold.mayRelease().catch(() => false);
      if (current) await current.close();
      else await mount.drainCurrent();
    },
    disposeListeners(): void {
      offOwnerStop?.();
    },
    async close(): Promise<void> {
      activeAttachment = null;
      offOwnerStop?.();
      await ownerStopDrain;
      await mount.hold.mayRelease().catch(() => false);
      await mount.close();
    },
  };
}

export interface HostImRegionalProductionLifecyclePorts {
  readonly profileDir: string;
  readonly version: string;
  readonly isPackaged: boolean;
  readonly outboundFetch?: OfferInputs['outboundFetch'];
  readonly policy?: OfferInputs['policy'];
  readonly eventHub: Pick<ReturnType<typeof createEventHub>, 'publish'>;
  readonly log: { warn(message: string): void };
  admission: ImRegionalRuntimePorts['admission'];
  realm: ImRegionalRuntimePorts['realm'];
  holdGeneration: ImRegionalRuntimePorts['holdGeneration'];
  assertWritable: ImRegionalRuntimePorts['assertWritable'];
  telegram(): OfferInputs['telegram'];
  confirmations(): Confirmations | null;
  subscribeOwnerStop?: (listener: () => void) => () => void;
  subscribeHold?: (listener: () => void) => () => void;
  addReleaseGate?: (gate: () => Promise<boolean> | boolean) => () => void;
  subscribeProfileWritable?: (listener: () => void) => () => void;
  offerPatch?: HostImRegionalProductionPorts['offerPatch'];
}

export interface HostImRegionalProductionLifecycle {
  attachServer(
    instanceId: string,
    windowKey: RegionalWindowKeySource | KeyObject | undefined,
  ): () => ReturnType<HostImRegionalProduction['endpoint']>;
  isAttachedHost(): boolean;
  onTeammatesReady(listener: () => void): void;
  startOwner(input: { credentials: ImRegionalRuntimePorts['credentials']; current(): boolean }): ImRegionalOwnerAttachment | undefined;
  closeOwner(): Promise<void>;
  disposeListeners(): void;
  close(): Promise<void>;
}

export function createHostImRegionalProductionLifecycle(
  ports: HostImRegionalProductionLifecyclePorts,
): HostImRegionalProductionLifecycle {
  let boundInstanceId: string | null = null;
  let windowKey: RegionalWindowKeySource = { read: () => undefined };
  let offWindowKey: (() => void) | null = null;
  let window: ReturnType<typeof createRegionalWindowAttach> | null = null;
  let production: HostImRegionalProduction | null = null;
  const unsubscribers: Array<() => void> = [];
  let listenersAttached = false;
  let teammatesReady = () => {};

  function ensureProduction(): HostImRegionalProduction | null {
    if (production) return production;
    if (!boundInstanceId) return null;
    const instance = createHostImRegionalProduction({
      instanceId: boundInstanceId,
      profileDir: ports.profileDir,
      version: ports.version,
      isPackaged: ports.isPackaged,
      outboundFetch: ports.outboundFetch ?? hostOutbound.outboundFetch,
      policy: ports.policy,
      eventHub: ports.eventHub,
      log: ports.log,
      admission: ports.admission,
      realm: ports.realm,
      holdGeneration: ports.holdGeneration,
      assertWritable: ports.assertWritable,
      publicKey: () => windowKey.read(),
      telegram: ports.telegram,
      subscribeOwnerStop: ports.subscribeOwnerStop,
      onTeammatesReady: () => teammatesReady(),
      offerPatch: ports.offerPatch,
    });
    production = instance;
    if (!listenersAttached) {
      listenersAttached = true;
      if (ports.subscribeHold) {
        unsubscribers.push(ports.subscribeHold(() => { instance.hold.afterHold(); }));
      }
      if (ports.addReleaseGate) {
        unsubscribers.push(ports.addReleaseGate(() => instance.hold.mayRelease()));
      }
      if (ports.subscribeProfileWritable) {
        unsubscribers.push(ports.subscribeProfileWritable(() => { instance.hold.afterRelease(); }));
      }
    }
    return instance;
  }

  function disposeListeners(): void {
    while (unsubscribers.length > 0) {
      try { unsubscribers.pop()?.(); } catch { }
    }
    listenersAttached = false;
    offWindowKey?.();
    offWindowKey = null;
    production?.disposeListeners();
  }

  return {
    attachServer(instanceId, source) {
      boundInstanceId = instanceId;
      const fixed = isRegionalWindowKeySource(source) ? undefined : source;
      windowKey = isRegionalWindowKeySource(source) ? source : { read: () => fixed };
      offWindowKey?.();
      offWindowKey = windowKey.subscribe?.(() => { void window?.reconcile(); }) ?? null;
      const instance = ensureProduction();
      return () => instance?.endpoint();
    },
    isAttachedHost: () => boundInstanceId !== null,
    onTeammatesReady(listener) { teammatesReady = listener; },
    startOwner(input) {
      const instance = ensureProduction();
      if (!instance || !ports.confirmations()) return undefined;
      void window?.close();
      const attach = createRegionalWindowAttach({
        readKey: () => windowKey.read(),
        current: input.current,
        attach: publicKey => instance.startOwner({
          credentials: input.credentials,
          current: input.current,
          confirmations: ports.confirmations(),
          publicKey,
        }),
        retire: () => instance.closeOwner(),
        warn: message => ports.log.warn(message),
      });
      window = attach;
      try {
        attach.start();
      } catch {
        if (window === attach) window = null;
        void attach.close().catch(() => {});
        ports.log.warn('Regional IM owner attach unavailable');
        return undefined;
      }
      return {
        regional: attach.regional,
        close: async () => {
          if (window === attach) window = null;
          await attach.close();
          await instance.closeOwner();
        },
      };
    },
    async closeOwner() {
      const attach = window;
      window = null;
      await attach?.close();
      await production?.closeOwner();
    },
    disposeListeners,
    async close() {
      disposeListeners();
      const attach = window;
      window = null;
      await attach?.close();
      await production?.close();
    },
  };
}

export function imRegionalProductionFor(ctx: HostAssemblyContext): HostImRegionalProductionLifecycle {
  const lifecycle = ctx.imRegionalProduction;
  if (!lifecycle) throwIpcError('PRECONDITION_FAILED', 'Regional IM production lifecycle is unavailable');
  return lifecycle;
}

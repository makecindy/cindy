import type { ProviderShareOwned } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { RemoteAgentHostDeps } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createShareExecutionBudget } from './providerShareExecutionBudgetCore.js';
import type { ShareMemberEffects } from './providerShareMembershipCore.js';
import type { ShareOwnerInboundDelegationPort } from './providerShareOwnerInboundCore.js';

type Check = () => void;

export type OwnerInboundJointGuestExecution = Required<Pick<
  RemoteAgentHostDeps,
  'providerAccess' | 'bindGuestProviderRoute' | 'captureGuestExecution' | 'reshare'
>>;

export type OwnerInboundJointDelegationPort = ShareOwnerInboundDelegationPort;

export interface OwnerInboundJointActiveSession {
  readonly command: {
    readonly lifecycle: {
      runtimeKey(): string | null;
      loaded(): readonly ProviderShareOwned[] | null;
      accessStamp?(): string | null;
    };
    readonly owner: {
      capture(): Check;
    };
  };
  writable(): boolean;
  reconciled(): boolean;
  check(): void;
}

export interface OwnerInboundJointGuests {
  readonly lifecycle: { readonly effects: Pick<ShareMemberEffects, 'pruneReshares'> };
  readonly admission: {
    readonly view?: {
      loaded(): readonly ProviderShareOwned[] | null;
      accessStamp?(): string | null;
    };
    readonly access?: ProviderShareAccessPort;
    state(): { phase: string; readonly epoch?: number };
  };
  readonly guest: OwnerInboundJointGuestExecution;
}

export interface OwnerInboundJointSource {
  isAttached?: () => boolean;
  current(): OwnerInboundJointActiveSession | null | undefined;
  readonly authority: {
    capture(): { check(): void };
  };
  readonly usage: {
    reader(): Pick<ProviderShareUsageStore, 'memberTokenSnapshot'>;
  };
  readonly guests?: OwnerInboundJointGuests;
}

export interface OwnerInboundJointSession {
  readonly ownerScope: string;
  readonly ownerDeviceId: string;
  runtimeKey(): string | null;
  policyRevision(): number;
  captureOwner(): Check;
  captureReadOwner(): Check;
  captureWritable(): Check;
  readonly access: ProviderShareAccessPort;
  readonly guest: OwnerInboundJointGuestExecution;
  readonly pruneReshares: ShareMemberEffects['pruneReshares'];
  readonly models: Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'allows'>;
  assertPluginEngineBudget(providerId: string, memberId: string): void;
  readonly delegation?: OwnerInboundJointDelegationPort | null;
}

export interface OwnerInboundJointSessionDeps {
  readonly joint: OwnerInboundJointSource;
  ownerScope(): string;
  ownerDeviceId(): string | null | undefined;
  readonly models: Pick<ReturnType<typeof createRemoteModelAccessStore>, 'read' | 'allows'>;
  policyRevision(): number;
  modelAvailable(providerId: string, model: string): boolean;
  delegation?: () => OwnerInboundJointDelegationPort | null;
}

function unavailable(message = 'Shared provider joint session is unavailable'): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createOwnerInboundJointSession(deps: OwnerInboundJointSessionDeps): {
  live(): OwnerInboundJointSession | null;
} {
  let cached: {
    readonly active: OwnerInboundJointActiveSession;
    readonly guests: OwnerInboundJointGuests;
    readonly access: ProviderShareAccessPort;
    readonly ownerScope: string;
    readonly ownerDeviceId: string;
    readonly session: OwnerInboundJointSession;
  } | null = null;

  const isAttached = () => deps.joint.isAttached?.() ?? true;

  return {
    live(): OwnerInboundJointSession | null {
      const active = deps.joint.current();
      const guests = deps.joint.guests;
      const access = guests?.admission.access;
      if (!isAttached() || !active || !guests || !access) {
        cached = null;
        return null;
      }
      const ownerScope = deps.ownerScope();
      const ownerDeviceId = deps.ownerDeviceId();
      if (!ownerScope || !ownerDeviceId) {
        cached = null;
        return null;
      }
      if (
        cached
        && cached.active === active
        && cached.guests === guests
        && cached.access === access
        && cached.ownerScope === ownerScope
        && cached.ownerDeviceId === ownerDeviceId
      ) {
        return cached.session;
      }

      const isCurrentSession = () =>
        deps.joint.current() === active
        && isAttached()
        && deps.joint.guests === guests
        && guests.admission.access === access
        && deps.ownerScope() === ownerScope
        && deps.ownerDeviceId() === ownerDeviceId;

      const isAdmitting = (admissionState = guests.admission.state()) =>
        isCurrentSession()
        && active.writable()
        && active.reconciled()
        && admissionState.phase === 'ready';

      type EpochTagState =
        | { readonly supported: false; readonly tag: null }
        | { readonly supported: true; readonly tag: string | null };

      const readEpochTag = (admissionState = guests.admission.state()): EpochTagState => {
        const viewStamp = guests.admission.view?.accessStamp;
        const lifecycleStamp = active.command.lifecycle.accessStamp;
        const stampSource = viewStamp ?? lifecycleStamp;
        const admissionEpoch = typeof admissionState.epoch === 'number' && Number.isSafeInteger(admissionState.epoch)
          ? String(admissionState.epoch)
          : null;
        if (!stampSource && admissionEpoch === null) {
          return { supported: false, tag: null };
        }
        if (admissionEpoch !== null && admissionState.phase !== 'ready') {
          return { supported: true, tag: null };
        }
        if (stampSource) {
          const stamp = stampSource();
          if (stamp === null) {
            return { supported: true, tag: null };
          }
          const cut = typeof stamp === 'string' ? stamp.lastIndexOf(':') : -1;
          const stampPrefix = typeof stamp === 'string' && cut > 0 ? stamp.slice(0, cut) : null;
          if (!stampPrefix) {
            return { supported: true, tag: null };
          }
          const tag = admissionEpoch
            ? (stampPrefix.startsWith(`${admissionEpoch}:`) ? stampPrefix : `${admissionEpoch}:${stampPrefix}`)
            : stampPrefix;
          return { supported: true, tag };
        }
        return { supported: true, tag: admissionEpoch };
      };

      const budget = createShareExecutionBudget(
        () => {
          if (!isAdmitting()) {
            unavailable('Shared provider joint session expired');
          }
          const loaded = guests.admission.view ? guests.admission.view.loaded() : active.command.lifecycle.loaded();
          if (!loaded) unavailable('Shared provider roster is unavailable');
          return loaded;
        },
        {
          models: deps.models,
          usage: {
            memberTokenSnapshot: (...args) => deps.joint.usage.reader().memberTokenSnapshot(...args),
          },
          modelAvailable: (providerId, model) => deps.modelAvailable(providerId, model),
        },
      );

      const session: OwnerInboundJointSession = {
        ownerScope,
        ownerDeviceId,
        runtimeKey() {
          const admissionState = guests.admission.state();
          if (!isAdmitting(admissionState)) {
            return null;
          }
          const baseKey = active.command.lifecycle.runtimeKey();
          if (!baseKey) {
            return null;
          }
          const epoch = readEpochTag(admissionState);
          if (epoch.supported) {
            return epoch.tag === null ? null : `${baseKey}#${epoch.tag}`;
          }
          return baseKey;
        },
        policyRevision: () => deps.policyRevision(),
        captureOwner() {
          if (!isCurrentSession()) {
            unavailable('Shared provider joint session expired');
          }
          const ownerCheck = active.command.owner.capture();
          ownerCheck();
          return () => {
            ownerCheck();
            if (!isCurrentSession()) {
              unavailable('Shared provider joint session expired');
            }
          };
        },
        captureReadOwner() {
          const verify = () => {
            if (!isCurrentSession()) {
              unavailable('Shared provider joint session expired');
            }
          };
          verify();
          return verify;
        },
        captureWritable() {
          if (!isCurrentSession()) {
            unavailable('Shared provider joint session expired');
          }
          active.check();
          const permit = deps.joint.authority.capture();
          permit.check();
          const startEpoch = readEpochTag();
          if (startEpoch.supported && startEpoch.tag === null) {
            unavailable('Shared provider joint session expired');
          }
          return () => {
            active.check();
            permit.check();
            if (!isCurrentSession()) {
              unavailable('Shared provider joint session expired');
            }
            const currentEpoch = readEpochTag();
            if (currentEpoch.supported && currentEpoch.tag === null) {
              unavailable('Shared provider joint session expired');
            }
            if (startEpoch.supported) {
              if (!currentEpoch.supported || currentEpoch.tag !== startEpoch.tag) {
                unavailable('Shared provider joint session expired');
              }
            } else if (currentEpoch.supported) {
              unavailable('Shared provider joint session expired');
            }
          };
        },
        access,
        guest: guests.guest,
        pruneReshares: guests.lifecycle.effects.pruneReshares,
        models: deps.models,
        assertPluginEngineBudget(providerId: string, memberId: string) {
          if (!isAdmitting()) {
            unavailable('Shared provider joint session expired');
          }
          budget.assertTokenLimitAllowed(providerId, memberId);
        },
        get delegation() {
          if (!isCurrentSession()) {
            return null;
          }
          return deps.delegation ? deps.delegation() : null;
        },
      };

      cached = { active, guests, access, ownerScope, ownerDeviceId, session };
      return session;
    },
  };
}

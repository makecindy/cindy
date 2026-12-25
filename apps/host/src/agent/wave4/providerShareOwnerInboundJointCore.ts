import type { ProviderShareOwned } from '@cindy/device-link';
import type { ProviderShareAccessPort } from '../../../../desktop/src/main/device-link/dispatch.js';
import type { ProviderShareUsageStore } from '../../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { createRemoteModelAccessStore } from '../../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { RemoteAgentHostDeps } from '../../../../desktop/src/main/remote-agent/host/runHost.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createShareExecutionBudget } from './providerShareExecutionBudgetCore.js';
import type { ShareMemberEffects } from './providerShareMembershipCore.js';

type Check = () => void;

export type OwnerInboundJointGuestExecution = Required<Pick<
  RemoteAgentHostDeps,
  'providerAccess' | 'bindGuestProviderRoute' | 'captureGuestExecution' | 'reshare'
>>;

export interface OwnerInboundJointDelegationPort {
  readonly signal: AbortSignal;
  guestAccess(controller: string): { shareId: string; memberId: string; providerId: string } | null;
  taskAccess(controller: string, sessionId: string): { shareId: string; memberId: string; providerId: string } | null;
  denial?(controller: string): string | null;
  fence(controller: string): 'none' | 'clean' | 'pending_cleanup' | 'unreadable';
  leases(): ReadonlyArray<{
    readonly peer: string;
    readonly sessionId: string;
    readonly ownerDeviceId: string;
    readonly generation: string;
    readonly cleanupEpoch: number;
    readonly nonce: string;
    readonly availability: boolean;
    readonly linkedShareAgentNet?: true;
    readonly standbyOnly: boolean;
    readonly access?: Readonly<{ shareId: string; memberId: string; providerId: string }>;
    readonly model?: string;
    readonly wallUntil?: number;
    readonly monoUntil?: number;
    readonly standby?: Readonly<{ only: boolean; limit: number | null; agentKind: 'claude-code' | 'codex' | 'pi' }>;
  }>;
  invalidate(
    peer: string,
    sessionId: string,
    nonce: string,
    guard: { current(): void; check(): void; readonly signal: AbortSignal },
  ): void;
  proof(
    input: { readonly shareId: string; readonly memberId: string; readonly guestDeviceId: string; readonly executorDeviceId: string },
    generation?: string,
    linked?: boolean,
  ): { readonly active: true; readonly generation: string; readonly ownerDeviceId: string; readonly expiresAt: number; readonly proofId?: string } | null;
  prepareAvailability?(controller: string): Promise<void>;
  locallyProven?(controller: string): boolean;
}

export interface OwnerInboundJointActiveSession {
  readonly command: {
    readonly lifecycle: {
      runtimeKey(): string | null;
      loaded(): readonly ProviderShareOwned[] | null;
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
    readonly view?: { loaded(): readonly ProviderShareOwned[] | null };
    readonly access?: ProviderShareAccessPort;
    state(): { phase: string };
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

      const budget = createShareExecutionBudget(
        () => {
          if (deps.joint.current() !== active || !isAttached()) {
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
          if (
            deps.joint.current() !== active
            || !isAttached()
            || !active.writable()
            || !active.reconciled()
            || guests.admission.state().phase !== 'ready'
          ) {
            return null;
          }
          return active.command.lifecycle.runtimeKey();
        },
        policyRevision: () => deps.policyRevision(),
        captureOwner() {
          if (deps.joint.current() !== active || !isAttached()) {
            unavailable('Shared provider joint session expired');
          }
          const ownerCheck = active.command.owner.capture();
          return () => {
            ownerCheck();
            if (deps.joint.current() !== active || !isAttached()) {
              unavailable('Shared provider joint session expired');
            }
          };
        },
        captureReadOwner() {
          const verify = () => {
            if (
              deps.joint.current() !== active
              || !isAttached()
              || deps.ownerScope() !== ownerScope
              || deps.ownerDeviceId() !== ownerDeviceId
            ) {
              unavailable('Shared provider joint session expired');
            }
          };
          verify();
          return verify;
        },
        captureWritable() {
          if (deps.joint.current() !== active || !isAttached()) {
            unavailable('Shared provider joint session expired');
          }
          active.check();
          const permit = deps.joint.authority.capture();
          permit.check();
          return () => {
            active.check();
            permit.check();
            if (deps.joint.current() !== active || !isAttached()) {
              unavailable('Shared provider joint session expired');
            }
          };
        },
        access,
        guest: guests.guest,
        pruneReshares: guests.lifecycle.effects.pruneReshares,
        models: deps.models,
        assertPluginEngineBudget(providerId: string, memberId: string) {
          budget.assertTokenLimitAllowed(providerId, memberId);
        },
        get delegation() {
          if (
            deps.joint.current() !== active
            || !isAttached()
            || deps.ownerScope() !== ownerScope
            || deps.ownerDeviceId() !== ownerDeviceId
          ) {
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

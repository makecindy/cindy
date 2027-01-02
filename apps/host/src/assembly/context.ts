import { realpathSync } from 'node:fs';
import { AdmissionError, type AdmissionLease } from '@cindy/maker-core/handover-gate';
import type { createHostProfile } from '../ipc-bindings/profile.js';
import type { HostGhostsIpcService } from '../plugins/ghosts-ipc-service.js';
import type { HostIpcBinding, HostIpcResultFields } from '../ipc-bindings/index.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import { assembleFamilyPorts, type FamilyPortRegistration, type HostFamilyPorts, type HostFamilySources } from './family-ports.js';
import { HOST_FAMILY_ASSEMBLY, type ManifestFamily } from './manifest.js';
import { providerGroupPorts } from './provider-group-ports.js';
import { canPublishSkillhubPorts } from './skillhub-ports.js';
import { cachedServerIconPorts } from './plugin-market-icon-ports.js';

export type { HostOwnerIngressPorts } from './maker-agent-resource-settings.js';
export type { HostProviderGroupReplyPorts } from './provider-group-ports.js';

export interface HostAssemblyEvent {
  readonly type: string;
  readonly [key: string]: unknown;
}

export interface HostAssemblyCore {
  readonly admission: AdmissionLease;
  readonly currentAdmission: () => AdmissionLease | null;
  readonly profileDir: string;
  readonly profile: ReturnType<typeof createHostProfile>;
  readonly ownerId: () => string | null;
  readonly assertWritable: () => void;
  readonly getGhostsIpcService: () => HostGhostsIpcService | null;
  readonly localDbAdmission: HostTaskWriteAdmissionDeps;
  readonly publish: (event: HostAssemblyEvent) => void;
  readonly profileHoldGeneration: () => number;
  readonly onNativeOAuthCommitted?: (channel: string) => void;
}

export interface HostAssemblySources extends HostFamilySources {
  readonly admission?: AdmissionLease | null;
  readonly profileDir: string;
  readonly profile: ReturnType<typeof createHostProfile>;
  readonly runtime: { readonly owner: string | null };
  readonly eventHub: { publish(event: HostAssemblyEvent): unknown };
  readonly assertWritable: () => void;
  readonly localDbAdmission: HostTaskWriteAdmissionDeps;
  readonly profileHoldGeneration: () => number;
  readonly getGhostsIpcService: () => HostGhostsIpcService | null;
  readonly onNativeOAuthCommitted?: (channel: string) => void;
}

const inlinePortFamilies = [canPublishSkillhubPorts, providerGroupPorts, cachedServerIconPorts] as const;
type PortKeys<F> = F extends { ports: infer P } ? keyof P : never;
type RegisteredPort = PortKeys<ManifestFamily | (typeof inlinePortFamilies)[number]>;
type RegisteredPorts<K extends RegisteredPort> = Pick<HostFamilyPorts, K>;
export type HostAssemblyContext = HostAssemblyCore & RegisteredPorts<keyof HostFamilyPorts>;

export function createHostAssemblyContext(
  sources: HostAssemblySources,
  families: readonly FamilyPortRegistration[] = HOST_FAMILY_ASSEMBLY,
): HostAssemblyContext {
  function currentAdmission(): AdmissionLease | null {
    const lease = sources.admission ?? null;
    if (lease) {
      if (lease.profile !== realpathSync(sources.profileDir)) throw new AdmissionError('HANDOVER_UNVERIFIED');
      lease.assertCurrent();
    }
    return lease;
  }
  const core: HostAssemblyCore = {
    get admission() {
      const lease = currentAdmission();
      if (!lease) throw new AdmissionError('HANDOVER_UNVERIFIED');
      return lease;
    },
    currentAdmission,
    profileDir: sources.profileDir,
    get profile() {
      return sources.profile;
    },
    ownerId: () => sources.runtime.owner ?? null,
    assertWritable: () => {
      sources.assertWritable();
      currentAdmission();
    },
    profileHoldGeneration: () => sources.profileHoldGeneration(),
    getGhostsIpcService: () => sources.getGhostsIpcService(),
    localDbAdmission: {
      readOwnerStamp: () => sources.localDbAdmission.readOwnerStamp(),
      isOwnerBoundaryPending: () => sources.localDbAdmission.isOwnerBoundaryPending(),
      profileHoldGeneration: () => sources.localDbAdmission.profileHoldGeneration(),
      assertWritable: () => {
        sources.localDbAdmission.assertWritable();
        currentAdmission();
      },
    },
    publish: (event) => {
      sources.eventHub.publish(event);
    },
    onNativeOAuthCommitted: (channel) => {
      sources.onNativeOAuthCommitted?.(channel);
    },
  };
  return assembleFamilyPorts(core, sources, [...families, ...inlinePortFamilies]);
}

export interface HostReplyScopeClaim {
  readonly family: string;
  readonly replyChannels: readonly [string, ...string[]];
  readonly replyScope: (ctx: HostAssemblyContext, channel: string) => () => boolean;
}

type HostFamilyReplyScope =
  | Omit<HostReplyScopeClaim, 'family'>
  | { readonly replyChannels?: undefined; readonly replyScope?: undefined };

type NativeOwnerPushChannel = string | { readonly channel: string; readonly stampedOnly: true };

export type HostFamilyAssembly = HostFamilyReplyScope & FamilyPortRegistration & {
  readonly nativeOwnerPushChannels?: readonly [NativeOwnerPushChannel, ...NativeOwnerPushChannel[]];
  readonly resultFields: HostIpcResultFields;
  readonly bind: (ctx: HostAssemblyContext) => Record<string, HostIpcBinding>;
  readonly nativeInternal?: (ctx: HostAssemblyContext) => Record<string, HostIpcBinding>;
};

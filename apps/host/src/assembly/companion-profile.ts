import {
  HOST_IPC_CONTRACT_HEADER, HOST_IPC_FAMILIES, hostIpcFingerprint, type HostIpcOwnerStamp,
} from '@cindy/maker-shared/host-ipc-registry';
import { RemoteResourceRegistryError } from '../../../desktop/src/main/device-link/remoteResourceRegistry.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureCompanionProfileReplyScope, companionProfileIpcBindings, type CompanionProfileIpcPorts } from '../ipc-bindings/companion-profile.js';
import type { createHostIpcRoute } from '../ipc-route.mjs';
import type { HostFamilyAssembly } from './context.js';

async function invokeHostCompanionProfileFromDevice(
  route: ReturnType<typeof createHostIpcRoute>, instance: string, owner: HostIpcOwnerStamp,
  channel: string, args: unknown[], assertCallerAuthorized?: () => void,
) {
  const entry = HOST_IPC_FAMILIES['companion-profile'].find(item => item.channel === channel);
  if (!entry) throwIpcError('NOT_FOUND', 'Unknown companion profile channel');
  const response = await route.handle({
    channel, caller: 'local-api:companion-device-bridge',
    headers: { 'x-cindy-host-instance': instance, [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry!) },
    body: { args, owner }, assertCallerAuthorized,
  });
  const finalizeReply = await response.prepareReply?.();
  const reply = finalizeReply ? finalizeReply() : response;
  if (!reply.body.ok && reply.body.error.code === 'MODEL_VISIBILITY_NOT_READY') {
    throw new RemoteResourceRegistryError('MODEL_VISIBILITY_NOT_READY', 'Model settings have not synced');
  }
  if (!reply.body.ok) throw new Error(`[${reply.body.error.code}] ${reply.body.error.message}`);
  return reply.body.result;
}

export function createHostRemoteCompanionCreator(deps: {
  route: ReturnType<typeof createHostIpcRoute>;
  instance: string;
  owner(): HostIpcOwnerStamp;
  rosterChanged(): void;
}) {
  const invoke = async (channel: string, args: unknown[], assertAccess: () => void) => {
    await invokeHostCompanionProfileFromDevice(deps.route, deps.instance, deps.owner(), channel, args, assertAccess);
    deps.rosterChanged();
  };
  return {
    createCompanion: (
      input: { id: string; name: string; avatarImageBase64: string; locale?: string },
      assertAccess: () => void,
    ) => invoke('local-db:bots:create', [{ ...input, prepareInvitation: true }], assertAccess),
    retryCompanionInvitation: (botId: string, assertAccess: () => void) =>
      invoke('local-db:bots:retry-invitation', [botId], assertAccess),
    createCompanionCanonicalSession: (
      input: {
        botId: string;
        expectedCanonicalSessionId: string | null;
        expectedProfileVersion: number;
        recoverMissingOnly?: boolean;
      },
      assertAccess: () => void,
    ) => invoke('local-db:bots:create-canonical-session', [input], assertAccess),
  };
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly companionProfile: CompanionProfileIpcPorts; }
}

export const companionProfileFamily = {
  family: 'companion-profile',
  ports: { companionProfile: 'lazy' },
  replyChannels: [
    'local-db:bots:create',
    'local-db:bots:create-canonical-session',
    'local-db:bots:history',
    'local-db:bots:search-history',
    'local-db:bots:owns-project',
    'local-db:bots:project-repository',
    'local-db:bots:retry-invitation',
  ],
  replyScope: ctx => captureCompanionProfileReplyScope(ctx.companionProfile),
  resultFields: {
    'local-db:bots:create-canonical-session': { result: {
      created: 'required', canonicalSessionId: 'required', session: 'required',
    } },
    'local-db:bots:search-history': { result: {
      query: 'required', querySyntaxVersion: 'optional', results: 'required',
      vectorUsed: 'required', vectorSkipReason: 'required', poolCapped: 'required',
    } },
  },
  bind: ctx => companionProfileIpcBindings(ctx.profileDir, ctx.companionProfile),
} satisfies HostFamilyAssembly;

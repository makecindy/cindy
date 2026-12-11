import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  CLOSED_REMOTE_SSH_PREFERENCES_IPC, SET_SSH_AUTO_CONNECT, UPDATE_SSH_PREFERENCES,
} from '../../../../packages/maker-shared/src/hostIpcEntries/remoteSsh.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { createHostSshPreferences, type SshPreferencePorts } from '../ssh/preferences.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { assembleHostFamilies, createHostReplyScopes } from './manifest.js';

export function createClosedSshPreferencesRoute(
  ctx: HostAssemblyContext,
  ports: SshPreferencePorts,
  instanceId: string,
  assertWritable: () => void,
) {
  const preferences = createHostSshPreferences(ports);
  async function checkErrorReply(request: HostIpcHandlerContext, save: () => Promise<unknown>) {
    const isCurrent = preferences.captureReplyScope();
    try {
      return await save();
    } catch (error) {
      request.registerReplyCheck?.(isCurrent);
      throw error;
    }
  }
  const assembly: HostFamilyAssembly = {
    family: 'remote-ssh',
    resultFields: {
      [SET_SSH_AUTO_CONNECT]: { result: { ok: 'required', autoConnect: 'required' } },
      [UPDATE_SSH_PREFERENCES]: { result: { displayName: 'optional', autoConnect: 'required', agentProxy: 'optional' } },
    },
    replyChannels: [SET_SSH_AUTO_CONNECT, UPDATE_SSH_PREFERENCES],
    replyScope: () => preferences.captureReplyScope(),
    bind: () => ({
      [SET_SSH_AUTO_CONNECT]([arg], request) {
        const { id, autoConnect } = arg as { id: string; autoConnect: boolean };
        return checkErrorReply(request, () => preferences.setAutoConnect(id, autoConnect, request.signal));
      },
      [UPDATE_SSH_PREFERENCES]([arg], request) {
        const input = arg as { id: string; displayName?: string; agentProxy?: unknown };
        return checkErrorReply(request, () => preferences.update(input.id, input, request.signal));
      },
    }),
  };
  const entries = CLOSED_REMOTE_SSH_PREFERENCES_IPC;
  const families = { ...HOST_IPC_FAMILIES, 'remote-ssh': entries };
  return {
    read: preferences.read,
    route: createHostIpcRoute({
      instanceId, entries, assertWritable, readOwnerStamp: ports.owner, isOwnerBoundaryPending: ports.isOwnerBoundaryPending,
      bindings: assembleHostFamilies([assembly], ctx)['remote-ssh']!,
      nativeOnlyChannels: entries.map(entry => entry.channel),
      captureReplyScope: createHostReplyScopes(ctx, [assembly], [], families),
    }),
  };
}

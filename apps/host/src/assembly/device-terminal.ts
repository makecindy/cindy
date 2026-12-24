import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createDeviceTerminalOwner } from '../agent/m10/deviceTerminalOwnerCore.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly deviceTerminal?: ReturnType<typeof createDeviceTerminalOwner>;
  }
}

const channels = ['device-terminal:open', 'device-terminal:start', 'device-terminal:stop', 'device-terminal:write', 'device-terminal:resize'] as const;

export const deviceTerminalFamily = {
  family: 'device-terminal',
  ports: { deviceTerminal: 'eager' },
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const channel of channels) {
      bindings[channel] = (args, request) => {
        if (!ctx.deviceTerminal) throwIpcError('PRECONDITION_FAILED', 'Device terminal unavailable');
        return ctx.deviceTerminal(channel, args, request);
      };
    }
    return bindings;
  },
  replyChannels: channels,
  replyScope(ctx) {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() &&
      matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  resultFields: {},
} satisfies HostFamilyAssembly;

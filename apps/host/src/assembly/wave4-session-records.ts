import { COMPOSER_DRAFT_CHANGED_CHANNEL } from '@cindy/device-link';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4SessionRecords } from './wiring/wave4-session-records.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly captureComposerDraft?: ReturnType<typeof wireWave4SessionRecords>['captureComposerDraft'];
  }
}

export const wave4SessionRecords = {
  family: 'wave4-session-records',
  ports: { captureComposerDraft: 'lazy' },
  resultFields: {},
  nativeOwnerPushChannels: [COMPOSER_DRAFT_CHANGED_CHANNEL],
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const { channel } of HOST_IPC_FAMILIES['wave4-session-records']) {
      bindings[channel] = (args, request) => {
        const execute = ctx.captureComposerDraft?.(request, channel);
        if (!execute) throwIpcError('PRECONDITION_FAILED', 'Original draft writer unavailable');
        return execute(args);
      };
    }
    return bindings;
  },
} satisfies HostFamilyAssembly;

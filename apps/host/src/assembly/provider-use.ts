import {
  serveProviderUseKeysAct, serveProviderUseSetCell, serveProviderUseSetEnabled, type ProviderUseService,
} from '../../../desktop/src/main/provider-sync/providerUseIpcCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { PROVIDER_USE_CHANGED_CHANNEL, type ProviderUseView } from '../../../desktop/src/shared/providerUseView.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly providerUse: () => ProviderUseService | null;
  }
}

const NOT_STARTED: ProviderUseView = {
  enabled: false, known: false, signedIn: false, forced: null, ready: false, selfDeviceId: null, devices: [], entries: [],
};

function captureWrite(ctx: HostAssemblyContext, caller: HostIpcHandlerContext) {
  const hold = ctx.profileHoldGeneration();
  const service = ctx.providerUse();
  const assertCurrent = () => {
    caller.signal.throwIfAborted();
    caller.assertCallerAuthorized?.();
    ctx.assertWritable();
    const owner = ctx.localDbAdmission.readOwnerStamp();
    if (ctx.localDbAdmission.isOwnerBoundaryPending() || !owner || !owner.dataOwnerId || owner.dataOwnerId !== caller.owner.dataOwnerId
      || owner.ownerGeneration !== caller.owner.ownerGeneration || ctx.profileHoldGeneration() !== hold
      || ctx.providerUse() !== service) {
      throwIpcError('PRECONDITION_FAILED', 'Provider use owner changed');
    }
  };
  assertCurrent();
  if (!service) throwIpcError('PRECONDITION_FAILED', 'Provider use is not ready');
  return { service, assertCurrent };
}

export const providerUseFamily = {
  family: 'provider-use',
  ports: { providerUse: 'lazy' },
  nativeOwnerPushChannels: [PROVIDER_USE_CHANGED_CHANNEL],
  resultFields: {},
  bind: ctx => ({
    'maker:provider-use:keys-act': async ([input], caller) => {
      const { service, assertCurrent } = captureWrite(ctx, caller);
      const view = await serveProviderUseKeysAct(service, input, assertCurrent);
      assertCurrent();
      return view;
    },
    'maker:provider-use:set-cell': async ([input], caller) => {
      const { service, assertCurrent } = captureWrite(ctx, caller);
      return serveProviderUseSetCell(service, input, assertCurrent);
    },
    'maker:provider-use:set-enabled': async ([input], caller) => {
      const { service, assertCurrent } = captureWrite(ctx, caller);
      const view = await serveProviderUseSetEnabled(service, input, assertCurrent);
      assertCurrent();
      return view;
    },
    'maker:provider-use:view': () => ctx.providerUse()?.view() ?? NOT_STARTED,
  }),
} satisfies HostFamilyAssembly;

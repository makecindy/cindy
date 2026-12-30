import { LIVE_SCREEN_REPLY_IPC } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createWave4PluginConfirmationsCore } from '../agent/wave4/pluginConfirmationsCore.js';
import type { HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';

type PluginConfirmationsCore = ReturnType<typeof createWave4PluginConfirmationsCore>;
type TaskApprovalResult = Awaited<ReturnType<PluginConfirmationsCore['requestTaskApproval']>>;
type UiApprovalResult = Awaited<ReturnType<PluginConfirmationsCore['requestUiApproval']>>;
type FormResolveResult = Awaited<ReturnType<PluginConfirmationsCore['resolveForm']>>;
type ModelPickerResolveResult = Awaited<ReturnType<PluginConfirmationsCore['resolveModelPicker']>>;
type ForgeOidcConfirmResolveResult = Awaited<ReturnType<PluginConfirmationsCore['resolveForgeOidcInstallConfirm']>>;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly wave4PluginConfirmations?: () => PluginConfirmationsCore;
  }
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin confirmation runtime unavailable');
}

export const wave4PluginConfirmations = {
  family: 'wave4-plugin-confirmations',
  ports: { wave4PluginConfirmations: 'lazy' },
  nativeInternal: ctx => ({
    [LIVE_SCREEN_REPLY_IPC.channel]: (args, request) =>
      ctx.wave4PluginConfirmations?.().resolveLiveScreen(request, args[0]) ?? unavailable(),
  }),
  resultFields: {
    'forge-oidc-install:resolve-confirm': {
      result: { handled: 'required' } satisfies ResultFields<ForgeOidcConfirmResolveResult>,
    },
    'ghosts:form:resolve': {
      result: { handled: 'required' } satisfies ResultFields<FormResolveResult>,
    },
    'ghosts:model-picker:resolve': {
      result: { handled: 'required', accepted: 'required' } satisfies ResultFields<ModelPickerResolveResult>,
    },
    'ghosts:request-task-approval': {
      result: { granted: 'required' } satisfies ResultFields<TaskApprovalResult>,
    },
    'ghosts:request-ui-approval': {
      result: { granted: 'required', state: 'required' } satisfies ResultFields<UiApprovalResult>,
    },
  },
  bind: ctx => {
    const core = () => ctx.wave4PluginConfirmations?.() ?? unavailable();
    return {
      'forge-oidc-install:resolve-confirm': (args: readonly unknown[], request: HostIpcHandlerContext) =>
        core().resolveForgeOidcInstallConfirm(request, args[0]),
      'ghosts:form:resolve': (args: readonly unknown[], request: HostIpcHandlerContext) =>
        core().resolveForm(request, args[0]),
      'ghosts:model-picker:resolve': (args: readonly unknown[], request: HostIpcHandlerContext) =>
        core().resolveModelPicker(request, args[0]),
      'ghosts:request-task-approval': (args: readonly unknown[], request: HostIpcHandlerContext) =>
        core().requestTaskApproval(request, args[0], args[1]),
      'ghosts:request-ui-approval': (args: readonly unknown[], request: HostIpcHandlerContext) =>
        core().requestUiApproval(request, args[0]),
    };
  },
} satisfies HostFamilyAssembly;

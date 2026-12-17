import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createWave4PluginConfirmationsCore } from '../agent/wave4/pluginConfirmationsCore.js';
import type { HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { wireWave4PluginConfirmations } from './wiring/wave4-plugin-confirmations.js';

type PluginConfirmationsCore = ReturnType<typeof createWave4PluginConfirmationsCore>;
type TaskApprovalResult = Awaited<ReturnType<PluginConfirmationsCore['requestTaskApproval']>>;
type UiApprovalResult = Awaited<ReturnType<PluginConfirmationsCore['requestUiApproval']>>;
type FormResolveResult = Awaited<ReturnType<PluginConfirmationsCore['resolveForm']>>;
type ModelPickerResolveResult = Awaited<ReturnType<PluginConfirmationsCore['resolveModelPicker']>>;

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly wave4PluginConfirmations?: ReturnType<typeof wireWave4PluginConfirmations>['wave4PluginConfirmations'];
  }
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original plugin confirmation runtime unavailable');
}

export const wave4PluginConfirmations = {
  family: 'wave4-plugin-confirmations',
  ports: { wave4PluginConfirmations: 'lazy' },
  resultFields: {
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

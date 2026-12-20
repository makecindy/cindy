import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureMountCaller, type MountAdmissionServices } from './remote-ssh.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { projectHostAuthState } from '../../auth-state.js';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export interface ImServices extends MountAdmissionServices, Pick<SharedWiringServices, 'inputQueue' | 'taskWriteAdmission'> {
  readonly projectAuthState: () => ReturnType<typeof projectHostAuthState>;
  readonly readSessionOwnerStamp: NonNullable<HostAssemblySources['imBindings']>['readOwner'];
  readonly telegram: Awaited<ReturnType<typeof createHostTelegramRuntime>> | null;
}

export function wireIm(ports: ImServices) {
  return {
    personalIm(ctx: HostIpcHandlerContext) {
      const caller = captureMountCaller(ports, ctx);
      const runtime = ports.telegram;
      if (!runtime) throwIpcError('PRECONDITION_FAILED', 'Personal IM runtime is unavailable');
      const assertRuntime = () => {
        if (runtime !== ports.telegram) throwIpcError('OWNER_CHANGED', 'Personal IM runtime changed');
      };
      const scope = {
        nativeClient: true,
        assertWritable() { caller.assertCurrent(); assertRuntime(); },
        assertDelivery() { caller.assertDelivery(); assertRuntime(); },
      };
      return {
        discord: (input: Record<string, unknown>) => runtime.discordControl(input, scope),
        feishu: (input: Record<string, unknown>) => runtime.feishuControl(input, scope),
        assertDelivery: scope.assertDelivery,
      };
    },
    officialFeishuSettings: () => ports.telegram?.officialFeishuSettings() ?? null,
    imBindings: {
      readOwner: ports.readSessionOwnerStamp,
      readDisplayName: () => ports.projectAuthState().user?.name ?? null,
      getImBindingWrites: () => ports.telegram?.bindingWrites,
    },
    botResources: { ...ports.taskWriteAdmission, refreshRuntime: ports.inputQueue.refreshCompanionResources },
  } satisfies Partial<HostAssemblySources>;
}

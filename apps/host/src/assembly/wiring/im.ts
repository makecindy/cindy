import type { projectHostAuthState } from '../../auth-state.js';
import type { createHostTelegramRuntime } from '../../telegram-runtime.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export interface ImServices extends Pick<SharedWiringServices, 'inputQueue' | 'taskWriteAdmission'> {
  readonly projectAuthState: () => ReturnType<typeof projectHostAuthState>;
  readonly readSessionOwnerStamp: NonNullable<HostAssemblySources['imBindings']>['readOwner'];
  readonly telegram: Awaited<ReturnType<typeof createHostTelegramRuntime>> | null;
}

export function wireIm(ports: ImServices) {
  return {
    imBindings: {
      readOwner: ports.readSessionOwnerStamp,
      readDisplayName: () => ports.projectAuthState().user?.name ?? null,
      getImBindingWrites: () => ports.telegram?.bindingWrites,
    },
    botResources: { ...ports.taskWriteAdmission, refreshRuntime: ports.inputQueue.refreshCompanionResources },
  } satisfies Partial<HostAssemblySources>;
}

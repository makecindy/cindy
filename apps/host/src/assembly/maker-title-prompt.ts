import { ZodError } from 'zod';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { createHostAutoTitle } from '../agent/auto-title.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type TitlePrompt = Pick<ReturnType<typeof createHostAutoTitle>, 'generateTitle' | 'regenerateTitle' | 'predict' | 'working'>;

const invalidRequest: Record<keyof TitlePrompt, string> = {
  generateTitle: 'Invalid title generation request',
  regenerateTitle: 'Invalid title regeneration request',
  predict: 'Invalid prompt prediction request',
  working: 'Invalid working status request',
};

declare module './family-ports.js' {
  interface HostFamilySources { readonly titlePrompt: TitlePrompt; }
}

export const makerTitlePromptAssembly = {
  ports: { titlePrompt: 'lazy' },
  family: 'maker-title-prompt',
  replyChannels: ['maker:generate-title', 'maker:regenerate-title', 'maker:predict-prompt', 'maker:working-status'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: {
    'maker:generate-title': { result: { title: 'required' } },
    'maker:regenerate-title': { result: { title: 'required' } },
    'maker:predict-prompt': { result: { prompt: 'required', retryable: 'optional' } },
    'maker:working-status': { result: { text: 'required' } },
  },
  bind(ctx) {
    function invoke(method: keyof TitlePrompt) {
      return async ([raw]: readonly unknown[], request: HostIpcHandlerContext) => {
        const db = getCurrentDbClientSnapshot();
        if (!db || db.userId !== request.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Task owner changed');
        const check = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
        check();
        try {
          return await ctx.titlePrompt[method](raw);
        } catch (error) {
          if (error instanceof ZodError) throwIpcError('INVALID_PARAMS', invalidRequest[method]);
          throw error;
        }
      };
    }
    return {
      'maker:generate-title': invoke('generateTitle'), 'maker:regenerate-title': invoke('regenerateTitle'),
      'maker:predict-prompt': invoke('predict'), 'maker:working-status': invoke('working'),
    };
  },
} satisfies HostFamilyAssembly;

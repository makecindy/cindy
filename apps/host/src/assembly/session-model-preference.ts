import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { createSessionPreferenceWriter } from '../../../desktop/src/main/maker-ipc/sessionModelPreferenceCore.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

type Apply = ReturnType<typeof createSessionPreferenceWriter>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly applySessionModelPreference: Apply; }
}

export const sessionModelPreferenceAssembly = {
  family: 'session-model-preference',
  ports: { applySessionModelPreference: 'lazy' },
  resultFields: {},
  replyChannels: ['maker:set-session-model-pref'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind: ctx => ({
    'maker:set-session-model-pref': ([pref], request) => ctx.applySessionModelPreference(pref, request),
  }),
} satisfies HostFamilyAssembly;

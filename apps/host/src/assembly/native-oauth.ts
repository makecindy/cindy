import { createNativeOAuthGrants } from '../agent/wave4/nativeOAuthGrantCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const nativeOAuthChannels = [
  'maker:claude-oauth:login', 'maker:claude-oauth:cancel', 'maker:claude-oauth:logout',
  'maker:xai-oauth:login', 'maker:xai-oauth:cancel', 'maker:xai-oauth:logout',
] as const;

type Grant = ReturnType<typeof createNativeOAuthGrants>;
const result = { request: 'required', accepted: 'required' } satisfies ResultFields<ReturnType<Grant>>;

export const nativeOAuthFamily = {
  family: 'native-oauth',
  resultFields: Object.fromEntries(nativeOAuthChannels.map(channel => [channel, { result }])),
  bind(ctx) {
    const grant = createNativeOAuthGrants({ ...ctx, onCommitted: ctx.onNativeOAuthCommitted });
    return Object.fromEntries(nativeOAuthChannels.map(channel => {
      const handler: HostIpcBinding = ([command], caller) => grant(channel, caller, command as Parameters<Grant>[2]);
      return [channel, handler];
    }));
  },
  replyChannels: nativeOAuthChannels,
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;

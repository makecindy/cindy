import {
  MAKER_PROVIDER_AUTH_RESULT_FIELDS, makerProviderAuthIpcBindings, type MakerProviderAuthDeps,
} from '../ipc-bindings/maker-provider-auth.js';
import { nativeOAuthBindings, nativeOAuthChannels, nativeOAuthResultFields } from './native-oauth.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostClaudeOAuthAssemblyPorts = MakerProviderAuthDeps['claudeOAuth'];

declare module './family-ports.js' {
  interface HostFamilySources { readonly claudeOAuth: HostClaudeOAuthAssemblyPorts; }
}

export const makerProviderAuthFamily = {
  ports: { claudeOAuth: 'lazy' },
  family: 'maker-provider-auth',
  resultFields: { ...MAKER_PROVIDER_AUTH_RESULT_FIELDS, ...nativeOAuthResultFields },
  bind: ctx => ({ ...makerProviderAuthIpcBindings({ claudeOAuth: ctx.claudeOAuth }), ...nativeOAuthBindings(ctx) }),
  replyChannels: ['maker:claude-oauth:status', ...nativeOAuthChannels],
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;

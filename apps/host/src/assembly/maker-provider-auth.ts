import {
  MAKER_PROVIDER_AUTH_RESULT_FIELDS, makerProviderAuthIpcBindings, type MakerProviderAuthDeps,
} from '../ipc-bindings/maker-provider-auth.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostClaudeOAuthAssemblyPorts = MakerProviderAuthDeps['claudeOAuth'];

declare module './family-ports.js' {
  interface HostFamilySources { readonly claudeOAuth: HostClaudeOAuthAssemblyPorts; }
}

export const makerProviderAuthFamily = {
  ports: { claudeOAuth: 'lazy' },
  family: 'maker-provider-auth',
  resultFields: MAKER_PROVIDER_AUTH_RESULT_FIELDS,
  bind: ctx => makerProviderAuthIpcBindings({ claudeOAuth: ctx.claudeOAuth }),
  replyChannels: ['maker:claude-oauth:status'],
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;

import {
  MAKER_PROVIDER_AUTH_RESULT_FIELDS, makerProviderAuthIpcBindings, type MakerProviderAuthDeps,
} from '../ipc-bindings/maker-provider-auth.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

/** This profile's Anthropic binding and Claude CLI login status (ipc-bindings/maker-provider-auth.ts hostClaudeOAuthPorts). */
export type HostClaudeOAuthAssemblyPorts = MakerProviderAuthDeps['claudeOAuth'];

export const makerProviderAuthFamily: HostFamilyAssembly = {
  family: 'maker-provider-auth',
  resultFields: MAKER_PROVIDER_AUTH_RESULT_FIELDS,
  bind: ctx => makerProviderAuthIpcBindings({ claudeOAuth: ctx.claudeOAuth }),
  // A reply is written only while the owner and its generation are unchanged (the route's own check); a hold
  // alone does not refuse it.
  replyChannels: ['maker:claude-oauth:status'],
  replyScope: () => captureReplyIdentity(),
};

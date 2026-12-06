import {
  MAKER_PROVIDER_AUTH_RESULT_FIELDS, makerProviderAuthIpcBindings, type MakerProviderAuthDeps,
} from '../ipc-bindings/maker-provider-auth.js';
import type { HostFamilyAssembly } from './context.js';

/** This profile's Anthropic binding and Claude CLI login status (ipc-bindings/maker-provider-auth.ts hostClaudeOAuthPorts). */
export type HostClaudeOAuthAssemblyPorts = MakerProviderAuthDeps['claudeOAuth'];

export const makerProviderAuthFamily: HostFamilyAssembly = {
  family: 'maker-provider-auth',
  resultFields: MAKER_PROVIDER_AUTH_RESULT_FIELDS,
  bind: ctx => makerProviderAuthIpcBindings({ claudeOAuth: ctx.claudeOAuth }),
};

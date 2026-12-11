import { captureCompanionProfileReplyScope, companionProfileIpcBindings, type CompanionProfileIpcPorts } from '../ipc-bindings/companion-profile.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly companionProfile: CompanionProfileIpcPorts; }
}

export const companionProfileFamily = {
  family: 'companion-profile',
  ports: { companionProfile: 'lazy' },
  replyChannels: [
    'local-db:bots:create',
    'local-db:bots:create-canonical-session',
    'local-db:bots:history',
    'local-db:bots:search-history',
    'local-db:bots:owns-project',
    'local-db:bots:project-repository',
    'local-db:bots:retry-invitation',
  ],
  replyScope: ctx => captureCompanionProfileReplyScope(ctx.companionProfile),
  resultFields: {
    'local-db:bots:create-canonical-session': { result: {
      created: 'required', canonicalSessionId: 'required', session: 'required',
    } },
    'local-db:bots:search-history': { result: {
      query: 'required', querySyntaxVersion: 'optional', results: 'required',
      vectorUsed: 'required', vectorSkipReason: 'required', poolCapped: 'required',
    } },
  },
  bind: ctx => companionProfileIpcBindings(ctx.profileDir, ctx.companionProfile),
} satisfies HostFamilyAssembly;

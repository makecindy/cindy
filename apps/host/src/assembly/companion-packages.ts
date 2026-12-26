import type { HostCompanionPackagePorts } from '../agent/companion-packages.js';
import { companionPackagesIpcBindings } from '../ipc-bindings/companion-packages.js';
import { captureCompanionProfileReplyScope } from '../ipc-bindings/companion-profile.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly companionPackages: HostCompanionPackagePorts; }
}

export const companionPackagesFamily = {
  family: 'companion-packages',
  ports: { companionPackages: 'lazy' },
  replyChannels: ['companion-packages:invite', 'companion-packages:list', 'companion-packages:status'],
  replyScope: ctx => captureCompanionProfileReplyScope(ctx.companionProfile),
  resultFields: {},
  bind: ctx => companionPackagesIpcBindings(ctx.profileDir, ctx.companionProfile, ctx.companionPackages),
} satisfies HostFamilyAssembly;

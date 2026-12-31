import type { HostCompanionPackagePorts } from '../agent/companion-packages.js';
import { companionPackagesIpcBindings } from '../ipc-bindings/companion-packages.js';
import { captureCompanionProfileReplyScope } from '../ipc-bindings/companion-profile.js';
import type { HostFamilyAssembly } from './context.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly companionPackages: HostCompanionPackagePorts; }
}

type Shape = Record<string, 'required' | 'optional'>;
const result = (at: string): Record<string, Shape> => ({
  [at]: { requestId: 'required', botId: 'required', canonicalSessionId: 'optional', status: 'required', checks: 'required',
    saved: 'optional', savedEntryIds: 'optional' },
  [`${at}.checks[]`]: { entryId: 'required', status: 'required', message: 'optional', progress: 'optional' },
  [`${at}.checks[].progress`]: { saved: 'required', total: 'required' },
});
const source: Shape = { id: 'required', kind: 'required', name: 'required' };
const copy: Shape = { name: 'required', description: 'required', welcome: 'required', bubble: 'required', capabilities: 'required',
  skills: 'required', knowledge: 'required', remembers: 'required', routines: 'required', tools: 'required', itemNames: 'required' };
const lists = (at: string): Record<string, Shape> => ({
  [`${at}.capabilities[]`]: { icon: 'required', label: 'required' },
  [`${at}.skills[]`]: { name: 'required', description: 'required' },
  [`${at}.knowledge[]`]: { title: 'required', summary: 'required' },
  [`${at}.routines[]`]: { name: 'required', summary: 'required', cron: 'optional' },
  [`${at}.tools[]`]: { id: 'required', purpose: 'required' },
});

export const companionPackagesFamily = {
  family: 'companion-packages',
  ports: { companionPackages: 'lazy' },
  replyChannels: ['companion-import:grok-bot-guide', 'companion-import:import-grok-bot-text', 'companion-import:pick-grok-bot-file',
    'companion-import:preview', 'companion-import:sources', 'companion-import:start', 'companion-import:status', 'companion-packages:invite', 'companion-packages:list', 'companion-packages:status'],
  replyScope: ctx => captureCompanionProfileReplyScope(ctx.companionProfile),
  resultFields: {
    'companion-import:grok-bot-guide': { result: { installed: 'required', canOpenApp: 'required', prompt: 'required' } },
    'companion-import:import-grok-bot-text': { 'result[]': source },
    'companion-import:pick-grok-bot-file': { 'result[]': source },
    'companion-import:preview': {
      result: { id: 'required', source: 'required', name: 'required', avatarImageBase64: 'optional', entries: 'required',
        selectionRanges: 'optional', selectionChunks: 'optional' },
      'result.source': source,
      'result.entries[]': { id: 'required', category: 'required', name: 'required', description: 'optional', selected: 'required',
        enabled: 'optional', dependsOn: 'optional', exclusiveWith: 'optional', issues: 'optional', platform: 'optional', owner: 'optional' },
    },
    'companion-import:sources': { 'result[]': source },
    'companion-import:start': result('result'),
    'companion-import:status': result('result'),
    'companion-packages:invite': result('result'),
    'companion-packages:list': {
      'result[]': { packageId: 'required', packageVersion: 'required', packageHash: 'required', ...copy, avatar: 'required',
        requiredInputs: 'required', locales: 'required', installation: 'optional' },
      ...lists('result[]'), 'result[].locales[*]': copy, ...lists('result[].locales[*]'), ...result('result[].installation'),
    },
    'companion-packages:status': result('result'),
  },
  bind: ctx => companionPackagesIpcBindings(ctx.profileDir, ctx.companionProfile, ctx.companionPackages),
} satisfies HostFamilyAssembly;

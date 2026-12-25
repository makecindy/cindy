import type {
  HookWorkspacePrefs, HookWorkspaceProviderSourceEntry, SharedProjectPrefsView, TelegramHookBehaviorState,
} from '../../../desktop/src/shared/hookControlIpc.js';
import type { HostFamilyAssembly } from './context.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import { hookFields } from './wave4-im-settings.js';

const required = 'required', optional = 'optional';
const prefs = {
  result: { prefs: required } satisfies ResultFields<{ prefs: SharedProjectPrefsView }>,
  'result.prefs': { prefs: required } satisfies ResultFields<SharedProjectPrefsView>,
  'result.prefs.prefs[]': {
    teamId: optional, workspace: required, model: required, agentKind: required, effort: required, permissionMode: required,
  } satisfies ResultFields<Omit<HookWorkspacePrefs, 'worktreeMode'>>,
};
const prefsV2 = {
  result: { prefs: required } satisfies ResultFields<{ prefs: SharedProjectPrefsView }>,
  'result.prefs': { prefs: required } satisfies ResultFields<SharedProjectPrefsView>,
  'result.prefs.prefs[]': {
    teamId: optional, workspace: required, model: required, agentKind: required, effort: required, permissionMode: required,
    worktreeMode: optional,
  } satisfies ResultFields<HookWorkspacePrefs>,
};
const sources = {
  result: { entries: required } satisfies ResultFields<{ entries: HookWorkspaceProviderSourceEntry[] }>,
  'result.entries[]': {
    channel: required, teamId: required, workspace: required, providerId: required, agentDeviceId: optional, modelGroup: optional,
  } satisfies ResultFields<HookWorkspaceProviderSourceEntry>,
};
const behavior = {
  result: { behavior: required } satisfies ResultFields<{ behavior: TelegramHookBehaviorState }>,
  'result.behavior': {
    bindingId: required, bound: required, emojiReactions: required, replyQuoteDm: required,
    replyQuoteGroup: required, groupActivation: required,
  } satisfies ResultFields<TelegramHookBehaviorState>,
};

export const hookControlsFamily = {
  family: 'hook-controls',
  nativeOwnerPushChannels: [
    'maker:hook-control:shared-prefs-changed',
    'maker:hook-control:telegram-behavior-changed',
    'maker:hook-control:workspace-provider-source-changed',
  ],
  resultFields: {
    'maker:hook-control:set-lifecycle-announcement': hookFields,
    'maker:hook-control:set-slack-communications': hookFields,
    'maker:hook-control:set-x-companion': hookFields,
    'maker:hook-control:shared-prefs-get': prefs,
    'maker:hook-control:shared-prefs-get:v2': prefsV2,
    'maker:hook-control:shared-prefs-set': prefs,
    'maker:hook-control:shared-prefs-set:v2': prefsV2,
    'maker:hook-control:telegram-behavior-set': behavior,
    'maker:hook-control:telegram-group-activation-set': behavior,
    'maker:hook-control:workspace-provider-source-set': sources,
  },
  bind(ctx) {
    const command = (channel: string): HostIpcBinding => (args, caller) => ctx.imSettings(caller, channel, args);
    return {
      'maker:hook-control:set-lifecycle-announcement': command('maker:hook-control:set-lifecycle-announcement'),
      'maker:hook-control:set-slack-communications': command('maker:hook-control:set-slack-communications'),
      'maker:hook-control:set-x-companion': command('maker:hook-control:set-x-companion'),
      'maker:hook-control:shared-prefs-get': command('maker:hook-control:shared-prefs-get'),
      'maker:hook-control:shared-prefs-get:v2': command('maker:hook-control:shared-prefs-get:v2'),
      'maker:hook-control:shared-prefs-set': command('maker:hook-control:shared-prefs-set'),
      'maker:hook-control:shared-prefs-set:v2': command('maker:hook-control:shared-prefs-set:v2'),
      'maker:hook-control:telegram-behavior-set': command('maker:hook-control:telegram-behavior-set'),
      'maker:hook-control:telegram-group-activation-set': command('maker:hook-control:telegram-group-activation-set'),
      'maker:hook-control:workspace-provider-source-set': command('maker:hook-control:workspace-provider-source-set'),
    };
  },
} satisfies HostFamilyAssembly;

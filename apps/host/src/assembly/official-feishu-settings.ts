import {
  listOfficialFeishuGroups,
  setOfficialFeishuGroupSettings,
} from '../../../desktop/src/main/hook-control/officialSettingsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { HOOK_CONTROL_INVOKE } from '../../../desktop/src/shared/hookControlIpc.js';
import type { HostFamilyAssembly } from './context.js';
import type { HostOfficialSettings } from './im-official.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly officialFeishuSettings?: () => HostOfficialSettings | null; }
  interface HostFamilyPorts { readonly officialFeishuSettings: HostFamilySources['officialFeishuSettings']; }
}

export const officialFeishuSettingsAssembly = {
  family: 'official-feishu-settings',
  ports: { officialFeishuSettings: 'eager' },
  replyChannels: [HOOK_CONTROL_INVOKE.FEISHU_GROUPS_LIST, HOOK_CONTROL_INVOKE.FEISHU_GROUP_SETTINGS_SET],
  replyScope(ctx) {
    const current = () => {
      try { return ctx.officialFeishuSettings?.() ?? null; }
      catch { return null; }
    };
    const scope = current();
    return () => scope !== null && current()?.manager === scope.manager;
  },
  resultFields: {
    [HOOK_CONTROL_INVOKE.FEISHU_GROUPS_LIST]: {
      result: { groups: 'required', hook: 'optional' },
      'result.groups[]': { chatId: 'required', name: 'required' },
    },
    [HOOK_CONTROL_INVOKE.FEISHU_GROUP_SETTINGS_SET]: { result: { hook: 'required' } },
  },
  bind(ctx) {
    const enter = () => {
      const scope = ctx.officialFeishuSettings?.();
      if (!scope) throwIpcError('UNSUPPORTED_CAPABILITY', 'Official Feishu settings are unavailable');
      scope.assertCurrent();
      return scope;
    };
    return {
      [HOOK_CONTROL_INVOKE.FEISHU_GROUPS_LIST]: ([payload]) => {
        const scope = enter();
        return listOfficialFeishuGroups(scope.store, scope.manager, payload, scope.assertCurrent);
      },
      [HOOK_CONTROL_INVOKE.FEISHU_GROUP_SETTINGS_SET]: ([payload]) => {
        const scope = enter();
        return setOfficialFeishuGroupSettings(scope.store, scope.manager, payload, scope.assertCurrent);
      },
    };
  },
} satisfies HostFamilyAssembly;

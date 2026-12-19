import {
  addOfficialBinding,
  addOfficialProject,
  changeCompanionBinding,
  listOfficialFeishuGroups,
  setOfficialFeishuGroupSettings,
  parseProviderCompanionChange,
  rebindOfficialTeam,
  requireTeamId,
  revokeOfficialProviderBinding,
  revokeOfficialTeam,
  setOfficialProviderDefaultWorkspace,
  setOfficialProviderEnabled,
  setSlackHookEnabled,
  type OfficialSettingsManager,
  type OfficialSettingsStore,
} from '../../../desktop/src/main/hook-control/officialSettingsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { HOOK_CONTROL_INVOKE, type SlackHookView } from '../../../desktop/src/shared/hookControlIpc.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import type { ImWriterAdmission } from '../official-settings-file.js';
import type { HostFamilyAssembly } from './context.js';

export const IM_OFFICIAL_CHANNELS = [
  HOOK_CONTROL_INVOKE.GET,
  HOOK_CONTROL_INVOKE.SET_ENABLED,
  HOOK_CONTROL_INVOKE.SET_PROVIDER_ENABLED,
  HOOK_CONTROL_INVOKE.SET_PROVIDER_COMPANION,
  HOOK_CONTROL_INVOKE.SET_PROVIDER_DEFAULT_WORKSPACE,
  HOOK_CONTROL_INVOKE.ADD_PROJECT,
  HOOK_CONTROL_INVOKE.ADD_BINDING,
  HOOK_CONTROL_INVOKE.PROVIDER_BIND_REVOKE,
  HOOK_CONTROL_INVOKE.REBIND_TEAM,
  HOOK_CONTROL_INVOKE.REVOKE_TEAM,
] as const;

export interface HostOfficialSettings {
  store: OfficialSettingsStore;
  manager: OfficialSettingsManager;
  assertCurrent(): void;
}

export interface ImOfficialPorts {
  admission(): ImWriterAdmission | null;
  settings(): HostOfficialSettings | null;
  captureOwner(): () => void;
  requireCompanion(botId: string): Promise<unknown>;
  registerProject(directory: string): Promise<{ ok: true } | { ok: false; message: string }>;
  syncProjectWorkspaces(assertCurrent: () => void): Promise<void>;
  broadcast(view: SlackHookView): void;
}

interface OfficialScope {
  readonly settings: HostOfficialSettings;
  assertSame(): void;
}

export function createImOfficialBindings(ports: ImOfficialPorts): Record<(typeof IM_OFFICIAL_CHANNELS)[number], HostIpcBinding> {
  const enter = (): OfficialScope => {
    const lease = ports.admission();
    if (!lease) throwIpcError('UNSUPPORTED_CAPABILITY', 'Official IM settings are still managed by Desktop');
    lease.assertCurrent();
    const settings = ports.settings();
    if (!settings) throwIpcError('HOOK_NOT_CONNECTED', 'Official IM settings are not ready');
    settings.assertCurrent();
    const assertSame = () => {
      lease.assertCurrent();
      if (ports.settings()?.store !== settings.store) throwIpcError('PRECONDITION_FAILED', 'Official IM settings changed');
      settings.assertCurrent();
    };
    return { settings, assertSame };
  };
  const settled = <T>(scope: OfficialScope, value: T): T => {
    scope.assertSame();
    return value;
  };
  return {
    [HOOK_CONTROL_INVOKE.GET]: () => ({ hook: enter().settings.manager.snapshot() }),
    [HOOK_CONTROL_INVOKE.SET_ENABLED]: ([payload]) => setSlackHookEnabled(enter().settings.manager, payload),
    [HOOK_CONTROL_INVOKE.SET_PROVIDER_ENABLED]: ([payload]) => setOfficialProviderEnabled(enter().settings.manager, payload),
    [HOOK_CONTROL_INVOKE.PROVIDER_BIND_REVOKE]: ([payload]) => revokeOfficialProviderBinding(enter().settings.manager, payload),
    [HOOK_CONTROL_INVOKE.SET_PROVIDER_DEFAULT_WORKSPACE]: ([payload]) => {
      const { store, manager } = enter().settings;
      return setOfficialProviderDefaultWorkspace(store, manager, payload);
    },
    [HOOK_CONTROL_INVOKE.ADD_BINDING]: () => addOfficialBinding(enter().settings.manager),
    [HOOK_CONTROL_INVOKE.REBIND_TEAM]: ([payload]) => {
      const { manager } = enter().settings;
      return rebindOfficialTeam(manager, requireTeamId(payload));
    },
    [HOOK_CONTROL_INVOKE.REVOKE_TEAM]: async ([payload]) => {
      const scope = enter();
      const result = await revokeOfficialTeam(scope.settings.manager, requireTeamId(payload), scope.assertSame);
      return settled(scope, result);
    },
    [HOOK_CONTROL_INVOKE.SET_PROVIDER_COMPANION]: async ([payload]) => {
      const scope = enter();
      const change = parseProviderCompanionChange(payload);
      const hook = await changeCompanionBinding({
        requireAvailable: () => { scope.assertSame(); },
        captureAccount: () => {
          const assertOwner = ports.captureOwner();
          return () => { assertOwner(); scope.assertSame(); };
        },
        instances: () => { scope.assertSame(); return scope.settings; },
        requireCompanion: botId => ports.requireCompanion(botId),
        broadcast: view => ports.broadcast(view),
      }, change);
      return { hook };
    },
    [HOOK_CONTROL_INVOKE.ADD_PROJECT]: async ([payload]) => {
      const scope = enter();
      const assertOwner = ports.captureOwner();
      const assertCurrent = () => { assertOwner(); scope.assertSame(); };
      return addOfficialProject({
        register: async directory => {
          assertCurrent();
          const result = await ports.registerProject(directory);
          assertCurrent();
          return result;
        },
        syncWorkspaces: async () => {
          assertCurrent();
          await ports.syncProjectWorkspaces(assertCurrent);
          scope.assertSame();
        },
        isOwnerCurrent: () => {
          try {
            assertOwner();
            return true;
          } catch {
            return false;
          }
        },
        view: () => {
          scope.assertSame();
          return scope.settings.manager.snapshot();
        },
      }, payload);
    },
  };
}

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

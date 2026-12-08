import type { SettingsTarget, SettingsTargetApi } from '@/components/settings/settingsTarget';
import {
  CLOUD_HOOK_PROVIDER_ACTION_URL,
  CLOUD_IM_SETTINGS_CHANNEL,
  cloudImSettingsReplySchema,
  type CloudImSettingsCall,
} from '../../../shared/cloudImSettings';
import type { NeutralHookProvider, SlackHookView } from '../../../shared/hookControlIpc';
import { isForeground, onForegroundChange } from './foreground';
import { openCloudExternal } from './openCloudExternal';

type HookControl = SettingsTargetApi['hookControl'];
type HookReply = { hook: SlackHookView };

export interface CloudImAuthorization {
  start(
    request:
      | { kind: 'slack' }
      | { kind: 'slack-rebind'; teamId: string }
      | { kind: 'slack-communications'; teamId: string }
      | { kind: 'provider'; provider: NeutralHookProvider },
  ): Promise<void>;
  cancel(card: 'slack' | NeutralHookProvider): Promise<boolean>;
  canAuthorizeProvider?(provider: NeutralHookProvider): boolean;
  canAuthorizeSlackCommunications?(teamId: string): boolean;
}

export function createCloudImCaller(deviceId: string) {
  let generation: number | null = null;
  return async function call<T = unknown>(name: CloudImSettingsCall, ...args: unknown[]): Promise<T> {
    const raw = await window.electronAPI.deviceLink.invoke(deviceId, CLOUD_IM_SETTINGS_CHANNEL, [
      { call: name, args },
    ]);
    const reply = cloudImSettingsReplySchema.parse(raw);
    if (generation !== null && reply.ownerGeneration !== generation)
      throw new Error('[OWNER_CHANGED] the instance account changed');
    generation = reply.ownerGeneration;
    return reply.result as T;
  };
}

const POLL_MS = 5_000;

export type CloudImTarget = SettingsTarget & {
  call: ReturnType<typeof createCloudImCaller>;
  setActive(active: boolean): void;
};

export function createCloudImTarget(
  deviceId: string,
  deps: {
    authorization: CloudImAuthorization;
    pickDirectory(): Promise<string | null>;
  },
): CloudImTarget {
  const call = createCloudImCaller(deviceId);
  const get = () => call<HookReply>('maker:hook-control:get');
  const after = async (action: () => Promise<unknown>): Promise<HookReply> => {
    await action();
    return get();
  };
  const statusListeners = new Set<(view: SlackHookView) => void>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopFollowingWindow: (() => void) | null = null;
  let polling = false;
  let last = '';
  let active = true;
  const poll = () => {
    if (polling || !isForeground()) return;
    polling = true;
    void get()
      .then(({ hook }) => {
        const serialized = JSON.stringify(hook);
        if (serialized === last || !statusListeners.size) return;
        last = serialized;
        for (const listener of statusListeners) listener(hook);
      })
      .catch(() => {})
      .finally(() => {
        polling = false;
      });
  };
  const sync = () => {
    const listening = active && statusListeners.size > 0;
    if (listening)
      stopFollowingWindow ??= onForegroundChange((foreground) => {
        sync();
        if (foreground) poll();
      });
    else if (stopFollowingWindow) {
      stopFollowingWindow();
      stopFollowingWindow = null;
    }
    if (listening && isForeground()) timer ??= setInterval(poll, POLL_MS);
    else if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  const onStatusChanged: HookControl['onStatusChanged'] = (listener) => {
    statusListeners.add(listener);
    sync();
    return () => {
      statusListeners.delete(listener);
      if (!statusListeners.size) last = '';
      sync();
    };
  };
  const setActive = (next: boolean) => {
    if (active === next) return;
    active = next;
    sync();
    if (active && statusListeners.size) poll();
  };
  const quiet = () => () => {};
  const hookControl: HookControl = {
    get,
    setEnabled: (enabled) =>
      enabled
        ? after(() => deps.authorization.start({ kind: 'slack' }))
        : call('maker:hook-control:set-enabled', { enabled: false }),
    setLifecycleAnnouncement: (enabled) =>
      call('maker:hook-control:set-lifecycle-announcement', { enabled }),
    setProviderEnabled: async (provider, enabled) => {
      if (
        enabled &&
        deps.authorization.canAuthorizeProvider?.(provider) !== false &&
        (await get()).hook[provider].binding?.state !== 'confirmed'
      )
        return after(() => deps.authorization.start({ kind: 'provider', provider }));
      return call('maker:hook-control:set-provider-enabled', { provider, enabled });
    },
    addProject: (directory) => call('maker:hook-control:add-project', { directory }),
    setXCompanion: () => Promise.reject(new Error('[UNSUPPORTED] teammates are set on the instance')),
    setProviderDefaultWorkspace: (provider, alias) =>
      call('maker:hook-control:set-provider-default-workspace', { provider, alias }),
    bindStart: async () => {
      await deps.authorization.start({ kind: 'slack' });
      return { ok: true as const };
    },
    bindRevoke: async () => {
      await call('maker:hook-control:set-enabled', { enabled: false });
      return { ok: true as const };
    },
    addBinding: () => after(() => deps.authorization.start({ kind: 'slack' })),
    rebindTeam: (teamId) => after(() => deps.authorization.start({ kind: 'slack-rebind', teamId })),
    setSlackCommunications: (teamId, enabled) =>
      enabled && deps.authorization.canAuthorizeSlackCommunications?.(teamId) !== false
        ? after(() => deps.authorization.start({ kind: 'slack-communications', teamId }))
        : call('maker:hook-control:set-slack-communications', { teamId, enabled }),
    revokeTeam: (teamId) => call('maker:hook-control:revoke-team', { teamId }),
    cancelPendingBind: async () =>
      (await deps.authorization.cancel('slack')) ? get() : call('maker:hook-control:cancel-pending-bind'),
    providerBindStart: (provider) =>
      after(() => deps.authorization.start({ kind: 'provider', provider })),
    providerBindSelect: (provider) => call('maker:hook-control:provider-bind-select', { provider }),
    providerBindCancel: async (provider) =>
      (await deps.authorization.cancel(provider))
        ? get()
        : call('maker:hook-control:provider-bind-cancel', { provider }),
    providerBindRevoke: (provider) => call('maker:hook-control:provider-bind-revoke', { provider }),
    openProviderAction: async (provider, action) => {
      await openCloudExternal(async () => {
        const { url } = await call<{ url: string }>(CLOUD_HOOK_PROVIDER_ACTION_URL, { provider, action });
        return url;
      });
      return { ok: true as const };
    },
    getSharedProjectPrefs: () => call('maker:hook-control:shared-prefs-get'),
    setSharedProjectPrefs: (workspace, patch) =>
      call('maker:hook-control:shared-prefs-set', { workspace, patch }),
    getTelegramBehavior: (bindingId) => call('maker:hook-control:telegram-behavior-get', { bindingId }),
    setTelegramBehavior: (bindingId, patch) =>
      call('maker:hook-control:telegram-behavior-set', { bindingId, patch }),
    listTelegramGroups: (bindingId) => call('maker:hook-control:telegram-groups-list', { bindingId }),
    setTelegramGroupActivation: (bindingId, chatId, mode) =>
      call('maker:hook-control:telegram-group-activation-set', { bindingId, chatId, mode }),
    getWorkspaceProviderSources: () => call('maker:hook-control:workspace-provider-source-get'),
    setWorkspaceProviderSource: (payload) =>
      call('maker:hook-control:workspace-provider-source-set', payload),
    onWorkspaceProviderSourcesChanged: quiet,
    onSharedProjectPrefsChanged: quiet,
    onTelegramBehaviorChanged: quiet,
    onStatusChanged,
  };
  return {
    deviceId,
    call,
    setActive,
    api: {
      hookControl,
      telegramBot: {
        getBehavior: () => call('telegramBot:get-behavior'),
        setBehavior: (patch) => call('telegramBot:set-behavior', patch),
        getPersona: () => call('telegramBot:get-persona'),
        setPersona: (payload) => call('telegramBot:set-persona', payload),
        listGroups: () => call('telegramBot:list-groups'),
        setGroupActivation: (payload) => call('telegramBot:set-group-activation', payload),
      },
      imDefaultSettingsGet: (channel) => call('maker:im-default-settings:get', channel),
      showOpenDirectoryDialog: async () => {
        const path = await deps.pickDirectory();
        return path ? { canceled: false, path } : { canceled: true };
      },
    },
  };
}

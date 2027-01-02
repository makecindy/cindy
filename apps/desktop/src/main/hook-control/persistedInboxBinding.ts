import path from 'node:path';
import { createHookBindingStore } from './bindings.js';
import { inboxLocationAllowed, type HookInboxLocation } from './inboxBinding.js';
import { createSlackHookStore, type SlackHookConfigState } from './store.js';

export { registerPersistedInboxBinding } from './inboxBinding.js';

interface InboxScope {
  root: string;
  fingerprint: string;
  settingsFile: string;
}

export function createPersistedInboxBinding(
  scope: () => InboxScope | null,
  dialogueRoots: () => readonly string[],
  log: { warn(message: string): void },
) {
  function open({ root, fingerprint, settingsFile }: InboxScope) {
    const bindings = createHookBindingStore({ filePath: path.join(root, 'hook-bindings.json'), log });
    const settings = createSlackHookStore({
      filePath: path.join(root, settingsFile), defaultUrl: () => '', log: { info() {}, warn: message => log.warn(message) },
    });
    let config: SlackHookConfigState | null | undefined;
    let dialogues: readonly string[] | undefined;
    return (sessionId: string, location: HookInboxLocation) => {
      const rows = bindings.findBySession?.(sessionId, false, true);
      if (!rows?.length) return false;
      if (config === undefined) {
        config = settings.readInbox(fingerprint);
        queueMicrotask(() => { config = undefined; dialogues = undefined; });
      }
      if (!config) return false;
      const enabled = {
        slack: config.enabled, telegram: config.telegramEnabled, feishu: config.feishuEnabled,
        discord: config.discordEnabled, x: config.xEnabled, wecom: config.wecomEnabled,
        dingtalk: config.dingtalkEnabled, taptap: config.taptapEnabled,
      };
      const bound = (Object.keys(enabled) as Array<keyof typeof enabled>).some(provider =>
        enabled[provider] && !config?.companionBotIds?.[provider] &&
        rows.some(row => row.connectionId === 'slack:' + fingerprint + ':' + provider && row.externalKey.trim()));
      return bound && inboxLocationAllowed(location, Object.values(config.workspaces), dialogues ??= dialogueRoots(),
        Object.values(config.removedProjects ?? {}));
    };
  }

  let cache: { scope: InboxScope; check: ReturnType<typeof open> } | undefined;
  return (sessionId: string, location: HookInboxLocation): boolean => {
    try {
      const current = scope();
      if (!current) {
        cache = undefined;
        return false;
      }
      if (!cache || cache.scope.root !== current.root || cache.scope.fingerprint !== current.fingerprint ||
        cache.scope.settingsFile !== current.settingsFile) {
        cache = { scope: current, check: open(current) };
      }
      return cache.check(sessionId, location);
    } catch {
      log.warn('Could not verify the inbox hook binding.');
      return false;
    }
  };
}

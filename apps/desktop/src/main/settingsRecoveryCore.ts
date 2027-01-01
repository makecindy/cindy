import { onSettingsFileRecovered } from './maker-host/override-settings-file.js';

const ANNOUNCE_DELAY_MS = 100;

const NOT_SHOWN = new Set([
  'app session', 'bot-im-connections', 'channel-shared-sessions', 'ghost-pick-grants', 'ghost-recent-usage',
  'ghost-recommendations', 'ghost-unread', 'group-reply-follows', 'imessage-steering', 'legal-terms',
  'network-recovery', 'openai-account-health', 'plugin-forge-auto-consent', 'plugin-im-connections',
  'project-auto-icons', 'provider-group-bindings', 'provider-group-released', 'provider-group-remote-bindings',
  'provider-group-session-prefs', 'provider-group-usage-seq', 'provider-share-approval-windows',
  'remote-plugin-icons-cache', 'remote-project-auto-icons', 'remote viewer', 'remote viewer resolution',
  'scheduled billing holds', 'setup-migration', 'startup interrupted notices',
  'subscription-upgrade-split-repairs', 'usage-limit-recovery', 'worker project history',
]);

export interface SettingsRecoveryPorts {
  refreshOne: Readonly<Record<string, () => void>>;
  providersChanged(): void;
  settingsPageChanged(): void;
  failed(label: string, error: unknown): void;
}

export function refreshAfterSettingsRecovery(ports: SettingsRecoveryPorts): () => void {
  const recovered = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = (label: string, refresh: (() => void) | undefined) => {
    try { refresh?.(); } catch (error) { ports.failed(label, error); }
  };
  const stop = onSettingsFileRecovered((label) => {
    if (NOT_SHOWN.has(label)) return;
    recovered.add(label);
    timer ??= setTimeout(() => {
      timer = null;
      const labels = [...recovered];
      recovered.clear();
      for (const name of labels) {
        if (Object.hasOwn(ports.refreshOne, name)) run(name, ports.refreshOne[name]);
      }
      run('providers', ports.providersChanged);
      run('settings page', ports.settingsPageChanged);
    }, ANNOUNCE_DELAY_MS);
    timer.unref?.();
  });
  return () => {
    stop();
    if (timer) clearTimeout(timer);
  };
}

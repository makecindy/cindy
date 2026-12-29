export const PUBLIC_SLACK_PLUGIN_ID = 'slack';

export const SLACK_OAUTH_BROKER_SLUG = 'slack';

export interface SlackPluginState {
  id: string;
  enabled?: boolean;
}

export function hasEnabledSlackPlugin(plugins: readonly SlackPluginState[]): boolean {
  return plugins.some((plugin) => plugin.id === PUBLIC_SLACK_PLUGIN_ID && plugin.enabled !== false);
}

export const PUBLIC_FEISHU_PLUGIN_ID = 'feishu';
export const LEGACY_FEISHU_PLUGIN_ID = 'xd-feishu';

export const FEISHU_PLUGIN_IDS = [PUBLIC_FEISHU_PLUGIN_ID, LEGACY_FEISHU_PLUGIN_ID] as const;

export type FeishuPluginId = (typeof FEISHU_PLUGIN_IDS)[number];

export interface FeishuPluginState {
  id: string;
  enabled?: boolean;
}

export function resolveFeishuPluginId(plugins: readonly FeishuPluginState[]): FeishuPluginId {
  const installed = FEISHU_PLUGIN_IDS.filter((id) => plugins.some((plugin) => plugin.id === id));
  const enabled = installed.find((id) =>
    plugins.some((plugin) => plugin.id === id && plugin.enabled !== false),
  );
  return enabled ?? installed[0] ?? LEGACY_FEISHU_PLUGIN_ID;
}

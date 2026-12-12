export const GITHUB_READ_CHANNEL = 'git-context:github-read';
export const GITHUB_MANAGE_PLUGIN_PRS_METHOD = 'manage_plugin_session_prs';
export const GITHUB_PLUGIN_ORIGIN_CAPABILITY = 'github-plugin-origin-v1';

export function isGithubPluginWriteInvoke(channel: string, args: unknown): boolean {
  return channel === GITHUB_READ_CHANNEL && Array.isArray(args)
    && (args[0] as { method?: unknown } | null)?.method === GITHUB_MANAGE_PLUGIN_PRS_METHOD;
}

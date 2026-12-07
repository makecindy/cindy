/** Parse the official account origin once; callers validate their own URL paths. */
export function parseCopilotAccountUrl(value: string): URL | undefined {
  let url: URL;
  try { url = new URL(value); } catch { return undefined; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password
    || !/^(?:api\.(?:(?:individual|business|enterprise)\.)?githubcopilot\.com|copilot-api\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/.test(url.hostname)) return undefined;
  return url;
}

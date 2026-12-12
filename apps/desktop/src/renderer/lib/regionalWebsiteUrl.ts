const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

function parseWebsiteUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:') return url;
    return url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname) ? url : null;
  } catch {
    return null;
  }
}

const WEBSITE_HOST_ALIASES: Record<string, string> = {
  'cindy.com.cn': 'cindy.cn',
  'www.cindy.com.cn': 'cindy.cn',
  'www.cindy.cn': 'cindy.cn',
  'www.cindy.app': 'cindy.app',
};

export function regionalWebsiteUrl(websiteUrl: string): URL | null {
  const website = parseWebsiteUrl(websiteUrl);
  if (!website) return null;

  const canonicalHost = WEBSITE_HOST_ALIASES[website.hostname];
  if (canonicalHost) website.hostname = canonicalHost;
  return website;
}

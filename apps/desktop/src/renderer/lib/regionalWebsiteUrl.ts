const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

/**
 * https 之外只放行本机回环 —— `config/endpoint.dev.json.example` 的
 * `websiteUrl` 是 `http://localhost:3000`,开发机不该看到一个禁用的二维码;
 * 但公网 http 仍然拒绝,免得区域配置被改成明文站点。
 */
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

/**
 * 官网 CN 主站是 `cindy.cn`,打包配置里的 `cindy.com.cn` 只是会 302 过去的别名。
 * 二维码是给手机扫的,直接给最终地址少一跳,也避免手机上先闪一下跳转页。
 */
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

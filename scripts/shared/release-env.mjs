export function resolveReleaseCdnBaseUrl(releaseRegion = 'cn') {
  const envName =
    { global: 'XDT_GLOBAL_CDN_BASE_URL', dev: 'XDT_DEVCH_CDN_BASE_URL' }[releaseRegion] ??
    'XDT_CDN_BASE_URL';
  const raw = process.env[envName]?.trim();
  if (!raw) {
    throw new Error(`缺少发布 CDN 配置: 请设置 ${envName}`);
  }
  return raw.replace(/\/+$/, '');
}

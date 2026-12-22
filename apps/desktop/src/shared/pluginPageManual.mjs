export const PLUGIN_PAGE_MANUAL_SKILL_PATH =
  'cindy-plugin-creator/references/examples/interactive-pages/PAGE-GENERATION.md';

export function assertPluginPageManualVersion(version) {
  if (
    typeof version !== 'string'
    || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/.test(version)
    || version.includes('..')
  ) {
    throw new Error(`页面手册路径需要 x.y.z（可带预发布后缀）的客户端版本号，收到: ${String(version)}`);
  }
  if (version === '0.0.0' || version.startsWith('0.0.0-')) {
    throw new Error(`${version} 是仓库占位 / 开发版版本，没有发布的手册；请传本次发版的真实版本号`);
  }
}

export function pluginPageManualCdnPath(version, sha256) {
  assertPluginPageManualVersion(version);
  if (typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error(`页面手册路径需要小写十六进制 sha256，收到: ${String(sha256)}`);
  }
  return `mcp-apps/manual/${version}/${sha256}.md`;
}

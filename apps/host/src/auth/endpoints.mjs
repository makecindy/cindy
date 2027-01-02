import fs from 'node:fs';
import path from 'node:path';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

/**
 * @param {'cn' | 'global'} region
 * @param {string} [overrideDir]
 * @returns {{ authApiBaseUrl: string, websiteUrl?: string, cloudInstanceApiBaseUrl?: string, deviceLinkApiBaseUrl?: string, oauthBrokerApiBaseUrl?: string, modelAccessApiBaseUrl?: string, shareBaseUrl?: string, agentNetApiBaseUrl?: string, chatApiBaseUrl?: string, ossApiBaseUrl?: string, cdnBaseUrl?: string, cindySkillHubApiBaseUrl?: string, pluginApiBaseUrl?: string, webhookApiBaseUrl?: string, slackHookWsUrl?: string, xHookWsUrl?: string, telegramHookWsUrl?: string, feishuHookWsUrl?: string, discordHookWsUrl?: string, wecomHookWsUrl?: string, dingtalkHookWsUrl?: string, taptapHookWsUrl?: string }}
 */
export function readAuthEndpoints(region, overrideDir = process.env.CINDY_HOST_ENDPOINT_DIR) {
  const dir = overrideDir?.trim() || hostRuntimeLayout().configDir;
  const file = path.join(dir, region === 'cn' ? 'endpoint.json' : 'endpoint.global.json');
  return parseAuthEndpoints(fs.readFileSync(file, 'utf8'), file);
}

function parseAuthEndpoints(text, file) {
  const manifest = JSON.parse(text);
  const base = manifest.authApiBaseUrl;
  if (typeof base !== 'string' || !/^https:\/\//.test(base)) {
    throw new Error(`endpoint manifest has no usable authApiBaseUrl: ${file}`);
  }
  const websiteUrl = trustedServiceUrl(manifest.websiteUrl);
  const readHookUrl = value => {
    if (typeof value !== 'string' || !value) return undefined;
    try {
      const url = new URL(value);
      if (url.protocol === 'wss:' && !url.username && !url.password && !url.search && !url.hash) {
        return url.href;
      }
    } catch { }
    return undefined;
  };
  const slackHookWsUrl = readHookUrl(manifest.slackHookWsUrl);
  const xHookWsUrl = readHookUrl(manifest.xHookWsUrl);
  const telegramHookWsUrl = readHookUrl(manifest.telegramHookWsUrl);
  const feishuHookWsUrl = readHookUrl(manifest.feishuHookWsUrl);
  const discordHookWsUrl = readHookUrl(manifest.discordHookWsUrl);
  const wecomHookWsUrl = readHookUrl(manifest.wecomHookWsUrl);
  const dingtalkHookWsUrl = readHookUrl(manifest.dingtalkHookWsUrl);
  const taptapHookWsUrl = readHookUrl(manifest.taptapHookWsUrl);
  return {
    authApiBaseUrl: base,
    ...(websiteUrl ? { websiteUrl } : {}),
    ...(typeof manifest.cloudInstanceApiBaseUrl === 'string' && manifest.cloudInstanceApiBaseUrl
      ? { cloudInstanceApiBaseUrl: manifest.cloudInstanceApiBaseUrl } : {}),
    ...(slackHookWsUrl ? { slackHookWsUrl } : {}),
    ...(xHookWsUrl ? { xHookWsUrl } : {}),
    ...(telegramHookWsUrl ? { telegramHookWsUrl } : {}),
    ...(feishuHookWsUrl ? { feishuHookWsUrl } : {}),
    ...(discordHookWsUrl ? { discordHookWsUrl } : {}),
    ...(wecomHookWsUrl ? { wecomHookWsUrl } : {}),
    ...(dingtalkHookWsUrl ? { dingtalkHookWsUrl } : {}),
    ...(taptapHookWsUrl ? { taptapHookWsUrl } : {}),
    ...(typeof manifest.cindySkillHubApiBaseUrl === 'string' && /^https:\/\//.test(manifest.cindySkillHubApiBaseUrl)
      ? { cindySkillHubApiBaseUrl: manifest.cindySkillHubApiBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.pluginApiBaseUrl === 'string' && /^https:\/\//.test(manifest.pluginApiBaseUrl)
      ? { pluginApiBaseUrl: manifest.pluginApiBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.webhookApiBaseUrl === 'string' && /^https:\/\//.test(manifest.webhookApiBaseUrl)
      ? { webhookApiBaseUrl: manifest.webhookApiBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.chatApiBaseUrl === 'string' && /^https:\/\//.test(manifest.chatApiBaseUrl)
      ? { chatApiBaseUrl: manifest.chatApiBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.ossApiBaseUrl === 'string' && /^https:\/\//.test(manifest.ossApiBaseUrl)
      ? { ossApiBaseUrl: manifest.ossApiBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.cdnBaseUrl === 'string' && /^https:\/\//.test(manifest.cdnBaseUrl)
      ? { cdnBaseUrl: manifest.cdnBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.oauthBrokerApiBaseUrl === 'string' && /^https:\/\//.test(manifest.oauthBrokerApiBaseUrl)
      ? { oauthBrokerApiBaseUrl: manifest.oauthBrokerApiBaseUrl } : {}),
    ...(typeof manifest.deviceLinkApiBaseUrl === 'string' && /^https:\/\//.test(manifest.deviceLinkApiBaseUrl)
      ? { deviceLinkApiBaseUrl: manifest.deviceLinkApiBaseUrl } : {}),
    ...(typeof manifest.modelAccessApiBaseUrl === 'string' && /^https:\/\//.test(manifest.modelAccessApiBaseUrl)
      ? { modelAccessApiBaseUrl: manifest.modelAccessApiBaseUrl } : {}),
    ...(typeof manifest.shareBaseUrl === 'string' && /^https:\/\//.test(manifest.shareBaseUrl)
      ? { shareBaseUrl: manifest.shareBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof manifest.agentNetApiBaseUrl === 'string' && /^https:\/\//.test(manifest.agentNetApiBaseUrl)
      ? { agentNetApiBaseUrl: manifest.agentNetApiBaseUrl.replace(/\/+$/, '') } : {}),
  };
}

export function createModelMarketEndpointReader(region, configDir) {
  let cached;
  const identity = s => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
  return () => {
    try {
      const dir = process.env.CINDY_HOST_ENDPOINT_DIR?.trim() || configDir;
      const file = path.join(dir, region() === 'cn' ? 'endpoint.json' : 'endpoint.global.json');
      const key = identity(fs.statSync(file, { bigint: true }));
      if (cached?.file === file && cached.key === key) return cached.endpoint;
      const fd = fs.openSync(file, 'r');
      try {
        if (identity(fs.fstatSync(fd, { bigint: true })) !== key) return '';
        const endpoint = parseAuthEndpoints(fs.readFileSync(fd, 'utf8'), file).pluginApiBaseUrl ?? '';
        if (identity(fs.fstatSync(fd, { bigint: true })) !== key || identity(fs.statSync(file, { bigint: true })) !== key) return '';
        cached = { file, key, endpoint };
        return endpoint;
      } finally { fs.closeSync(fd); }
    } catch { return ''; }
  };
}

export function trustedServiceUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return undefined;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && !url.search && !url.hash)
      return url.href.replace(/\/+$/, '');
  } catch {}
  return undefined;
}

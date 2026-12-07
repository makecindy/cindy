/**
 * Endpoint manifest for the host process.
 *
 * The manifests are the same build-time files the Desktop ships
 * (`config/endpoint.json` for CN, `config/endpoint.global.json` for Global), so
 * the host talks to the same auth server and never invents its own endpoints.
 */

import fs from 'node:fs';
import path from 'node:path';
import { hostRuntimeLayout } from '../runtime-layout.mjs';

/**
 * @param {'cn' | 'global'} region
 * @param {string} [overrideDir]
 * @returns {{ authApiBaseUrl: string, authDesktopCallbackUrl?: string, deviceLinkApiBaseUrl?: string, oauthBrokerApiBaseUrl?: string, modelAccessApiBaseUrl?: string, agentNetApiBaseUrl?: string, chatApiBaseUrl?: string, ossApiBaseUrl?: string, cdnBaseUrl?: string, cindySkillHubApiBaseUrl?: string, pluginApiBaseUrl?: string, webhookApiBaseUrl?: string, telegramHookWsUrl?: string, feishuHookWsUrl?: string, discordHookWsUrl?: string }}
 */
export function readAuthEndpoints(region, overrideDir = process.env.CINDY_HOST_ENDPOINT_DIR) {
  const dir = overrideDir?.trim() || hostRuntimeLayout().configDir;
  const file = path.join(dir, region === 'cn' ? 'endpoint.json' : 'endpoint.global.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const base = manifest.authApiBaseUrl;
  if (typeof base !== 'string' || !/^https:\/\//.test(base)) {
    throw new Error(`endpoint manifest has no usable authApiBaseUrl: ${file}`);
  }
  const callback = manifest.authDesktopCallbackUrl;
  const readHookUrl = value => {
    if (typeof value !== 'string' || !value) return undefined;
    try {
      const url = new URL(value);
      if (url.protocol === 'wss:' && !url.username && !url.password && !url.search && !url.hash) {
        return url.href;
      }
    } catch { /* An invalid optional hook endpoint remains unavailable. */ }
    return undefined;
  };
  const telegramHookWsUrl = readHookUrl(manifest.telegramHookWsUrl);
  const feishuHookWsUrl = readHookUrl(manifest.feishuHookWsUrl);
  const discordHookWsUrl = readHookUrl(manifest.discordHookWsUrl);
  return {
    authApiBaseUrl: base,
    ...(telegramHookWsUrl ? { telegramHookWsUrl } : {}),
    ...(feishuHookWsUrl ? { feishuHookWsUrl } : {}),
    ...(discordHookWsUrl ? { discordHookWsUrl } : {}),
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
    ...(typeof manifest.agentNetApiBaseUrl === 'string' && /^https:\/\//.test(manifest.agentNetApiBaseUrl)
      ? { agentNetApiBaseUrl: manifest.agentNetApiBaseUrl.replace(/\/+$/, '') } : {}),
    ...(typeof callback === 'string' && callback ? { authDesktopCallbackUrl: callback } : {}),
  };
}

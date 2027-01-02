import type { ClientEndpointMap } from '@cindy/maker-shared/client-endpoints';

export const TEST_XD_GATEWAY_BASE_URL = 'https://gateway.test.invalid';
export const TEST_CDN_BASE_URL = 'https://cdn.test.invalid/app';

export const TEST_CLIENT_ENDPOINTS: ClientEndpointMap = {
  authApiBaseUrl: 'https://auth.test.invalid',
  authDesktopCallbackUrl: '',
  chatApiBaseUrl: 'https://chat.test.invalid',
  deviceLinkApiBaseUrl: 'https://device.test.invalid',
  agentNetApiBaseUrl: '',
  cloudInstanceApiBaseUrl: '',
  oauthBrokerApiBaseUrl: 'https://oauth.test.invalid',
  ossApiBaseUrl: 'https://oss.test.invalid',
  heartbeatUrl: 'https://heartbeat.test.invalid',
  telegramHookWsUrl: 'wss://telegram-hook.test.invalid',
  xHookWsUrl: 'wss://x-hook.test.invalid',
  webhookApiBaseUrl: 'https://webhook.test.invalid',
  slackHookWsUrl: 'wss://slack-hook.test.invalid',
  feishuHookWsUrl: 'wss://feishu-hook.test.invalid',
  discordHookWsUrl: 'wss://discord-hook.test.invalid',
  wecomHookWsUrl: 'wss://wecom-hook.test.invalid',
  dingtalkHookWsUrl: 'wss://dingtalk-hook.test.invalid',
  taptapHookWsUrl: 'wss://taptap-hook.test.invalid',
  websiteUrl: 'https://website.test.invalid',
  modelAccessApiBaseUrl: 'https://model-access.test.invalid',
  voiceApiBaseUrl: 'https://voice.test.invalid',
  githubApiBaseUrl: 'https://github-api.test.invalid',
  skillhubApiBaseUrl: 'https://skillhub.test.invalid',
  cindySkillHubApiBaseUrl: 'https://cindy-skillhub.test.invalid',
  pluginApiBaseUrl: 'https://plugin.test.invalid',
  shareBaseUrl: '',
  cdnBaseUrl: TEST_CDN_BASE_URL,
  mobileUpdateBaseUrl: 'https://mobile-update.test.invalid',
};

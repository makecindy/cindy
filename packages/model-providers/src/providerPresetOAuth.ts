import type { OAuthProviderDescriptor, ProviderPreset } from './types.js';
import { sourceProviderForPreset } from './providerPresetIdentity.js';

// Public-client contracts from Pi 0.85.1 and Nous Hermes auth_constants/auth_device_flow.
// Empty scopes mean the provider chooses its defaults; do not invent permissions.
export function providerPresetOAuth(id: string): OAuthProviderDescriptor | undefined {
  switch (sourceProviderForPreset(id)) {
    case 'openrouter': return {
      authorizeUrl: 'https://openrouter.ai/auth', tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
      clientId: 'cindy', scopes: '', modelsDiscoveryUrl: 'https://openrouter.ai/api/v1/models',
    };
    case 'minimax':
    case 'minimax-cn': {
      const host = sourceProviderForPreset(id) === 'minimax-cn' ? 'https://api.minimaxi.com' : 'https://api.minimax.io';
      return { flow: 'device-code', deviceAuthorizationUrl: `${host}/oauth/code`, tokenUrl: `${host}/oauth/token`,
        clientId: '78257093-7e40-4613-99e0-527b14b39113', scopes: 'group_id profile model.completion' };
    }
    case 'nous': return {
      flow: 'device-code', deviceAuthorizationUrl: 'https://portal.nousresearch.com/api/oauth/device/code',
      tokenUrl: 'https://portal.nousresearch.com/api/oauth/token', clientId: 'hermes-cli', scopes: 'inference:invoke',
      modelsDiscoveryUrl: 'https://inference-api.nousresearch.com/v1/models',
    };
    case 'github-copilot': return githubCopilotOAuth();
    case 'kimi-coding': return {
      flow: 'device-code', deviceAuthorizationUrl: 'https://auth.kimi.com/api/oauth/device_authorization',
      tokenUrl: 'https://auth.kimi.com/api/oauth/token', clientId: '17e5f671-d194-4dfb-9706-5516cb48c098', scopes: '',
    };
    // Devin CLI OAuth (oh-my-pi auth/devin.kdl): PKCE + JSON token body, no client_id.
    case 'devin': return {
      authorizeUrl: 'https://app.devin.ai/auth/cli/continue',
      tokenUrl: 'https://api.devin.ai/auth/cli/token',
      clientId: '',
      scopes: '',
      redirectPort: 59653,
      extraAuthParams: { prompt: 'select_account' },
    };
    default: return undefined;
  }
}

const GITHUB_COPILOT_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const GITHUB_COPILOT_PUBLIC_API = 'https://api.individual.githubcopilot.com';
const GHE_TENANT = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * GitHub Enterprise Cloud with data residency lives on `<tenant>.ghe.com`; Copilot there
 * uses the same public client as github.com. Accepts a tenant, domain or URL.
 */
export function normalizeGitHubEnterpriseDomain(input: string): string | undefined {
  const trimmed = input.trim().toLowerCase();
  if (!trimmed) return undefined;
  let host: string;
  try {
    const url = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return undefined;
    host = url.hostname;
  } catch {
    return undefined;
  }
  const tenant = host.endsWith('.ghe.com') ? host.slice(0, -'.ghe.com'.length) : host;
  return GHE_TENANT.test(tenant) ? `${tenant}.ghe.com` : undefined;
}

/** Copilot sign-in on github.com, or on a GitHub Enterprise `<tenant>.ghe.com` domain. */
export function githubCopilotOAuth(enterpriseDomain?: string): OAuthProviderDescriptor {
  const host = enterpriseDomain ?? 'github.com';
  return {
    flow: 'device-code', deviceAuthorizationUrl: `https://${host}/login/device/code`,
    tokenUrl: `https://${host}/login/oauth/access_token`, clientId: GITHUB_COPILOT_CLIENT_ID, scopes: 'read:user',
  };
}

/** The GitHub host a Copilot sign-in belongs to: `github.com` or `<tenant>.ghe.com`. */
export function githubCopilotDomain(oauth: OAuthProviderDescriptor): string | undefined {
  if (oauth.flow !== 'device-code') return undefined;
  let device: URL;
  let token: URL;
  try {
    device = new URL(oauth.deviceAuthorizationUrl);
    token = new URL(oauth.tokenUrl);
  } catch {
    return undefined;
  }
  const host = device.hostname;
  if (device.href !== `https://${host}/login/device/code` || token.href !== `https://${host}/login/oauth/access_token`) return undefined;
  if (host === 'github.com') return host;
  return oauth.clientId === GITHUB_COPILOT_CLIENT_ID && normalizeGitHubEnterpriseDomain(host) === host ? host : undefined;
}

/** Enterprise accounts send inference to `copilot-api.<tenant>.ghe.com` instead of the public API. */
export function githubCopilotEnterpriseRuntimes(runtimes: ProviderPreset['runtimes'], enterpriseDomain: string): ProviderPreset['runtimes'] {
  const api = `https://copilot-api.${enterpriseDomain}`;
  const rebase = (value: string) => value === GITHUB_COPILOT_PUBLIC_API || value.startsWith(`${GITHUB_COPILOT_PUBLIC_API}/`)
    ? `${api}${value.slice(GITHUB_COPILOT_PUBLIC_API.length)}` : value;
  return Object.fromEntries(Object.entries(runtimes).map(([agent, runtime]) => [agent, runtime && {
    ...runtime, baseUrl: rebase(runtime.baseUrl),
    ...(runtime.modelsUrl ? { modelsUrl: rebase(runtime.modelsUrl) } : {}),
    models: runtime.models.map(model => model.route?.baseUrl
      ? { ...model, route: { ...model.route, baseUrl: rebase(model.route.baseUrl) } } : model),
  }]));
}

export function providerOAuthContract(oauth: OAuthProviderDescriptor): 'openrouter' | 'copilot' | 'nous' | 'minimax' | 'devin' | undefined {
  if (oauth.flow !== 'device-code' && oauth.authorizeUrl === 'https://app.devin.ai/auth/cli/continue'
    && oauth.tokenUrl === 'https://api.devin.ai/auth/cli/token') return 'devin';
  if (oauth.flow !== 'device-code' && oauth.authorizeUrl === 'https://openrouter.ai/auth'
    && oauth.tokenUrl === 'https://openrouter.ai/api/v1/auth/keys') return 'openrouter';
  if (githubCopilotDomain(oauth)) return 'copilot';
  if (oauth.flow === 'device-code' && oauth.deviceAuthorizationUrl === 'https://portal.nousresearch.com/api/oauth/device/code'
    && oauth.tokenUrl === 'https://portal.nousresearch.com/api/oauth/token') return 'nous';
  if (oauth.flow === 'device-code' && ['https://api.minimax.io', 'https://api.minimaxi.com'].some(host =>
    oauth.deviceAuthorizationUrl === `${host}/oauth/code` && oauth.tokenUrl === `${host}/oauth/token`)) return 'minimax';
  return undefined;
}

/** Subscription login may have a different endpoint from a provider's API-key product. */
export function providerPresetOAuthRuntimes(preset: ProviderPreset): ProviderPreset['runtimes'] {
  const source = sourceProviderForPreset(preset.id);
  if (source !== 'minimax' && source !== 'minimax-cn') return Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, runtime && { ...runtime, catalogPresetId: preset.id }]));
  const baseUrl = source === 'minimax-cn' ? 'https://api.minimaxi.com/anthropic' : 'https://api.minimax.io/anthropic';
  return Object.fromEntries(Object.entries(preset.runtimes).map(([agent, runtime]) => [agent, runtime && {
    ...runtime, catalogPresetId: preset.id, baseUrl, wireProtocol: 'anthropic-messages', modelsUrl: `${baseUrl}/v1/models`,
    models: runtime.models.map(({ route: _route, ...model }) => ({ ...model, api: 'anthropic-messages',
      ...(agent === 'pi' ? { piApi: 'anthropic-messages' } : {}) })),
  }]));
}

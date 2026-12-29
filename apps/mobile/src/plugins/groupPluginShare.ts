import { groupPluginPreviews, groupPluginSharePath, publicGroupPlugin } from '@cindy/maker-shared/botGroupChat';
import { CINDY_CLIENT_VERSION_HEADER, isValidPluginResourceId, parseGetPluginResponse, parsePluginCatalogPage, parsePluginResolveResponse, parsePublicPluginPresentation } from '@cindy/plugin-protocol';
import { pluginMarketIconUri } from './pluginMarketCatalog';
import { apiFetchRaw } from '@/api/client';
import type { AuthContextValue } from '@/auth/AuthContext';
import { APP_BINARY_VERSION, BUILD_AUTH_REGION, getActiveMobileSessionRealm, getMobileEndpointForRealm } from '@/config/env';

const request = { token: null, redirect: 'error', cache: 'no-store', timeoutMs: 12_000 } as const;

type MarketRead = AuthContextValue['apiFetch'];

function organizationMarketRequest() {
  return {
    baseUrl: getMobileEndpointForRealm(getActiveMobileSessionRealm(), 'pluginApiBaseUrl'),
    headers: { [CINDY_CLIENT_VERSION_HEADER]: APP_BINARY_VERSION },
    redirect: 'error', cache: 'no-store', timeoutMs: 12_000,
  } as const;
}

export async function readOrganizationGroupPreviews(ids: string[], apiFetch: MarketRead) {
  if (ids.length > 100 || !ids.every(isValidPluginResourceId)) throw Error('INVALID_PARAMS');
  const targets = ids.map((pluginId, index) => ({ key: String(index), pluginId }));
  const page = parsePluginResolveResponse(await apiFetch('/api/plugins/resolve?usage=none', {
    ...organizationMarketRequest(), method: 'POST', body: { targets },
  }), targets);
  if (page.organizationAccessError) throw Error(page.organizationAccessError.code);
  return page.results.flatMap(row => {
    if (row.status !== 'available' || row.plugin.scope !== 'organization' || !ids.includes(row.plugin.id)) return [];
    const { id: pluginId, name, description, currentRelease } = row.plugin;
    return [{ pluginId, name, description, icon: pluginMarketIconUri(currentRelease, 'thumbnailUrl') ?? pluginMarketIconUri(currentRelease) }];
  });
}

export async function readOrganizationGroupPlugin(id: string, apiFetch: MarketRead) {
  if (!isValidPluginResourceId(id)) throw Error('INVALID_PARAMS');
  const { plugin } = parseGetPluginResponse(await apiFetch('/api/plugins/' + id + '?usage=none', organizationMarketRequest()));
  if (plugin.id !== id || plugin.scope !== 'organization') throw Error('NOT_FOUND');
  return plugin;
}

export async function groupPluginPage(query: string, cursor: string | null, scope: 'public' | 'organization', apiFetch: MarketRead) {
  const params = new URLSearchParams({ scope, limit: '20', counts: 'false', usage: 'none' });
  if (query.trim()) params.set('query', query.trim());
  if (cursor) params.set('cursor', cursor);
  const path = '/api/plugins/catalog?' + params;
  const page = parsePluginCatalogPage(scope === 'organization'
    ? await apiFetch(path, organizationMarketRequest())
    : await apiFetchRaw(path, { ...request, baseUrl: getMobileEndpointForRealm(BUILD_AUTH_REGION, 'pluginApiBaseUrl') }));
  if (scope === 'organization' && page.organizationAccessError) throw Error(page.organizationAccessError.code);
  return { items: page.plugins.filter(item => item.scope === scope), nextCursor: page.nextCursor };
}

export async function prepareGroupPluginShare(pluginId: string): Promise<string> {
  if (!isValidPluginResourceId(pluginId)) throw Error('INVALID_PARAMS');
  const baseUrl = getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl');
  const region = BUILD_AUTH_REGION === 'global' ? 'global' : 'cn';
  const value = await apiFetchRaw<Record<string, unknown>>('/api/shares', {
    ...request, baseUrl, method: 'POST', body: {
      kind: 'plugin', reference: pluginId, includeAttribution: false, region, lang: region === 'cn' ? 'zh-CN' : 'en',
    },
  });
  const url = value.url;
  if (typeof url !== 'string' || !groupPluginSharePath(url, baseUrl) || value.shareId !== url.slice(-32)
    || value.includeAttribution !== false) throw Error('SHARE_READ_FAILED');
  const plugin = publicGroupPlugin(value, url, parsePublicPluginPresentation);
  if (!plugin) throw Error('SHARE_READ_FAILED');
  if (plugin.pluginId !== pluginId) {
    const current = parsePublicPluginPresentation(await apiFetchRaw('/api/public/plugins/' + pluginId, {
      ...request, baseUrl: getMobileEndpointForRealm(BUILD_AUTH_REGION, 'pluginApiBaseUrl'),
    }));
    if (current.pluginId !== plugin.pluginId) throw Error('SHARE_READ_FAILED');
  }
  return url;
}

export function groupPluginShareUrl(id: string | undefined) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{32}$/.test(id)) return;
  const base = getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl');
  return base.startsWith('https://') ? base + '/s/' + id : undefined;
}

export async function groupPluginMarketId(pluginId: string) {
  if (!isValidPluginResourceId(pluginId)) throw Error('INVALID_PARAMS');
  const { plugin } = parseGetPluginResponse(await apiFetchRaw('/api/plugins/' + pluginId + '?usage=none', {
    ...request, baseUrl: getMobileEndpointForRealm(BUILD_AUTH_REGION, 'pluginApiBaseUrl'),
  }));
  if (plugin.scope !== 'public') throw Error('SHARE_UNAVAILABLE');
  return plugin.id;
}

export const readGroupPluginPreview = groupPluginPreviews(async url => {
  const baseUrl = getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl');
  const path = groupPluginSharePath(url, baseUrl);
  if (!path) return null;
  return publicGroupPlugin(await apiFetchRaw(path, { ...request, baseUrl }), url, parsePublicPluginPresentation);
});

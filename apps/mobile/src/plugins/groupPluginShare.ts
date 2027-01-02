import { groupPluginSharePath, publicGroupPlugin } from '@cindy/maker-shared/botGroupChat';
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

export async function readGroupMarketPreviews(ids: string[], apiFetch: MarketRead, scope: 'public' | 'organization' = 'organization') {
  if (ids.length > 100 || !ids.every(isValidPluginResourceId)) throw Error('INVALID_PARAMS');
  const targets = ids.map((pluginId, index) => ({ key: String(index), pluginId }));
  const path = '/api/plugins/resolve?usage=none';
  const options = { ...organizationMarketRequest(), method: 'POST', body: { targets } } as const;
  const page = parsePluginResolveResponse(scope === 'public'
    ? await apiFetchRaw(path, { ...options, token: null, baseUrl: getMobileEndpointForRealm(BUILD_AUTH_REGION, 'pluginApiBaseUrl') })
    : await apiFetch(path, options), targets);
  if (scope === 'organization' && page.organizationAccessError) throw Error(page.organizationAccessError.code);
  return page.results.flatMap(row => {
    const pluginId = targets[Number(row.key)]?.pluginId;
    if (!pluginId || row.status !== 'available' || row.plugin.scope !== scope || (scope === 'organization' && row.plugin.id !== pluginId)) return [];
    const { id, name, description, currentRelease } = row.plugin;
    return [{ pluginId, ...(id !== pluginId ? { marketId: id } : {}), name, description, icon: pluginMarketIconUri(currentRelease, 'thumbnailUrl') ?? pluginMarketIconUri(currentRelease) }];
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

export function groupPluginShareUrl(id: string | undefined) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{32}$/.test(id)) return;
  const base = getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl');
  return base.startsWith('https://') ? base + '/s/' + id : undefined;
}

export async function readPublicGroupPlugin(pluginId: string) {
  if (!isValidPluginResourceId(pluginId)) throw Error('INVALID_PARAMS');
  const { plugin } = parseGetPluginResponse(await apiFetchRaw('/api/plugins/' + pluginId + '?usage=none', {
    ...request, baseUrl: getMobileEndpointForRealm(BUILD_AUTH_REGION, 'pluginApiBaseUrl'),
  }));
  if (plugin.scope !== 'public') throw Error('SHARE_UNAVAILABLE');
  return plugin;
}

export async function groupPluginMarketId(pluginId: string) {
  return (await readPublicGroupPlugin(pluginId)).id;
}

export async function readGroupPluginPreview(url: string) {
  const baseUrl = getMobileEndpointForRealm(BUILD_AUTH_REGION, 'shareBaseUrl');
  const path = groupPluginSharePath(url, baseUrl);
  if (!path) return null;
  return publicGroupPlugin(await apiFetchRaw(path, { ...request, baseUrl }), url, parsePublicPluginPresentation);
}

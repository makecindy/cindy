import { beforeEach, expect, it, vi } from 'vitest';
import { apiFetchRaw } from '@/api/client';
import { groupPluginPage, readGroupMarketPreviews, readGroupPluginPreview, readOrganizationGroupPlugin } from '@/plugins/groupPluginShare';

vi.mock('@/api/client', () => ({ apiFetchRaw: vi.fn() }));
vi.mock('@/config/env', () => ({
  APP_BINARY_VERSION: '2.5.0', getActiveMobileSessionRealm: () => 'cn', BUILD_AUTH_REGION: 'cn',
  getMobileEndpointForRealm: (_region: string, key: string) => key === 'shareBaseUrl' ? 'https://share.invalid' : 'https://plugin.invalid',
}));
const api = vi.mocked(apiFetchRaw);
const id = 'c' + '1'.repeat(24);
const shareId = 'a'.repeat(32);
const url = 'https://share.invalid/s/' + shareId;
const plugin = { schemaVersion: 1, pluginId: id, name: 'GitHub', description: 'Review', author: null,
  version: '1.0.0', publishedAt: '2026-12-01T00:00:00.000Z' };
const response = { schemaVersion: 1, kind: 'plugin', includeAttribution: false, shareId, url, plugin };

beforeEach(() => { api.mockReset(); });

it('only reconstructs public links from a valid share ID on the active share host', async () => {
  const { groupPluginShareUrl } = await import('@/plugins/groupPluginShare');
  expect(groupPluginShareUrl(shareId)).toBe(url);
  expect(groupPluginShareUrl('https://other.invalid/s/' + shareId)).toBeUndefined();
  expect(groupPluginShareUrl('../' + shareId)).toBeUndefined();
});

it('queries authenticated summaries without reading manifests or public share data', async () => {
  const authorized = vi.fn().mockResolvedValue({ schemaVersion: 2, currentOrganization: null,
    results: [{ key: '0', status: 'unavailable' }], removals: [] });
  expect(await readGroupMarketPreviews([id], authorized)).toEqual([]);
  const failed = vi.fn().mockResolvedValue({ schemaVersion: 2,
    currentOrganization: { organizationId: 'org-1', orgSlug: 'acme', pluginPrefix: 'acme' },
    organizationAccessError: { code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', message: 'Unavailable' },
    results: [{ key: '0', status: 'unavailable' }], removals: [] });
  await expect(readGroupMarketPreviews([id], failed)).rejects.toThrow('PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE');
  expect(authorized).toHaveBeenCalledExactlyOnceWith('/api/plugins/resolve?usage=none', expect.objectContaining({
    method: 'POST', baseUrl: 'https://plugin.invalid', body: { targets: [{ pluginId: id, key: '0' }] },
  }));
  expect(api).not.toHaveBeenCalled();
});

it('keeps public results available but reports an unavailable organization catalog for retry', async () => {
  const page = { schemaVersion: 2, plugins: [], nextCursor: null, counts: null,
    currentOrganization: { organizationId: 'org-1', orgSlug: 'acme', pluginPrefix: 'acme' },
    organizationAccessError: { code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', message: 'Unavailable' } };
  const authorized = vi.fn().mockResolvedValue(page);
  api.mockResolvedValueOnce(page);
  await expect(groupPluginPage('', null, 'public', authorized)).resolves.toEqual({ items: [], nextCursor: null });
  await expect(groupPluginPage('', null, 'organization', authorized)).rejects.toThrow('PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE');
});

it('uses the signed-in market for enterprise reads and never calls the share service', async () => {
  const authorized = vi.fn().mockRejectedValue(Error('NOT_FOUND'));
  await expect(groupPluginPage('', null, 'organization', authorized)).rejects.toThrow('NOT_FOUND');
  expect(authorized).toHaveBeenCalledWith(expect.stringContaining('scope=organization'), expect.objectContaining({
    baseUrl: 'https://plugin.invalid', redirect: 'error',
  }));
  await expect(readOrganizationGroupPlugin(id, authorized)).rejects.toThrow('NOT_FOUND');
  expect(authorized).toHaveBeenLastCalledWith('/api/plugins/' + id + '?usage=none', expect.objectContaining({ baseUrl: 'https://plugin.invalid' }));
  expect(authorized.mock.calls[1][1]).not.toHaveProperty('token');
  await expect(readOrganizationGroupPlugin('local:dev', authorized)).rejects.toThrow();
  expect(authorized).toHaveBeenCalledTimes(2);
  expect(api).not.toHaveBeenCalled();
});

it('loads public market cards in one batch without sending credentials or creating shares', async () => {
  const authorized = vi.fn();
  api.mockResolvedValueOnce({ schemaVersion: 2, currentOrganization: null, removals: [], results: [{ key: '0', status: 'unavailable' }] });
  await expect(readGroupMarketPreviews([id], authorized, 'public')).resolves.toEqual([]);
  expect(authorized).not.toHaveBeenCalled();
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/plugins/resolve?usage=none', expect.objectContaining({
    baseUrl: 'https://plugin.invalid', method: 'POST', token: null, redirect: 'error', body: { targets: [{ key: '0', pluginId: id }] },
  }));
});

it('rejects local and forged links without requesting any local snapshot', async () => {
  await expect(readGroupMarketPreviews(['local:dev'], vi.fn(), 'public')).rejects.toThrow();
  expect(await readGroupPluginPreview(url.replace('share.invalid', 'share.invalid.evil'))).toBeNull();
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce({ ...response, kind: 'local-plugin' });
  expect(await readGroupPluginPreview(url)).toBeNull();
  expect(api).toHaveBeenCalledWith('/api/shares/' + shareId, expect.objectContaining({ token: null, redirect: 'error' }));
  expect(api).toHaveBeenCalledTimes(1);
});

it('reads a previously generated public link without creating a replacement', async () => {
  const previous = url.slice(0, -32) + 'z'.repeat(32);
  api.mockResolvedValueOnce({ ...response, url: previous, shareId: previous.slice(-32) });
  await expect(readGroupPluginPreview(previous)).resolves.toMatchObject({ pluginId: id, name: plugin.name });
  expect(api).toHaveBeenCalledExactlyOnceWith('/api/shares/' + previous.slice(-32), expect.objectContaining({ token: null }));
});

import { beforeEach, expect, it, vi } from 'vitest';
import { apiFetchRaw } from '@/api/client';
import { groupPluginPage, prepareGroupPluginShare, readGroupPluginPreview, readOrganizationGroupPlugin } from '@/plugins/groupPluginShare';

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
  const { readOrganizationGroupPreviews } = await import('@/plugins/groupPluginShare');
  const authorized = vi.fn().mockResolvedValue({ schemaVersion: 2, currentOrganization: null,
    results: [{ key: '0', status: 'unavailable' }], removals: [] });
  expect(await readOrganizationGroupPreviews([id], authorized)).toEqual([]);
  const failed = vi.fn().mockResolvedValue({ schemaVersion: 2,
    currentOrganization: { organizationId: 'org-1', orgSlug: 'acme', pluginPrefix: 'acme' },
    organizationAccessError: { code: 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE', message: 'Unavailable' },
    results: [{ key: '0', status: 'unavailable' }], removals: [] });
  await expect(readOrganizationGroupPreviews([id], failed)).rejects.toThrow('PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE');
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

it('creates shares without account details or a local package and uses the bound URL', async () => {
  api.mockResolvedValueOnce(response);
  expect(await prepareGroupPluginShare(id)).toBe(url);
  expect(api).toHaveBeenCalledWith('/api/shares', expect.objectContaining({
    baseUrl: 'https://share.invalid', method: 'POST', token: null, redirect: 'error',
    body: { reference: id, kind: 'plugin', includeAttribution: false, lang: 'zh-CN', region: 'cn' },
  }));
});

it('rejects local and forged links without requesting any local snapshot', async () => {
  await expect(prepareGroupPluginShare('local:dev')).rejects.toThrow();
  expect(await readGroupPluginPreview(url.replace('share.invalid', 'share.invalid.evil'))).toBeNull();
  expect(api).not.toHaveBeenCalled();
  api.mockResolvedValueOnce({ ...response, kind: 'local-plugin' });
  expect(await readGroupPluginPreview(url)).toBeNull();
  expect(api).toHaveBeenCalledWith('/api/shares/' + shareId, expect.objectContaining({ token: null, redirect: 'error' }));
  expect(api).toHaveBeenCalledTimes(1);
});

it('accepts a changed ID only when the public reference resolves to that canonical plugin', async () => {
  const legacy = 'c' + '2'.repeat(24);
  api.mockResolvedValueOnce(response).mockResolvedValueOnce(plugin);
  await expect(prepareGroupPluginShare(legacy)).resolves.toBe(url);
  expect(api).toHaveBeenLastCalledWith('/api/public/plugins/' + legacy, expect.objectContaining({ baseUrl: 'https://plugin.invalid', token: null }));
  api.mockResolvedValueOnce(response).mockResolvedValueOnce({ ...plugin, pluginId: legacy });
  await expect(prepareGroupPluginShare(legacy)).rejects.toThrow();
});

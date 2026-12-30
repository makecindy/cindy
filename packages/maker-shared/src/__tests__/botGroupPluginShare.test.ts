import { expect, it, vi } from 'vitest';
import { groupPluginSummary, organizationPluginPreviews } from '../botGroupPluginShare.js';
import { groupPluginLink, groupPluginMessage, organizationPluginReference, publicGroupPlugin, groupPluginSharePath, groupPluginPreviews } from '../botGroupPluginShare.js';

const base = 'https://share.cindy.app';
const id = 'x'.repeat(32);
const url = base + '/s/' + id;
const plugin = { name: 'GitHub', pluginId: 'c' + '1'.repeat(24), description: 'Review', icon: null };
const share = { schemaVersion: 1, kind: 'plugin', url, plugin };

it('keeps one canonical URL on its own line, with optional caption', () => {
  expect(groupPluginMessage('', url)).toBe(url);
  expect(groupPluginLink(groupPluginMessage('one\ntwo', url))).toEqual({ caption: 'one\ntwo', url });
  expect(groupPluginSharePath(url, base)).toBe('/api/shares/' + id);
});

it('keeps only an opaque organization plugin reference, never a URL or package', () => {
  const ref = organizationPluginReference(plugin.pluginId);
  expect(ref).toBe('[[cindy:org-plugin:' + plugin.pluginId + ']]');
  expect(groupPluginLink(groupPluginMessage('hello', ref))).toMatchObject({ caption: 'hello', organizationPluginId: plugin.pluginId });
  expect(groupPluginSharePath(ref, base)).toBeNull();
  expect(() => organizationPluginReference('local:dev')).toThrow();
  for (const text of ['> ' + ref, 'inline ' + ref, '```\n' + ref, ref + ' extra', ref.replace(plugin.pluginId, 'local:dev')]) {
    expect(groupPluginLink(text)).toBeNull();
  }
});

it('ignores inline, quoted, fenced and malformed links and never follows another origin', () => {
  for (const text of ['> ' + url, '    ' + url, 'see ' + url, url + '?x', url + '#x', '```\n' + url, '~~~ts\n' + url, url + 'x', url + '\nmore']) {
    expect(groupPluginLink(text)).toBeNull();
  }
  for (const text of [url.replace('.app', '.app.fake'), url.replace('share.', 'other@share.'), url + '/..', url.replace('https:', 'http:')]) {
    expect(groupPluginSharePath(text, base)).toBeNull();
  }
});

it('never interprets local snapshots, other resources, or mismatched bindings as public plugins', () => {
  const parse = vi.fn(() => plugin);
  for (const patch of [{ kind: 'local-plugin' }, { kind: 'chat-invite' }, { url: url + 'x' }, { schemaVersion: 2 }]) {
    expect(publicGroupPlugin({ ...share, ...patch }, url, parse)).toBeNull();
  }
  expect(parse).not.toHaveBeenCalled();
  expect(publicGroupPlugin(share, url, parse, 'another')).toBeNull();
  expect(publicGroupPlugin(share, url, parse)).toEqual(plugin);
  expect(publicGroupPlugin(share, url, () => { throw Error(); })).toBeNull();
});

it('batches by account and never reuses a settled organization grant', async () => {
  const preview = organizationPluginPreviews();
  const account = {};
  const read = vi.fn().mockResolvedValueOnce([plugin]).mockResolvedValue([]);
  const missing = 'c' + '8'.repeat(24);
  const results = await Promise.all([
    preview(account, plugin.pluginId, read), preview(account, plugin.pluginId, read),
    preview(account, missing, read), preview({}, plugin.pluginId, read),
  ]);
  expect(results).toEqual([plugin, plugin, null, null]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.calls[0]![0]).toEqual([plugin.pluginId, missing]);
  expect(await preview(account, plugin.pluginId, read)).toBeNull();
  expect(read).toHaveBeenCalledTimes(3);
  expect(await preview(account, plugin.pluginId, vi.fn().mockRejectedValue(Error('NETWORK_ERROR')))).toBeUndefined();
  expect(await preview(account, plugin.pluginId, vi.fn().mockRejectedValue(Error('NOT_FOUND')))).toBeNull();
});

it('hides organization IDs and labels only verified public shares in compact thread text', () => {
  const ref = organizationPluginReference(plugin.pluginId);
  expect(groupPluginSummary('Try this ' + ref, 'Plugin')).toBe('Try this [Plugin]');
  expect(groupPluginSummary(ref, 'Plugin')).toBe('[Plugin]');
  expect(groupPluginSummary('Try this\n' + url, 'Plugin', url)).toBe('Try this [Plugin]');
  expect(groupPluginSummary(url, 'Plugin')).toBe(url);
  expect(groupPluginSummary('plain text', 'Plugin')).toBe('plain text');
});

it('deduplicates simultaneous reads and permits retry after a failed read', async () => {
  const read = vi.fn().mockRejectedValueOnce(Error()).mockResolvedValue(plugin);
  const preview = groupPluginPreviews(read);
  expect(await Promise.all([preview(url), preview(url)])).toEqual([null, null]);
  expect(await preview(url)).toEqual(plugin);
  expect(read).toHaveBeenCalledTimes(2);
});

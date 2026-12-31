import { expect, it, vi } from 'vitest';
import { buildBotGroupPluginCard, readBotGroupPluginCard, groupPluginCaption, groupPluginSummary, marketPluginPreviews, mergePublicMarketPreview } from '../botGroupPluginShare.js';
import { groupPluginPresentation, groupPluginUrls } from '../botGroupPluginPreview.js';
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
  const preview = marketPluginPreviews();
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
  expect(groupPluginSummary('Try this\n' + url, 'Plugin', { url })).toBe('Try this …');
  expect(groupPluginSummary('Try this\n' + url, 'Plugin', { url, plugin })).toBe('Try this [Plugin]');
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

it('keeps native card identity separate from its plain text and editable caption', () => {
  const card = buildBotGroupPluginCard(plugin.pluginId, 'public', 'GitHub');
  expect(card).toEqual({ type: 'card', namespace: 'cindy.plugin', schemaRevision: 1,
    data: { pluginId: plugin.pluginId, scope: 'public' }, fallback: '[插件] GitHub' });
  expect(readBotGroupPluginCard({ content: [{ type: 'text', text: 'Try' }, card] })).toEqual(card);
  expect(groupPluginCaption('Try\n' + card.fallback, card)).toBe('Try');
  expect(groupPluginCaption(card.fallback, card)).toBe('');
  expect(readBotGroupPluginCard({ content: [{ type: 'text', text: card.fallback }] })).toBeUndefined();
  expect(readBotGroupPluginCard({ content: [card, card] })).toBeUndefined();
  expect(readBotGroupPluginCard({ content: [card], deleted: true })).toBeUndefined();
  for (const invalid of [{ schemaRevision: 2 }, { data: { ...card.data, scope: 'personal' } }, { data: { ...card.data, pluginId: 'local:x' } }]) {
    expect(readBotGroupPluginCard({ content: [{ ...card, ...invalid }] })).toBeUndefined();
  }
  expect(JSON.stringify(buildBotGroupPluginCard(plugin.pluginId, 'organization', 'Private Name'))).not.toContain('Private Name');
});

it('recognizes pasted links in prose and on separate lines without expanding code, quotes or lookalikes', () => {
  const other = base + '/s/' + 'y'.repeat(32);
  expect(groupPluginUrls(url + '\n' + url.replace('.app', '.app.fake'), base)).toEqual([url]);
  expect(groupPluginUrls(url, '')).toEqual([]);
  expect(groupPluginUrls('试试这个：' + url + '，很好用。\n' + other + '\n' + url, base)).toEqual([url, other]);
  expect(groupPluginUrls('See [plugin](' + url + ') and more', base)).toEqual([url]);
  expect(groupPluginUrls('Plugin:' + url + '。另一个：[' + other + ']', base)).toEqual([url, other]);
  expect(groupPluginUrls('~~~text\n' + url + '\n~~~\n' + other, base)).toEqual([other]);
  for (const body of ['> ' + url, '    ' + url, '\x60' + url + '\x60', '~~~\n' + url + '\n~~~', url + '/more', url + '?bad', url + '#x', 'https://other/?q=' + url]) {
    expect(groupPluginUrls(body, base)).toEqual([]);
  }
});

it('only masks inline code between matching backtick runs when finding plugin links', () => {
  const other = base + '/s/' + 'w'.repeat(32);
  expect(groupPluginUrls('Example: `echo "```" ' + url + ' here` then ' + other, base)).toEqual([other]);
  expect(groupPluginUrls('Unmatched ` before ' + url + ' and ``code ' + other + '``', base)).toEqual([url]);
});

it('preserves links in multiline code even when the same plugin appears outside the example', () => {
  const other = base + '/s/' + 'w'.repeat(32);
  const example = 'Example: `curl\n' + url + '\n --verbose` then ' + other;
  expect(groupPluginUrls(example, base)).toEqual([other]);
  expect(groupPluginPresentation(example + '\n' + url, undefined, [{ url, plugin }])?.caption).toBe(example);
  expect(groupPluginUrls('Unmatched `\n\n' + url + '\nend`', base)).toEqual([url]);
});

it('treats an escaped backtick as text before a code span', () => {
  const other = base + '/s/' + 'w'.repeat(32);
  expect(groupPluginUrls('Example: \\```curl ' + url + ' here`` then ' + other, base)).toEqual([other]);
});

it('follows Markdown block boundaries for indented commands and separate list items', () => {
  const other = base + '/s/' + 'w'.repeat(32);
  const command = 'Example: `curl\n    --verbose\n' + url + '\n` then ' + other;
  expect(groupPluginUrls(command, base)).toEqual([other]);
  expect(groupPluginPresentation(command + '\n' + url, undefined, [{ url, plugin }])?.caption).toBe(command);
  expect(groupPluginUrls('- Literal `\n- Plugin: ' + url + '\n- Literal `', base)).toEqual([url]);
});

it('preserves pasted prose, failed shares and code when expanding only confirmed links', () => {
  const unavailable = base + '/s/' + 'z'.repeat(32);
  const card = buildBotGroupPluginCard(plugin.pluginId, 'public', plugin.name);
  const caption = '试试 ' + url + '，可以看代码\n' + unavailable + '\n~~~\n' + url + '\n~~~';
  const links = [{ url, plugin }];
  expect(groupPluginPresentation(caption + '\n' + url + '\n' + card.fallback, card, links))
    .toEqual({ caption, market: card.data, links });
  expect(groupPluginPresentation(url, undefined, links)?.caption).toBe('');
  expect(groupPluginPresentation(unavailable, undefined, [])).toBeNull();
  expect(groupPluginPresentation(organizationPluginReference(plugin.pluginId), undefined, []))
    .toEqual({ caption: '', market: { scope: 'organization', pluginId: plugin.pluginId }, links: [] });
});

it('keeps the latest market data and the original share verification time in either response order', () => {
  const updated = { ...plugin, name: 'Updated' };
  const fromShare = mergePublicMarketPreview(undefined, plugin, 100, 2, url);
  const fromMarket = mergePublicMarketPreview(undefined, updated, 200, 2);
  for (const result of [mergePublicMarketPreview(fromShare, updated, 200, 2), mergePublicMarketPreview(fromMarket, plugin, 100, 2, url)]) {
    expect(result).toEqual({ plugin: updated, at: 200, shares: [{ url, at: 100 }] });
  }
});

it('keeps the newest verification per link within the market limit even when older reads finish last', () => {
  const second = base + '/s/' + 'b'.repeat(32);
  const oldest = base + '/s/' + 'a'.repeat(32);
  const first = mergePublicMarketPreview(undefined, plugin, 300, 2, url);
  const both = mergePublicMarketPreview(first, plugin, 200, 2, second);
  const repeated = mergePublicMarketPreview(both, plugin, 150, 2, url);
  const result = mergePublicMarketPreview(repeated, plugin, 100, 2, oldest);
  expect(result.shares).toEqual([{ url, at: 300 }, { url: second, at: 200 }]);
});

it('shares only in-flight URL requests and never stores completed plugin previews', async () => {
  const read = vi.fn().mockResolvedValueOnce(plugin).mockResolvedValueOnce(null);
  const preview = groupPluginPreviews(read);
  expect(await Promise.all([preview(url), preview(url)])).toEqual([plugin, plugin]);
  expect(await preview(url)).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
  expect(groupPluginPresentation(url, undefined, [{ url }])?.caption).toBe('');
});

it('does not share pending reads across accounts or clear a newer request when an old one completes', async () => {
  let owner = {};
  let finish!: (item: typeof plugin) => void;
  let second!: (item: typeof plugin) => void;
  const read = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
  const preview = groupPluginPreviews(read, () => owner);
  const pending = preview(url);
  owner = {};
  const current = preview(url);
  finish(plugin);
  await pending;
  expect(preview(url)).toBe(current);
  second(plugin);
  await current;
  expect(read).toHaveBeenCalledTimes(2);
});

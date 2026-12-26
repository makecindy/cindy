import { afterEach, expect, it, vi } from 'vitest';
import { allowPlayNavigation, isPlayPreview, playSource, preparePlayShell } from '@/plugins/tapTapPlayPreview';

const source = 'http://127.0.0.1:4000/_m/index.html?cindyView=immersive&cindyTitle=MyGame';
const player = 'https://play.taptap.com/create/app-preview-v1.json';
const entry = 'http://127.0.0.1:4001/__cindy/' + 'a'.repeat(48);
const labels = { close: 'Close', reload: 'Reload' };
const feed = '<html><head></head><body><script type="application/json">__STUDIO_CONFIG__</script></body></html>';
const transfer = vi.hoisted(() => vi.fn());
vi.mock('@/plugins/pluginPreviewTransfer', () => ({ createPreviewTransfer: () => transfer }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it.each(['taptap-play', '_root__taptap-play'])('limits the player to the local phone action of %s', pluginId => {
  expect(isPlayPreview(pluginId, source)).toBe(true);
  expect(isPlayPreview(pluginId, source.split('?')[0])).toBe(false);
  expect(isPlayPreview(pluginId, source.replace('/_m/index', '/_mv/wall'))).toBe(false);
  expect(isPlayPreview(pluginId, source.replace('127.0.0.1', 'example.org'))).toBe(false);
});

it.each(['other', '_root__other', '_ns__acme__taptap-play'])('keeps the ordinary preview for %s', pluginId => {
  expect(isPlayPreview(pluginId, source)).toBe(false);
});

it('keeps project data on device and the game on its own isolated origin', async () => {
  const title = '</script><script>alert(1)</script>$&';
  transfer.mockResolvedValueOnce({bytes:new TextEncoder().encode(JSON.stringify({ title }))});
  const fetcher = vi.fn().mockResolvedValue({ ok:true, url:player, headers:new Headers(), json:async () => ({ version:1, feed }) });
  vi.stubGlobal('fetch', fetcher);
  const shell = await preparePlayShell(source, vi.fn(), new AbortController().signal);
  expect(fetcher).toHaveBeenCalledExactlyOnceWith(player, { credentials:'omit', redirect:'error', signal: expect.any(AbortSignal) });
  expect(transfer.mock.calls[0][0]).toBe('http://127.0.0.1:4000/_m/game.json');
  const page = playSource(shell!, entry, labels, 'en');
  expect(new URL(page!.baseUrl).origin).not.toBe(new URL(entry).origin);
  expect(page!.html).toContain("default-src 'none'");
  expect(page!.html).toContain('frame-src http://127.0.0.1:4001;');
  expect(page!.html).not.toContain(title);
  expect(JSON.parse(page!.html.match(/application\/json">(.+)<\/script>/)![1])).toEqual({ entry, labels, lang:'en', meta:{title} });
  expect(playSource(shell!, source, labels)).toBeUndefined();
  expect(playSource(shell!, entry.replace('4001','1'), labels)).toBeUndefined();
  expect(playSource(shell!, entry.replace('127.0.0.1','example.org'), labels)).toBeUndefined();
});

it('matches the language of the heading and instructions while preserving game settings', async () => {
  const json = (data: object) => ({ bytes: new TextEncoder().encode(JSON.stringify(data)) });
  transfer.mockResolvedValueOnce(json({ title:'Bubble Pop', ai:false, unrelated:'omit' }));
  transfer.mockResolvedValueOnce(json({ _meta:{ title:'点泡泡', howto:['点一下泡泡'], ai:true } }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok:true, url:player, headers:new Headers(), json:async () => ({ version:1, feed }) }));
  const shell = await preparePlayShell(source, vi.fn(), new AbortController().signal, 'zh-CN');
  expect(transfer.mock.calls[1][0]).toBe('http://127.0.0.1:4000/_m/locales/zh-CN.json');
  expect(shell?.meta).toEqual({ title:'点泡泡', howto:['点一下泡泡'], ai:false });
});

it.each([
  {ok:false, url:player}, {ok:true, url:'https://example.org/'},
  {ok:true, url:player, headers:new Headers(), json:async () => ({ version:2, feed })},
  {ok:true, url:player, headers:new Headers(), json:async () => ({ version:1, feed:feed+feed })},
])('retains standalone play on an unavailable or incompatible player', async response => {
  transfer.mockRejectedValueOnce(new Error('Missing manifest'));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(response));
  expect(await preparePlayShell(source, vi.fn(), new AbortController().signal)).toBeUndefined();
});

it.each([
  ['ios', false, true], ['ios', true, false], ['android', true, true], ['android', false, true],
])('allows the game frame on %s (top frame: %s) -> %s', (os, isTopFrame, allowed) => {
  expect(allowPlayNavigation({ url: entry + '/index.html', isTopFrame }, 'http://127.0.0.1:1/?noguide=1&nosplash=1', entry, os)).toBe(allowed);
});

it.each(['ios', 'android'])('blocks foreign navigation on %s', os => {
  const shell = 'http://127.0.0.1:1/?noguide=1&nosplash=1';
  expect(allowPlayNavigation({ url: 'https://example.org/', isTopFrame: false }, shell, entry, os)).toBe(false);
  expect(allowPlayNavigation({ url: 'http://127.0.0.1:4002/x', isTopFrame: true }, shell, entry, os)).toBe(false);
  expect(allowPlayNavigation({ url: 'about:blank', isTopFrame: true }, shell, entry, os)).toBe(true);
});

import { createHash } from 'node:crypto';
import { McpAppSdkCache, MCP_APP_HTML_CACHE_MIN_CHARS } from '../mcpApps.js';
import { mcpAppSdkCacheText } from '../mcpAppSdkCache.js';
const parserLoads = vi.hoisted(() => ({ count: 0 }));
vi.mock('parse5', async original => { parserLoads.count++; return original(); });
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Script } from 'node:vm';
import {
  mcpAppSandboxDocument,
  mcpAppFrameUrlAllowed,
  mcpAppHistoryText,
  parseMcpAppRecord,
  parseMcpAppHistory,
  projectMcpAppContent,
  parsePluginInstallationSource,
  collectMcpAppFileEntries,
  isMcpAppFileVersion,
  rewriteMcpAppFileUrls,
  MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE,
  MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT,
} from '../mcpApps.js';
const coreParserLoads = parserLoads.count;
let withHostAppSdk: typeof import('../mcpAppSdk.js').withHostAppSdk;
let parse: typeof import('parse5').parse;
beforeAll(async () => {
  ({ withHostAppSdk } = await import('../mcpAppSdk.js'));
  ({ parse } = await import('parse5'));
});
it('keeps the HTML parser out of the core MCP Apps import', () => { expect(coreParserLoads).toBe(0); });
describe('MCP Apps cross-platform document contract', () => {
  it('declares a device-width viewport for both inline and served App documents', async () => {
    const { parse } = await import('parse5');
    for (const resource of [undefined, 'http://127.0.0.1:5001/resource.html']) {
      const document = parse(mcpAppSandboxDocument('native-bridge', resource));
      const html = document.childNodes.find(node => node.nodeName === 'html');
      const head = html && 'childNodes' in html
        ? html.childNodes.find(node => node.nodeName === 'head') : undefined;
      const viewports = head && 'childNodes' in head ? head.childNodes.filter(node =>
        node.nodeName === 'meta' && 'attrs' in node &&
        node.attrs.some(attr => attr.name === 'name' && attr.value === 'viewport')) : [];
      expect(viewports).toHaveLength(1);
      const meta = viewports[0];
      const content = meta && 'attrs' in meta ? meta.attrs.find(attr => attr.name === 'content')?.value : '';
      const directives = Object.fromEntries((content ?? '').split(',').map(value => value.trim().split('=')));
      expect(directives.width).toBe('device-width');
      expect(directives['initial-scale']).toBe('1');
    }
  });
  function proxy(resourceUrl?: string, requestedUrl = resourceUrl) {
    const attributes: Record<string, string> = {};
    const frame = {
      setAttribute: (name: string, value: string) => { attributes[name] = value; },
      style: {}, src: '', srcdoc: '', contentWindow: { postMessage: vi.fn() },
    };
    let receive!: (event: unknown) => void;
    let mounted = false;
    const window = {
      location: { href: 'http://127.0.0.1:5002/proxy.html' },
      parent: { postMessage: vi.fn() },
      addEventListener: (name: string, listener: (event: unknown) => void) => {
        if (name === 'message') receive = listener;
      },
    };
    const document = { createElement: () => frame, body: { appendChild: () => { mounted = true; } } };
    const html = mcpAppSandboxDocument('', resourceUrl);
    const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
    new Script(script).runInNewContext({ window, document, URL });
    receive({ source: window.parent, data: { jsonrpc: '2.0',
      method: 'ui/notifications/sandbox-resource-ready',
      params: { resourceUrl: requestedUrl, html: '<script>untrusted</script>' } } });
    window.parent.postMessage.mockClear();
    return { frame, mounted, attributes, window, receive };
  }
  it('pins the proxy resource URL to its Host-generated cross-origin document', () => {
    const result = proxy('http://127.0.0.1:5001/resource.html', 'http://127.0.0.1:5002/attack.html');
    expect(result.mounted).toBe(true);
    expect(result.frame.src).toBe('http://127.0.0.1:5001/resource.html');
    expect(result.frame.srcdoc).toBe('');
    expect(result.attributes.sandbox).toBe('allow-scripts allow-same-origin allow-forms');
  });
  it.each(['http://127.0.0.1:5002/app.html', 'javascript:alert(1)', 'file:///private'])(
    'refuses a same-origin or privileged resource URL: %s', (url) => {
      expect(proxy(url).mounted).toBe(false);
    },
  );
  it('keeps an inline srcdoc App opaque rather than granting access to the proxy origin', () => {
    const result = proxy();
    expect(result.mounted).toBe(true);
    expect(result.frame.srcdoc).toBe('<script>untrusted</script>');
    expect(result.attributes.sandbox).toBe('allow-scripts allow-forms');
  });
  it.each([
    ['http://127.0.0.1:5001/resource.html', 'http://127.0.0.1:5001'],
    ['cindy-mcp-app://example-view/resource', 'cindy-mcp-app://example-view'],
  ])('binds both RPC directions to the original resource origin: %s', (resourceUrl, origin) => {
    const result = proxy(resourceUrl);
    const message = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool' } };
    result.receive({ source: result.frame.contentWindow, origin, data: message });
    expect(result.window.parent.postMessage).toHaveBeenCalledExactlyOnceWith(message, '*');
    result.receive({ source: result.window.parent, data: { jsonrpc: '2.0', id: 1, result: { private: 'result' } } });
    expect(result.frame.contentWindow.postMessage).toHaveBeenCalledExactlyOnceWith(
      { jsonrpc: '2.0', id: 1, result: { private: 'result' } }, origin,
    );
  });
  it.each(['https://frame.example.org', 'http://127.0.0.1:5002', 'null', undefined])(
    'rejects the original WindowProxy after navigation to another origin: %s', (origin) => {
      const result = proxy('http://127.0.0.1:5001/resource.html');
      result.receive({ source: result.frame.contentWindow, origin,
        data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool' } } });
      expect(result.window.parent.postMessage).not.toHaveBeenCalled();
    },
  );
  it('does not mistake a descendant or sibling for the App even when its origin matches', () => {
    const result = proxy('http://127.0.0.1:5001/resource.html');
    result.receive({ source: {}, origin: 'http://127.0.0.1:5001',
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tool' } } });
    expect(result.window.parent.postMessage).not.toHaveBeenCalled();
    expect(result.frame.contentWindow.postMessage).not.toHaveBeenCalled();
  });
  it('escapes native bridge keys without changing their JavaScript value', () => {
    const key = '</script><script>attack</script>';
    const html = mcpAppSandboxDocument(key);
    expect(html).not.toContain(key);
    expect(html.match(/<script>/gi)).toHaveLength(1);
    const encoded = html.match(/const bridgeKey=(.*?);/s)![1];
    expect(JSON.parse(encoded)).toBe(key);
  });
  it('denies undeclared native navigation and matches exact or wildcard domains', () => {
    expect(mcpAppFrameUrlAllowed('https://example.org')).toBe(false);
    expect(mcpAppFrameUrlAllowed('https://a.example.org', ['https://*.example.org'])).toBe(true);
    expect(mcpAppFrameUrlAllowed('https://example.org', ['https://*.example.org'])).toBe(false);
    expect(mcpAppFrameUrlAllowed('https://badexample.org', ['https://*.example.org'])).toBe(false);
    expect(mcpAppFrameUrlAllowed('https://a.example.org:9443', ['https://*.example.org:*'])).toBe(
      true,
    );
    expect(mcpAppFrameUrlAllowed('file:///private', ['https://example.org'])).toBe(false);
  });
  it('rejects malformed persisted cards while accepting additive fields', () => {
    const record = {
      version: 1,
      serverId: 'example',
      serverRevision: 'revision',
      resourceUri: 'ui://example/app',
      tool: { name: 'draft', inputSchema: { type: 'object' } },
      arguments: {},
      future: true,
    };
    expect(parseMcpAppRecord({ mcpApp: record })).toBe(record);
    expect(parseMcpAppRecord({ mcpApp: { ...record, arguments: [] } })).toBeUndefined();
    expect(
      parseMcpAppRecord({ mcpApp: { ...record, result: { content: 'invalid' } } }),
    ).toBeUndefined();
  });
  it('projects only saved public text blocks for read-only history', () => {
    const record = parseMcpAppRecord({ mcpApp: {
      version: 1, serverId: 'example', serverRevision: 'revision', resourceUri: 'ui://example/app',
      tool: { name: 'draft', inputSchema: { type: 'object' } }, arguments: { private: 'input' },
    } })!;
    expect(mcpAppHistoryText(record)).toBe('');
    record.result = {
      content: [
        { type: 'text', text: 'Saved result' },
        { type: 'image', data: 'private image' },
        { type: 'resource', resource: { text: 'embedded HTML' } },
        null, 'invalid', { type: 'text', text: 123 },
        { type: 'text', text: '<script>plain text</script>' },
      ],
      structuredContent: { private: 'structured' },
      _meta: { private: 'view-only' },
    };
    expect(mcpAppHistoryText(record)).toBe('Saved result\n\n<script>plain text</script>');
  });
  it('accepts public guest history for display without granting access to an App View', () => {
    const content = {
      mcpAppHistory: { version: 1, title: 'Draft form', text: 'Saved result' },
    };
    expect(parseMcpAppHistory(content)).toEqual({
      title: 'Draft form',
      text: 'Saved result',
    });
    expect(parseMcpAppRecord(content)).toBeUndefined();
    expect(
      parseMcpAppHistory({
        mcpAppHistory: { version: 1, title: 'Draft form', text: '' },
      }),
    ).toEqual({ title: 'Draft form', text: '' });
  });
  it.each([
    null,
    [],
    { version: 2, title: 'Draft', text: 'result' },
    { version: 1, title: {}, text: 'result' },
    { version: 1, title: 'Draft', text: {} },
  ])('rejects malformed public history %j', (mcpAppHistory) => {
    expect(parseMcpAppHistory({ mcpAppHistory })).toBeUndefined();
  });
  it('rebuilds public history without unknown private fields at any level', () => {
    const content = {
      mcpAppHistory: { version: 1, title: 'Draft', text: 'Saved', private: 'view-only' },
      private: { arguments: 'input' },
    };
    const expected = { mcpAppHistory: { version: 1, title: 'Draft', text: 'Saved' } };
    expect(projectMcpAppContent(content, true)).toEqual(expected);
    expect(projectMcpAppContent(JSON.stringify(content), true)).toEqual(expected);
    expect(content.mcpAppHistory.private).toBe('view-only');
  });
  it.each([
    { content: { mcpApp: { version: 2, private: 'view-only' } }, marked: true },
    { content: { mcpAppHistory: { version: 2, private: 'view-only' } }, marked: true },
    { content: { private: 'view-only' }, marked: true },
    { content: '{malformed private record', marked: true },
  ])('fails closed for malformed or unknown marked cards: %j', ({ content, marked }) => {
    expect(projectMcpAppContent(content, marked)).toEqual({ mcpAppHistory: { version: 1, title: '', text: '' } });
  });
  it('leaves ordinary message content untouched', () => {
    const content = { text: 'A user message', images: [{ url: 'example.png' }] };
    expect(projectMcpAppContent(content)).toBe(content);
    expect(projectMcpAppContent('ordinary text')).toBe('ordinary text');
  });
  it.each([
    { text: 'Ordinary structured result', mcpApp: null },
    { mcpApp: { version: 2, data: 'ordinary data' }, extra: 'preserve me' },
    { mcpAppHistory: { version: 1, title: 'User data', text: 'Saved', extra: 'preserve me' } },
    { mcpApp: {
      version: 1, serverId: 'example', serverRevision: 'revision', resourceUri: 'ui://example/app',
      tool: { name: 'draft', inputSchema: { type: 'object' } }, arguments: { ordinary: 'data' },
    } },
  ])('preserves App-shaped ordinary content without the Main-written marker: %j', (content) => {
    expect(projectMcpAppContent(content)).toBe(content);
    expect(projectMcpAppContent(content, false)).toBe(content);
    expect(projectMcpAppContent(JSON.stringify(content), false)).toBe(JSON.stringify(content));
  });
});

it('adds a host importmap without overriding authored SDKs or parsing comments as the head', async () => {
  const authored = '<!doctype html><head><script type="importmap">{"imports":{"@modelcontextprotocol/ext-apps":"/bundled.js"}}</script></head>';
  expect(withoutRuntime(withHostAppSdk(authored, sdkUrl))).toBe(authored);
  const html = '<!doctype html><!-- <head> --><html><head><script type="module">import "@modelcontextprotocol/ext-apps"</script></head></html>';
  const prepared = withHostAppSdk(html, sdkUrl);
  expect(withoutRuntime(prepared)).toContain('<!-- <head> --><html><head><script type="importmap">');
  expect(prepared.startsWith('<!doctype html>')).toBe(true);
  expect(prepared.indexOf('type="importmap"')).toBeLessThan(prepared.indexOf('type="module"'));
});

it('keeps other imports in one importmap when adding the host SDK', () => {
  const html = '<head><base href="https://assets.example/"><script type="importmap">{"imports":{"chart":"/chart.js"},"scopes":{"/chart/":{"text":"/text.js"}}}</script>' + sdkModule + '</head>';
  const prepared = withHostAppSdk(html, 'https://view.example/__cindy/sdk/ext-apps/app.js');
  expect(prepared.match(/type="importmap"/g)).toHaveLength(1);
  const map = JSON.parse(prepared.match(/<script type="importmap">(.*?)<\/script>/)![1]);
  expect(map).toEqual({ imports: { chart: '/chart.js', '@modelcontextprotocol/ext-apps': 'https://view.example/__cindy/sdk/ext-apps/app.js' }, scopes: { '/chart/': { text: '/text.js' } } });
});

const withoutRuntime = (html: string) => html.replace(/<script data-cindy-runtime>[\s\S]*?<\/script>/, '');
const sdkUrl = 'https://view.example/__cindy/sdk/ext-apps/app.js';
const sdkModule = '<script type="module">import { App } from "@modelcontextprotocol/ext-apps";</script>';
it('adds the optional Cindy state modules without overriding authored mappings', () => {
  const prepared = withHostAppSdk('<head>' + sdkModule + '</head>', sdkUrl, { coreUrl: 'https://view.example/cindy.js', reactUrl: 'https://view.example/cindy-react.js' });
  expect(prepared).toContain('"@cindy/ext-apps":"https://view.example/cindy.js"');
  expect(prepared).toContain('"@cindy/ext-apps/react":"https://view.example/cindy-react.js"');
  const authored = '<script type="importmap">{"imports":{"@cindy/ext-apps":"/own.js"}}</script>' + sdkModule;
  expect(withoutRuntime(withHostAppSdk(authored, sdkUrl, { coreUrl: 'https://view.example/cindy.js', reactUrl: 'https://view.example/cindy-react.js' }))).toContain('"@cindy/ext-apps/react":"https://view.example/cindy-react.js"');
});
it('adds the local composer module only when its optional source is supplied', () => {
  const prepared = withHostAppSdk('<head>' + sdkModule + '</head>', sdkUrl, {
    coreUrl: 'https://view.example/cindy.js', reactUrl: 'https://view.example/cindy-react.js',
    composerUrl: 'https://view.example/cindy-composer.js',
  });
  expect(prepared).toContain('"@cindy/ext-apps/composer-attachment":"https://view.example/cindy-composer.js"');
  expect(withoutRuntime(withHostAppSdk('<head>' + sdkModule + '</head>', sdkUrl, {
    coreUrl: 'https://view.example/cindy.js', reactUrl: 'https://view.example/cindy-react.js',
  }))).not.toContain('@cindy/ext-apps/composer-attachment');
});
it('prepares SDK-free BOM pages for later computed imports without changing standards mode', () => {
  const html = '\ufeff<!doctype html><html><head></head><body>Old page</body></html>';
  const prepared = withHostAppSdk(html, sdkUrl);
  expect(prepared.startsWith('\ufeff<!doctype html>')).toBe(true);
  expect(prepared).toContain(sdkUrl);
});
it('puts the SDK importmap after the BOM and doctype', () => {
  const html = '\ufeff<!doctype html><html><head>' + sdkModule + '</head></html>';
  const prepared = withHostAppSdk(html, sdkUrl);
  expect(prepared.startsWith('\ufeff<!doctype html>')).toBe(true);
  expect(prepared.indexOf('type="importmap"')).toBeGreaterThan(prepared.indexOf('<head>'));
});
it('recognizes HTML importmap type with browser whitespace', () => {
  const html = '<head><script type="  importmap\t ">{"imports":{"@modelcontextprotocol/ext-apps":"/own.js"}}</script>' + sdkModule + '</head>';
  expect(withoutRuntime(withHostAppSdk(html, sdkUrl))).toBe(html);
});
it('does not treat an SVG script as an HTML importmap', () => {
  const html = '<html><head>' + sdkModule + '</head><body><svg><script type="importmap">{"imports":{"@modelcontextprotocol/ext-apps":"/svg.js"}}</script></svg></body></html>';
  expect(withHostAppSdk(html, sdkUrl)).toContain(sdkUrl);
});

it('validates file versions, collects plugin file URIs, and preserves structured limit errors without url', () => {
  expect(isMcpAppFileVersion('a'.repeat(64))).toBe(true);
  expect(isMcpAppFileVersion('A'.repeat(64))).toBe(false);
  expect(isMcpAppFileVersion('a'.repeat(63))).toBe(false);
  expect(isMcpAppFileVersion(123)).toBe(false);

  const viewId = 'view-1';
  const tokenOne = '00000000-0000-4000-8000-000000000001';
  const tokenTwo = '00000000-0000-4000-8000-000000000002';
  const tokenThree = '00000000-0000-4000-8000-000000000003';
  const payload = {
    content: [
      {
        type: 'resource_link',
        uri: 'library:models/hero.glb',
        _meta: { keep: 1, 'cindy/file': { url: `cindy-mcp-app://${viewId}-view/__cindy/files/${tokenOne}`, mimeType: 'model/gltf-binary', size: 100 } },
      },
      {
        type: 'resource_link',
        uri: 'https://example.invalid/external.png',
        _meta: { keep: 2, 'cindy/file': { url: `cindy-mcp-app://${viewId}-view/__cindy/files/${tokenTwo}`, mimeType: 'image/png', size: 50 } },
      },
      {
        type: 'resource_link',
        uri: 'handoff:00000000-0000-4000-8000-0000000000aa',
        _meta: { keep: 3, 'cindy/file': { url: `cindy-mcp-app://${viewId}-view/__cindy/files/${tokenThree}`, mimeType: 'application/octet-stream', size: 20 } },
      },
    ],
  };

  const entries = collectMcpAppFileEntries(payload, viewId);
  expect(entries.get(tokenOne)).toEqual({ token: tokenOne, uri: 'library:models/hero.glb' });
  expect(entries.get(tokenTwo)).toEqual({ token: tokenTwo });
  expect(entries.get(tokenThree)).toEqual({ token: tokenThree, uri: 'handoff:00000000-0000-4000-8000-0000000000aa' });

  const rewritten = rewriteMcpAppFileUrls(payload, (_url, token) => {
    if (token === tokenOne) {
      return {
        size: 17_000_000,
        mimeType: 'model/gltf-binary',
        error: { code: MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE, size: 17_000_000, maxBytes: 16 * 1024 * 1024 },
      };
    }
    if (token === tokenTwo) return undefined;
    return {
      size: 10_000_000,
      mimeType: 'application/octet-stream',
      error: { code: MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT, size: 10_000_000, maxBytes: 40 * 1024 * 1024 },
    };
  }, viewId);

  expect(rewritten.content[0]._meta).toEqual({
    keep: 1,
    'cindy/file': {
      mimeType: 'model/gltf-binary',
      size: 17_000_000,
      error: { code: MCP_APP_REMOTE_FILE_ERROR_TOO_LARGE, size: 17_000_000, maxBytes: 16 * 1024 * 1024 },
    },
  });
  expect(rewritten.content[0]._meta['cindy/file']).not.toHaveProperty('url');
  expect(rewritten.content[1]._meta).toEqual({ keep: 2 });
  expect(rewritten.content[2]._meta).toEqual({
    keep: 3,
    'cindy/file': {
      mimeType: 'application/octet-stream',
      size: 10_000_000,
      error: { code: MCP_APP_REMOTE_FILE_ERROR_VIEW_LIMIT, size: 10_000_000, maxBytes: 40 * 1024 * 1024 },
    },
  });
});
it.each([undefined, '/relative.js'])('requires an absolute SDK URL: %s', url => {
  expect(() => Reflect.apply(withHostAppSdk, undefined, [sdkModule, url])).toThrow();
});

it.each([
  '<head><script type="module">import(["@modelcontextprotocol", "ext-apps"].join("/"))</script></head>',
  '<head><script type="module" src="https://assets.example/app.js"></script></head>',
  '<button onclick="import(\'@modelcontextprotocol/ext-apps\')">Load</button>',
])('prepares the host mapping without inspecting JavaScript: %s', html => {
  expect(withHostAppSdk(html, sdkUrl)).toContain(sdkUrl);
});

it.each([
  { '@modelcontextprotocol/': 'https://vendor.example/mcp/' },
  { '@modelcontextprotocol/': null },
  { '@modelcontextprotocol/ext-apps': null },
])('preserves authored SDK prefix mappings and explicit blocks: %j', imports => {
  const html = '<script type="importmap">' + JSON.stringify({ imports }) + '</script>' + sdkModule;
  expect(withoutRuntime(withHostAppSdk(html, sdkUrl))).toBe(html);
});

it.each([
  { '@cindy/': 'https://own.example/cindy/' },
  { '@cindy/ext-apps': null, '@cindy/ext-apps/': null },
])('preserves author addon mappings without replacing the official SDK: %j', imports => {
  const map = { imports: { '@modelcontextprotocol/ext-apps': '/own-sdk.js', ...imports },
    scopes: { '/page/': { '@cindy/ext-apps': '/scoped.js' } } };
  const html = '<script type="importmap">' + JSON.stringify(map) + '</script>';
  expect(withoutRuntime(withHostAppSdk(html, sdkUrl, { coreUrl: 'https://view.example/core.js', reactUrl: 'https://view.example/react.js' }))).toBe(html);
});

it.each([
  '<!doctype html><head><script type="importmap">{"imports":{"chart":"/chart.js"}}</script><script>const tpl="</head><head>";</script></head><body>App',
  '<!doctype html><head><style>:root{--text:"</head>"}</style><body>App',
  '<!doctype html><script>window.ok=1</script><body>App',
  '<!doctype html><head></head><body>App',
  '<!doctype html><body>App',
  '\uFEFF \n<!-- prefix --><!doctype html><body>App',
])('places an optional marker at the parsed head end without changing default output: %s', (html) => {
  const marker = '<!--test-head-end-->';
  const plain = withHostAppSdk(html, sdkUrl);
  const marked = withHostAppSdk(html, sdkUrl, undefined, marker);
  expect(marked.replace(marker, '')).toBe(plain);
  const parsed = parse(marked.replace(/^\uFEFF/, ''));
  expect(parsed.mode).toBe('no-quirks');
  const root = parsed.childNodes.find(node => node.nodeName === 'html');
  const head = root && 'childNodes' in root ? root.childNodes.find(node => node.nodeName === 'head') : undefined;
  expect(head && 'childNodes' in head ? head.childNodes.at(-1) : undefined)
    .toMatchObject({ nodeName: '#comment', data: 'test-head-end' });
});

describe('remote SDK cache negotiation', () => {
  const sdk = { source: 'export const App = 1;', addons: { 'cindy/view-state': { source: 'core', reactSource: 'react' } } };
  const doc = { viewId: 'view', html: '<p>App', csp: '', prefersBorder: true };
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const input = { op: 'open', clientId: 'card', openId: 'attempt', context: { theme: 'dark' } };
  it('includes the optional composer module bytes in the SDK cache identity', () => {
    const base = { source: 'app', addons: { 'cindy/view-state': { source: 'core', reactSource: 'react' } } } as const;
    const withComposer = { ...base, addons: { ...base.addons, 'cindy/composer-attachment': { source: 'composer-v1' } } };
    expect(mcpAppSdkCacheText(withComposer)).not.toBe(mcpAppSdkCacheText({
      ...withComposer, addons: { ...withComposer.addons, 'cindy/composer-attachment': { source: 'composer-v2' } },
    }));
    expect(mcpAppSdkCacheText(base)).toBe(JSON.stringify(['app', 'core', 'react']));
  });
  it.each(['missing', 'mismatched', 'restarted'])('falls back once to full source for a %s reference', async kind => {
    let cache = new McpAppSdkCache(hash);
    const owner = {};
    if (kind !== 'missing') await cache.open(owner, 'host', input, async () => ({ ...doc, sdk }), () => {});
    if (kind === 'restarted') cache = new McpAppSdkCache(hash);
    let opens = 0;
    const send = vi.fn(async (request: Record<string, unknown>) => request.op === 'teardown' ? {} :
      ++opens === 1 ? { ...doc, sdkRef: 'f'.repeat(64) } : { ...doc, viewId: 'replacement', sdk });
    await expect(cache.open(owner, 'host', input, send, () => {})).resolves.toEqual({ ...doc, viewId: 'replacement', sdk });
    expect(send.mock.calls.map(([request]) => request.op)).toEqual(['open', 'teardown', 'open']);
    expect(send.mock.calls[2][0]).toEqual({ ...input, sdkCacheHashes: [] });
    expect(send.mock.calls[0][0].context).toEqual(input.context);
  });
  it('does not loop on a host that keeps returning an unusable reference', async () => {
    const cache = new McpAppSdkCache(hash);
    const send = vi.fn(async (request: Record<string, unknown>) => request.op === 'teardown' ? {} : { ...doc, sdkRef: 'f'.repeat(64) });
    await expect(cache.open({}, 'host', input, send, () => {})).rejects.toThrow('MCP_APP_INVALID_DOCUMENT');
    expect(send.mock.calls.map(([request]) => request.op)).toEqual(['open', 'teardown', 'open', 'teardown']);
  });
  it('isolates peers and owners and preserves the no-SDK legacy result', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    await cache.open(owner, 'one', input, async () => ({ ...doc, sdk }), () => {});
    const send = vi.fn(async (_request: Record<string, unknown>) => doc);
    await expect(cache.open(owner, 'two', input, send, () => {})).resolves.toEqual(doc);
    expect(send).toHaveBeenLastCalledWith({ ...input, sdkCacheHashes: [] });
    await cache.open({}, 'one', input, send, () => {});
    expect(send).toHaveBeenLastCalledWith({ ...input, sdkCacheHashes: [] });
  });
  it('bounds advertised entries and pins in-flight references through eviction', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    await cache.open(owner, 'host', input, async () => ({ ...doc, sdk }), () => {});
    let finish!: (value: unknown) => void;
    let offered!: string[];
    const pending = cache.open(owner, 'host', input, request => {
      offered = request.sdkCacheHashes as string[];
      return new Promise(resolve => { finish = resolve; });
    }, () => {});
    for (let i = 0; i < 9; i++) await cache.open(owner, 'host', input, async request => {
      expect((request.sdkCacheHashes as string[]).length).toBeLessThanOrEqual(8);
      return { ...doc, sdk: { source: `sdk-${i}` } };
    }, () => {});
    finish({ ...doc, sdkRef: offered[0] });
    await expect(pending).resolves.toEqual({ ...doc, sdk });
    const send = vi.fn(async (_request: Record<string, unknown>) => doc);
    await cache.open(owner, 'host', input, send, () => {});
    expect(send.mock.calls[0][0].sdkCacheHashes).not.toContain(offered[0]);
  });
});

describe('page HTML reuse', () => {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const page = (seed: string) => `<p>${seed}</p>`.padEnd(MCP_APP_HTML_CACHE_MIN_CHARS, ' ');
  const reply = (html: string, extra: Record<string, unknown> = {}) => ({ viewId: 'one', html, csp: '', prefersBorder: true, ...extra });
  const input = { op: 'open', clientId: 'card' };

  it('downloads a page once per host and restores it from the reference', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    const html = page('mivo');
    const first = vi.fn(async (_request: Record<string, unknown>) => reply(html));
    await cache.open(owner, 'host', input, first, () => {});
    expect(first).toHaveBeenCalledExactlyOnceWith({ ...input, sdkCacheHashes: [] });
    const second = vi.fn(async (_request: Record<string, unknown>) => reply('', { viewId: 'two', htmlRef: hash(html) }));
    await expect(cache.open(owner, 'host', { ...input, clientId: 'other' }, second, () => {})).resolves.toEqual(reply(html, { viewId: 'two' }));
    expect(second.mock.calls[0][0].htmlCacheHashes).toEqual([hash(html)]);
    const elsewhere = vi.fn(async (_request: Record<string, unknown>) => reply(html));
    await cache.open(owner, 'other-host', input, elsewhere, () => {});
    expect(elsewhere.mock.calls[0][0]).not.toHaveProperty('htmlCacheHashes');
    await cache.open({}, 'host', input, elsewhere, () => {});
    expect(elsewhere.mock.calls[1][0]).not.toHaveProperty('htmlCacheHashes');
  });

  it('restores the page and the SDK together', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    const html = page('both');
    const sdk = { source: 'sdk' };
    await cache.open(owner, 'host', input, async () => reply(html, { sdk }), () => {});
    await expect(cache.open(owner, 'host', input, async request => reply('', {
      htmlRef: (request.htmlCacheHashes as string[])[0], sdkRef: (request.sdkCacheHashes as string[])[0],
    }), () => {})).resolves.toEqual(reply(html, { sdk }));
  });

  it('never offers page hashes to the strict session operation or for small pages', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    await cache.open(owner, 'host', input, async () => reply('<p>small'), () => {});
    const send = vi.fn(async (_request: Record<string, unknown>) => reply(page('large')));
    await cache.open(owner, 'host', input, send, () => {});
    expect(send.mock.calls[0][0]).not.toHaveProperty('htmlCacheHashes');
    await cache.open(owner, 'host', { op: 'open-session' }, send, () => {});
    expect(send.mock.calls[1][0]).toEqual({ op: 'open-session', sdkCacheHashes: [] });
  });

  it('reopens once without offers when the host returns an unknown page reference', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    const html = page('known');
    await cache.open(owner, 'host', input, async () => reply(html), () => {});
    let opens = 0;
    const send = vi.fn(async (request: Record<string, unknown>) => request.op === 'teardown' ? {} :
      ++opens === 1 ? reply('', { htmlRef: 'f'.repeat(64) }) : reply(page('fresh'), { viewId: 'two' }));
    await expect(cache.open(owner, 'host', { ...input, htmlCacheHashes: ['0'.repeat(64)] }, send, () => {}))
      .resolves.toEqual(reply(page('fresh'), { viewId: 'two' }));
    expect(send.mock.calls.map(([request]) => request.op)).toEqual(['open', 'teardown', 'open']);
    expect(send.mock.calls[0][0].htmlCacheHashes).toEqual([hash(html)]);
    expect(send.mock.calls[2][0]).toEqual({ ...input, sdkCacheHashes: [] });
    const stubborn = vi.fn(async (request: Record<string, unknown>) => request.op === 'teardown' ? {} : reply('', { htmlRef: 'f'.repeat(64) }));
    await expect(cache.open(owner, 'host', input, stubborn, () => {})).rejects.toThrow('MCP_APP_INVALID_DOCUMENT');
    expect(stubborn.mock.calls.map(([request]) => request.op)).toEqual(['open', 'teardown', 'open', 'teardown']);
  });

  it('bounds retained pages by total size and keeps the most recently used', async () => {
    const cache = new McpAppSdkCache(hash);
    const owner = {};
    const large = (seed: string) => seed.padEnd(1.5 * 1024 * 1024, ' ');
    for (const seed of ['a', 'b']) await cache.open(owner, 'host', input, async () => reply(large(seed)), () => {});
    await cache.open(owner, 'host', input, async () => reply('', { htmlRef: hash(large('a')) }), () => {});
    await cache.open(owner, 'host', input, async () => reply(large('c')), () => {});
    const send = vi.fn(async (_request: Record<string, unknown>) => reply('<p>end'));
    await cache.open(owner, 'host', input, send, () => {});
    expect(send.mock.calls[0][0].htmlCacheHashes).toEqual([hash(large('a')), hash(large('c'))]);
  });
});

it('starts with an empty SDK declaration after process-local cache replacement', async () => {
  const hash = (text: string) => createHash('sha256').update(text).digest('hex');
  const doc = { viewId: 'one', html: '<p>App', csp: '', prefersBorder: true, sdk: { source: 'sdk' } };
  const owner = {};
  const input = { op: 'open', clientId: 'card' };
  await new McpAppSdkCache(hash).open(owner, 'host', input, async () => doc, () => {});
  const restarted = new McpAppSdkCache(hash);
  const send = vi.fn(async (_request: Record<string, unknown>) => doc);
  await expect(restarted.open(owner, 'host', input, send, () => {})).resolves.toEqual(doc);
  expect(send).toHaveBeenCalledExactlyOnceWith({ ...input, sdkCacheHashes: [] });
});

it('preserves optional source snapshots and normalizes unknown provenance without private fields', () => {
  const content = { mcpAppHistory: { version: 1, title: 'Planner · Local installation', text: 'Saved',
    plugin: { name: 'Planner', source: { kind: 'future-market', token: 'private' }, trust: 'private' } } };
  expect(projectMcpAppContent(content, true)).toEqual({ mcpAppHistory: { version: 1, title: content.mcpAppHistory.title, text: 'Saved',
    plugin: { name: 'Planner', source: { kind: 'unknown' } } } });
  expect(parseMcpAppHistory({ mcpAppHistory: { version: 1, title: 'Planner', text: 'Saved', plugin: { name: 'Planner' } } }))
    .toEqual({ title: 'Planner', text: 'Saved', plugin: { name: 'Planner' } });
});

it('strips organization namespace from history while retaining strict Host source validation', () => {
  for (const source of [{ kind: 'organization', namespace: 'acme' }, { kind: 'organization' }]) {
    const value = { mcpAppHistory: { version: 1, title: 'Planner', text: '', plugin: { name: 'Planner', source } } };
    expect(projectMcpAppContent(value, true)).toEqual({ mcpAppHistory: { version: 1, title: 'Planner', text: '',
      plugin: { name: 'Planner', source: { kind: 'organization' } } } });
  }
  expect(parsePluginInstallationSource({ kind: 'organization' })).toEqual({ kind: 'unknown' });
  expect(parsePluginInstallationSource({ kind: 'organization', namespace: 'acme' })).toEqual({ kind: 'organization', namespace: 'acme' });
});
it.each([true, {}, { name: 42 }, { name: 'Team reports', serverId: 'private' }])('tolerates old or malformed custom MCP identity (%j)', customMcp => {
  const parsed = parseMcpAppHistory({ mcpAppHistory: { version: 1, title: 'Tool title', text: '', customMcp } });
  expect(parsed).toEqual({ title: 'Tool title', text: '', customMcp: typeof customMcp === 'object' && customMcp.name === 'Team reports' ? { name: 'Team reports' } : true });
});

it('preserves a bounded declared card height through repeated public history projection', () => {
  for (const [input, expected] of [[240, 240], [42, 80], [1000, 720], ['240', undefined]] as const) {
    const content = { mcpAppHistory: { version: 1, title: 'Page', text: '', plugin: { name: 'Page' }, initialHeight: input } };
    const projected = projectMcpAppContent(projectMcpAppContent(content, true), true);
    expect(parseMcpAppHistory(projected)).toEqual({ title: 'Page', text: '', plugin: { name: 'Page' },
      ...(expected !== undefined ? { initialHeight: expected } : {}) });
  }
});

it('gates ui/message in the sandbox wrapper on browser userActivation with a single-use async grace window', () => {
  const html = mcpAppSandboxDocument('bridge-key', 'http://127.0.0.1:5001/resource.html');
  const script = html.slice(html.indexOf('<script>') + 8, html.indexOf('</script>'));
  const handlers = new Map<string, (event: unknown) => void>();
  const frame = { setAttribute: vi.fn(), style: {}, src: '', srcdoc: '', contentWindow: { postMessage: vi.fn() } };
  const posted: Array<{ key: string; message: { id?: number; method?: string } }> = [];
  const userActivation = { isActive: false };
  let now = 1_000;
  const window = {
    location: { href: 'http://127.0.0.1:5000/sandbox.html' },
    ReactNativeWebView: { postMessage: (raw: string) => posted.push(JSON.parse(raw)) },
    parent: { postMessage: vi.fn() },
    addEventListener: (name: string, fn: (event: unknown) => void) => handlers.set(name, fn),
  };
  new Script(script).runInNewContext({
    window,
    document: { createElement: () => frame, body: { appendChild: vi.fn() } },
    navigator: { userActivation },
    performance: { now: () => now },
    URL,
  });
  const receive = handlers.get('message')!;
  const origin = 'http://127.0.0.1:5001';
  const page = (data: unknown) => receive({ source: frame.contentWindow, origin, data });
  const send = (id: number) => ({ jsonrpc: '2.0', id, method: 'ui/message', params: { role: 'user', content: [{ type: 'text', text: `m-${id}` }] } });
  receive({ source: window, data: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-resource-ready', params: {} } });
  posted.length = 0;

  page({ type: 'cindy:resource-activation' });
  page({ type: 'cindy:resource-interaction' });
  page(send(1));
  expect(posted).toEqual([]);
  expect(frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, origin);

  userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 2, method: 'ui/update-model-context', params: {} });
  userActivation.isActive = false;
  now += 6_000;
  page(send(3));
  page(send(4));
  expect(posted.map(item => item.message.id)).toEqual([2, 3]);
  expect(frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 4, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, origin);

  userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 5, method: 'ui/update-model-context', params: {} });
  userActivation.isActive = false;
  now += 10_001;
  page(send(6));
  expect(posted.map(item => item.message.id)).toEqual([2, 3, 5]);
  expect(frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 6, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, origin);

  userActivation.isActive = true;
  page({ jsonrpc: '2.0', id: 7, method: 'ui/update-model-context', params: {} });
  userActivation.isActive = false;
  page({ jsonrpc: '2.0', id: 8, method: 'ui/initialize', params: {} });
  page(send(9));
  expect(posted.map(item => item.message.id)).toEqual([2, 3, 5, 7, 8]);
  expect(frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 9, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, origin);

  userActivation.isActive = true;
  page(send(10));
  now += 500;
  page(send(11));
  expect(posted.map(item => item.message.id)).toEqual([2, 3, 5, 7, 8, 10, 11]);

  page({ type: 'cindy:resource-activation' });
  userActivation.isActive = false;
  now += 6_000;
  page(send(12));
  page(send(13));
  expect(posted.map(item => item.message.id)).toEqual([2, 3, 5, 7, 8, 10, 11, 12]);
  expect(frame.contentWindow.postMessage).toHaveBeenLastCalledWith({
    jsonrpc: '2.0', id: 13, error: { code: -32000, message: 'MCP_APP_USER_ACTION_REQUIRED' },
  }, origin);
});

it('reports trusted non-repeating interactions from data-cindy-runtime and reinstalls after document.open', () => {
  const prepared = withHostAppSdk('<!doctype html><head></head><body>App</body>', sdkUrl);
  const match = prepared.match(/<script data-cindy-runtime>([\s\S]*?)<\/script>/);
  expect(match).toBeTruthy();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const postMessage = vi.fn();
  const windowObj = {
    parent: { postMessage },
    addEventListener: (name: string, fn: (event: unknown) => void) => {
      const list = listeners.get(name) ?? [];
      list.push(fn);
      listeners.set(name, list);
    },
    removeEventListener: vi.fn(),
  };
  class FakeForm {
    get method() { return 'get'; }
    submit() {}
  }
  class FakeDocument {
    open() { listeners.clear(); return this; }
    write() {}
    writeln() {}
  }
  const doc = new FakeDocument();
  new Script(match![1]).runInNewContext({
    window: windowObj,
    document: doc,
    Document: FakeDocument,
    HTMLFormElement: FakeForm,
  });
  const emit = (type: string, event: { isTrusted: boolean; repeat?: boolean }) => {
    for (const fn of listeners.get(type) ?? []) fn(event);
  };
  emit('pointerdown', { isTrusted: false });
  emit('pointerup', { isTrusted: true, repeat: true });
  emit('keydown', { isTrusted: true, repeat: true });
  expect(postMessage).not.toHaveBeenCalled();

  emit('pointerdown', { isTrusted: true });
  emit('pointerup', { isTrusted: true });
  emit('touchend', { isTrusted: true });
  emit('keydown', { isTrusted: true, repeat: false });
  expect(postMessage.mock.calls).toEqual([
    [{ type: 'cindy:resource-activation' }, '*'],
    [{ type: 'cindy:resource-activation' }, '*'],
    [{ type: 'cindy:resource-activation' }, '*'],
    [{ type: 'cindy:resource-activation' }, '*'],
  ]);

  postMessage.mockClear();
  doc.open();
  emit('pointerup', { isTrusted: true });
  expect(postMessage.mock.calls).toEqual([[{ type: 'cindy:resource-activation' }, '*']]);
});

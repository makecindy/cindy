// @vitest-environment jsdom
import { beforeEach, expect, it, vi } from "vitest";
import { Script } from 'node:vm';

const state = vi.hoisted(() => ({
  files: new Map<string, string>(),
  removed: [] as string[],
  start: vi.fn(),
  stop: vi.fn(),
  random: 0,
  os: "android",
  hostAvailable: true,
  startAvailable: true,
}));
vi.mock("react-native", () => ({ Platform: { get OS() { return state.os; } } }));
vi.mock("expo-crypto", () => ({
  getRandomBytes: (size: number) => new Uint8Array(size).fill(++state.random),
}));
vi.mock("../../modules/cindy-html-preview/src/CindyHtmlPreviewModule", () => ({
  default: {
    get appHostAvailable() { return state.hostAvailable; },
    get startApp() { return state.startAvailable ? state.start : undefined; },
    stop: state.stop,
  },
}));
vi.mock("expo-file-system", () => {
  class Directory {
    uri: string;
    constructor(...parts: Array<string | { uri: string }>) {
      this.uri = parts
        .map((part) => (typeof part === "string" ? part : part.uri))
        .join("/");
    }
    get exists() {
      return this.uri.endsWith("/mcp-apps") ? false : true;
    }
    create() {}
    delete() {
      state.removed.push(this.uri);
    }
  }
  class File extends Directory {
    writeSync(value: string) {
      state.files.set(this.uri, value);
    }
  }
  return { Directory, File, Paths: { cache: "file:///cache" } };
});
import { MCP_APP_FOCUS_SCRIPT, MCP_APP_STORAGE_BOOTSTRAP, prepareMcpAppNativeDocument } from "../session/mcpAppNativeDocument";

const document = {
  viewId: "view",
  html: "<script>window.app=true</script>",
  csp: "default-src 'none'; script-src 'unsafe-inline'; form-action 'none'",
  prefersBorder: true,
};
beforeEach(() => {
  state.files.clear();
  state.removed = [];
  state.random = 0;
  state.os = "android";
  state.hostAvailable = true;
  state.startAvailable = true;
  state.start
    .mockReset()
    .mockImplementation(
      async (_root, _entry, token) =>
        `http://127.0.0.1:${5000 + state.start.mock.calls.length}/__cindy/${token}`,
    );
  state.stop.mockReset().mockResolvedValue(undefined);
});
it.each(['host', 'server'])('requires a compatible native %s before writing private files', async (missing) => {
  if (missing === 'host') state.hostAvailable = false;
  else state.startAvailable = false;
  await expect(prepareMcpAppNativeDocument(document, 'native-key'))
    .rejects.toThrow('MCP_APP_NATIVE_UPDATE_REQUIRED');
  expect(state.files.size).toBe(0);
  expect(state.start).not.toHaveBeenCalled();
  expect(state.stop).not.toHaveBeenCalled();
});
it.each([true, false])('serves a load publisher according to the bound Session mode (%s)', async hasDocumentMode => {
  const readyWhen = hasDocumentMode ? 'document-load' : undefined;
  const view = await prepareMcpAppNativeDocument({ ...document, readyWhen }, 'view-key', true);
  try {
    const html = state.files.get("file:///cache/mcp-apps/" + "01".repeat(24) + "/0");
    expect(html?.includes('data-cindy-resource-presented')).toBe(hasDocumentMode);
  } finally { await view.close(); }
});
it("serves complete App HTML and its exact CSP on a different origin from the trusted proxy", async () => {
  const view = await prepareMcpAppNativeDocument(document, "native-key");
  expect(new URL(view.source.uri).origin).not.toBe(
    new URL(view.resourceUrl).origin,
  );
  const [resource, proxy] = state.start.mock.calls;
  expect(resource[3]).toBe(document.csp);
  expect(resource[3]).toContain("form-action 'none'");
  expect(resource[1]).toBe('initialize.html');
  expect(resource[4]).toEqual([["initialize.html", "2", "text/html"], ["resource.html", "0", "text/html"]]);
  expect(
    state.files.get("file:///cache/mcp-apps/" + "01".repeat(24) + "/0")?.replace(/<script data-cindy-runtime>[\s\S]*?<\/script>/, "").replace(/<script data-cindy-mobile-focus>[\s\S]*?<\/script>/, "").replace(/<script type="importmap">[\s\S]*?<\/script>/, ""),
  ).toBe(document.html);
  expect(state.files.get("file:///cache/mcp-apps/" + "01".repeat(24) + "/0")).toContain(new URL('/__cindy/sdk/ext-apps/app.js', view.resourceUrl).href);
  expect(state.files.has("file:///cache/mcp-apps/" + "01".repeat(24) + "/3")).toBe(false);
  expect(proxy[4]).toEqual([["proxy.html", "1", "text/html"]]);
  expect(proxy[3]).toContain("frame-src " + new URL(view.resourceUrl).origin);
  expect(proxy[3]).toContain("connect-src 'none'");
  expect(proxy[3]).toContain("form-action 'none'");
  const html = state.files.get(
    "file:///cache/mcp-apps/" + "01".repeat(24) + "/1",
  )!;
  expect(html).toContain(
    "const expectedResourceUrl=" + JSON.stringify(view.resourceUrl),
  );
  expect(view.documentUrls).toEqual([
    view.source.uri,
    "http://127.0.0.1:5002/proxy.html",
    view.resourceUrl,
    "http://127.0.0.1:5001/initialize.html",
    "http://127.0.0.1:5001/resource.html",
  ]);
  await Promise.all([view.close(), view.close()]);
  expect(state.stop.mock.calls.map(([token]) => token)).toEqual([
    "01".repeat(24),
    "02".repeat(24),
  ]);
  expect(state.removed).toHaveLength(1);
});
it('clears DOM storage and waits for IndexedDB deletion before loading untrusted HTML', async () => {
  const localStorage = { clear: vi.fn() };
  const sessionStorage = { clear: vi.fn() };
  const pending: Array<{ onsuccess?: () => void; onerror?: () => void; onblocked?: () => void }> = [];
  const replace = vi.fn();
  const indexedDB = { databases: async () => [{ name: 'old-app' }, { name: 'other-db' }],
    deleteDatabase: vi.fn(() => { const request = {}; pending.push(request); return request; }) };
  const script = MCP_APP_STORAGE_BOOTSTRAP.split('<script>')[1].split('</script>')[0];
  const result = new Script(script).runInNewContext({ localStorage, sessionStorage, indexedDB, location: { replace } });
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  expect(localStorage.clear).toHaveBeenCalledOnce();
  expect(sessionStorage.clear).toHaveBeenCalledOnce();
  expect(indexedDB.deleteDatabase.mock.calls).toEqual([['old-app'], ['other-db']]);
  expect(replace).not.toHaveBeenCalled();
  pending[0].onsuccess!();
  await Promise.resolve();
  expect(replace).not.toHaveBeenCalled();
  pending[1].onsuccess!();
  await result;
  expect(replace).toHaveBeenCalledWith('/resource.html');
});
it.each(['onerror', 'onblocked'])('does not load an App when storage deletion signals %s', async (event) => {
  const request: Record<string, () => void> = {};
  const replace = vi.fn();
  const script = MCP_APP_STORAGE_BOOTSTRAP.split('<script>')[1].split('</script>')[0];
  const result = new Script(script).runInNewContext({ localStorage: { clear() {} }, sessionStorage: { clear() {} },
    indexedDB: { databases: async () => [{ name: 'old-app' }], deleteDatabase: () => request }, location: { replace } });
  await vi.waitFor(() => expect(request[event]).toBeTypeOf('function'));
  request[event]();
  await result;
  expect(replace).not.toHaveBeenCalled();
});
it('reports an outdated Android WebView without opening the page when IndexedDB cannot list databases', async () => {
  const view = await prepareMcpAppNativeDocument(document, 'native-key');
  try {
    const root = 'file:///cache/mcp-apps/' + '01'.repeat(24);
    const probe = state.files.get(root + '/1')!.split('<script>')[1].split('</script>')[0];
    const postMessage = vi.fn();
    const indexedDB = { deleteDatabase: vi.fn() };
    const replace = vi.fn();
    new Script(probe).runInNewContext({ indexedDB, window: { ReactNativeWebView: { postMessage } } });
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(JSON.stringify({
      key: 'native-key',
      message: { jsonrpc: '2.0', method: 'ui/notifications/sandbox-webview-update-required' },
    }));

    const bootstrap = state.files.get(root + '/2')!.split('<script>')[1].split('</script>')[0];
    await new Script(bootstrap).runInNewContext({
      indexedDB, localStorage: { clear() {} }, sessionStorage: { clear() {} }, location: { replace },
    });
    expect(replace).not.toHaveBeenCalled();
  } finally {
    await view.close();
  }
});
it.each([1, 2])(
  "reclaims every attempted server and the private cache when start %s fails",
  async (failed) => {
    state.start.mockImplementation(async (_root, _entry, token) => {
      if (state.start.mock.calls.length === failed)
        throw new Error("START_FAILED");
      return `http://127.0.0.1:5001/__cindy/${token}`;
    });
    await expect(
      prepareMcpAppNativeDocument(document, "native-key"),
    ).rejects.toThrow("START_FAILED");
    expect(state.stop).toHaveBeenCalledTimes(failed);
    expect(state.removed).toHaveLength(1);
  },
);
it("rejects a native response that would place App and proxy on one origin", async () => {
  state.start.mockResolvedValue("http://127.0.0.1:5001/document");
  await expect(
    prepareMcpAppNativeDocument(document, "native-key"),
  ).rejects.toThrow("MCP_APP_INVALID_ORIGIN");
  expect(state.stop).toHaveBeenCalledTimes(2);
  expect(state.removed).toHaveLength(1);
});
it("waits for every server to stop before removing its files, even when one stop fails", async () => {
  const view = await prepareMcpAppNativeDocument(document, "native-key");
  let finish!: () => void;
  state.stop
    .mockRejectedValueOnce(new Error("STOP_FAILED"))
    .mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
  const closing = view.close();
  const result = expect(closing).rejects.toThrow("STOP_FAILED");
  await Promise.resolve();
  expect(state.removed).toHaveLength(0);
  finish();
  await result;
  expect(state.removed).toHaveLength(1);
});

it('routes the executor SDK in the App origin and cleans it up with the View', async () => {
  const sdk = { source: 'export class App {}' };
  const view = await prepareMcpAppNativeDocument({ ...document, html: '<script type="module">import "@modelcontextprotocol/ext-apps";window.app=true</script>', sdk }, 'native-key');
  expect(state.start.mock.calls[0][4]).toContainEqual(['__cindy/sdk/ext-apps/app.js', '3', 'text/javascript']);
  const root = 'file:///cache/mcp-apps/' + '01'.repeat(24);
  expect(state.files.get(root + '/3')).toBe(sdk.source);
  const html = state.files.get(root + '/0')!;
  expect(html).toContain(new URL('/__cindy/sdk/ext-apps/app.js', view.resourceUrl).href);
  expect(html.indexOf('type="importmap"')).toBeLessThan(html.indexOf('window.app'));
  expect(state.start.mock.calls[0][3]).toBe(document.csp);
  await view.close();
  expect(state.removed).toContain(root);
});
it('routes both optional Cindy state modules through the existing native asset list', async () => {
  const sdk = { source: 'export class App {}', addons: { 'cindy/view-state': { source: 'export function createViewState(){}', reactSource: 'export function createViewStateHooks(){}' } } };
  let manifest: string[][] = [];
  state.start.mockImplementationOnce(async (_root, _entry, token, _csp, entries: string[][]) => {
    manifest = entries.map(row => [...row]);
    const root = 'file:///cache/mcp-apps/' + '01'.repeat(24);
    expect(state.files.get(root + '/4')).toBe(sdk.addons['cindy/view-state'].source);
    expect(state.files.get(root + '/5')).toBe(sdk.addons['cindy/view-state'].reactSource);
    return `http://127.0.0.1:5001/__cindy/${token}`;
  });
  const view = await prepareMcpAppNativeDocument({ ...document, sdk }, 'native-key');
  expect(manifest).toContainEqual(['__cindy/sdk/cindy/view-state.js', '4', 'text/javascript']);
  expect(manifest).toContainEqual(['__cindy/sdk/cindy/view-state-react.js', '5', 'text/javascript']);
  const root = 'file:///cache/mcp-apps/' + '01'.repeat(24);
  expect(state.files.get(root + '/4')).toBe(sdk.addons['cindy/view-state'].source);
  expect(state.files.get(root + '/5')).toBe(sdk.addons['cindy/view-state'].reactSource);
  expect(state.files.get(root + '/0')).toContain('http://127.0.0.1:5001/__cindy/sdk/cindy/view-state.js');
  await view.close();
});

it('ignores malformed optional SDK metadata on the phone', async () => {
  const view = await prepareMcpAppNativeDocument({ ...document, sdk: { source: 7 } } as never, 'native-key');
  expect(state.start.mock.calls[0][4]).toEqual([['initialize.html', '2', 'text/html'], ['resource.html', '0', 'text/html']]);
  expect(state.files.get('file:///cache/mcp-apps/' + '01'.repeat(24) + '/0')?.replace(/<script data-cindy-runtime>[\s\S]*?<\/script>/, '').replace(/<script data-cindy-mobile-focus>[\s\S]*?<\/script>/, "").replace(/<script type="importmap">[\s\S]*?<\/script>/, '')).toBe(document.html);
  await view.close();
});

it('ignores malformed addons while keeping the official SDK on an older payload', async () => {
  const sdk = { source: 'export class App {}', addons: { 'cindy/view-state': { source: 7 } } };
  const view = await prepareMcpAppNativeDocument({ ...document, sdk } as never, 'native-key');
  const root = 'file:///cache/mcp-apps/' + '01'.repeat(24);
  expect(state.files.get(root + '/3')).toBe(sdk.source);
  expect(state.files.has(root + '/4')).toBe(false);
  expect(state.files.get(root + '/0')).not.toContain('@cindy/ext-apps');
  await view.close();
});

it('reports editable focus geometry and blur through the existing resource bridge', () => {
  const listeners = new Map<string, () => void>();
  const postMessage = vi.fn();
  let flush = () => {};
  const document = { activeElement: { value: 'must-not-leave-resource', matches: () => true,
    getBoundingClientRect: () => ({ top: 90, bottom: 210 }) } as any,
    addEventListener: (name: string, callback: () => void) => listeners.set(name, callback) };
  new Script(MCP_APP_FOCUS_SCRIPT.slice(MCP_APP_FOCUS_SCRIPT.indexOf('>') + 1, MCP_APP_FOCUS_SCRIPT.lastIndexOf('</script>'))).runInNewContext({ document,
    window: { addEventListener() {} }, parent: { postMessage }, requestAnimationFrame: (callback: () => void) => { flush = callback; } });
  listeners.get('focusin')!(); flush();
  expect(postMessage.mock.calls[0][0]).toEqual({ jsonrpc: '2.0', method: 'ui/notifications/cindy-mobile-focus', params: { top: 90, bottom: 210 } });
  document.activeElement = { matches: () => false };
  listeners.get('focusout')!(); flush();
  expect(postMessage.mock.calls[1][0].params).toBeNull();
});

it('reports the textarea caret line after selection and scroll changes without exposing text', () => {
  const frame = globalThis.document.createElement('iframe');
  globalThis.document.body.appendChild(frame);
  const window = frame.contentWindow as Window & typeof globalThis;
  window.document.body.innerHTML = '<textarea style="padding:10px;border:2px solid;font:16px/24px sans-serif">private draft</textarea>';
  const field = window.document.querySelector('textarea')!;
  field.getBoundingClientRect = () => ({ top: 100, bottom: 600, height: 500 } as DOMRect);
  Object.defineProperties(field, { clientWidth: { value: 300 }, clientHeight: { value: 496 }, offsetHeight: { value: 500 }, clientTop: { value: 2 } });
  let lineTop = 450;
  const prefixes: string[] = [];
  const createRange = window.document.createRange.bind(window.document);
  const rangeSpy = vi.spyOn(window.document, 'createRange').mockImplementation(() => {
    const range = createRange();
    range.getBoundingClientRect = () => {
      prefixes.push(range.startContainer.parentElement!.previousSibling!.textContent!);
      return { top: lineTop, bottom: lineTop + 24, height: 24 } as DOMRect;
    };
    return range;
  });
  const postMessage = vi.fn();
  let flush = () => {};
  new Script(MCP_APP_FOCUS_SCRIPT.slice(MCP_APP_FOCUS_SCRIPT.indexOf('>') + 1, MCP_APP_FOCUS_SCRIPT.lastIndexOf('</script>'))).runInNewContext({ document: window.document, window, getComputedStyle: window.getComputedStyle.bind(window), parent: { postMessage }, requestAnimationFrame: (callback: () => void) => { flush = callback; } });
  try {
    field.focus();
    field.setSelectionRange(13, 13);
    flush();
    expect(postMessage.mock.lastCall![0]).toEqual({ jsonrpc: '2.0', method: 'ui/notifications/cindy-mobile-focus', params: { top: 552, bottom: 576 } });
    expect(prefixes.at(-1)).toBe('private draft');
    field.setSelectionRange(2, 10, 'backward');
    lineTop = 210;
    window.document.dispatchEvent(new window.Event('selectionchange'));
    flush();
    expect(prefixes.at(-1)).toBe('pr');
    expect(postMessage.mock.lastCall![0].params).toEqual({ top: 312, bottom: 336 });
    field.scrollTop = 100;
    field.dispatchEvent(new window.Event('scroll'));
    flush();
    expect(postMessage.mock.lastCall![0].params).toEqual({ top: 212, bottom: 236 });
    expect(window.document.body.children).toHaveLength(1);
  } finally { rangeSpy.mockRestore(); frame.remove(); }
});

it('reveals the contenteditable caret, a new empty line and an empty editor', () => {
  const frame = globalThis.document.createElement('iframe');
  globalThis.document.body.appendChild(frame);
  const window = frame.contentWindow as Window & typeof globalThis;
  window.document.body.innerHTML = '<div contenteditable="true" tabindex="0" style="font:16px/24px sans-serif;padding:10px;border:2px solid">private rich text</div>';
  const field = window.document.querySelector('div')!;
  Object.defineProperty(field, 'isContentEditable', { value: true });
  field.getBoundingClientRect = () => ({ top: 100, bottom: 600, height: 500 } as DOMRect);
  Object.defineProperties(field, { clientHeight: { value: 496 }, clientTop: { value: 2 }, offsetHeight: { value: 500 } });
  let height = 22;
  let lineTop = 520;
  let offset: number | undefined;
  const createRange = window.document.createRange.bind(window.document);
  const rangeSpy = vi.spyOn(window.document, 'createRange').mockImplementation(() => {
    const range = createRange();
    range.getBoundingClientRect = () => {
      offset = range.startOffset;
      const lineHeight = range.collapsed ? height : 22;
      return { top: lineTop, bottom: lineTop + lineHeight, height: lineHeight } as DOMRect;
    };
    return range;
  });
  const postMessage = vi.fn();
  let flush = () => {};
  new Script(MCP_APP_FOCUS_SCRIPT.slice(MCP_APP_FOCUS_SCRIPT.indexOf('>') + 1, MCP_APP_FOCUS_SCRIPT.lastIndexOf('</script>'))).runInNewContext({ document: window.document, window, getComputedStyle: window.getComputedStyle.bind(window), parent: { postMessage }, requestAnimationFrame: (callback: () => void) => { flush = callback; } });
  try {
    field.focus();
    window.getSelection()!.setBaseAndExtent(field.firstChild!, 10, field.firstChild!, 2);
    window.document.dispatchEvent(new window.Event('selectionchange'));
    flush();
    expect(offset).toBe(2);
    expect(postMessage.mock.lastCall![0].params).toEqual({ top: 520, bottom: 542 });
    field.style.overflowY = 'auto';
    lineTop = 820;
    field.dispatchEvent(new window.Event('scroll'));
    flush();
    expect(postMessage.mock.lastCall![0].params).toEqual({ top: 576, bottom: 598 });
    lineTop = 520;
    height = 0;
    field.innerHTML = '<div><br></div>';
    window.getSelection()!.collapse(field.firstChild!, 0);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
    flush();
    expect(postMessage.mock.lastCall![0].params).toEqual({ top: 520, bottom: 542 });
    field.replaceChildren();
    window.getSelection()!.collapse(field, 0);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
    flush();
    expect(postMessage.mock.lastCall![0].params).toEqual({ top: 112, bottom: 136 });
    field.blur(); flush();
    expect(postMessage.mock.lastCall![0].params).toBeNull();
  } finally { rangeSpy.mockRestore(); frame.remove(); }
});

it('hands a fitting iOS document to the conversation and restores scrolling when it outgrows the viewport', async () => {
  state.os = 'ios';
  await prepareMcpAppNativeDocument(document, 'native-key');
  const html = state.files.get('file:///cache/mcp-apps/' + '01'.repeat(24) + '/0')!;
  const iframe = globalThis.document.createElement('iframe');
  globalThis.document.body.appendChild(iframe);
  try {
    const win = iframe.contentWindow as Window & typeof globalThis;
    const doc = win.document;
    const resource = new win.DOMParser().parseFromString(html, 'text/html');
    const script = resource.querySelector('script[data-cindy-ios-scroll]');
    let height = 2200;
    let width = 360;
    let resize = () => {};
    Object.defineProperties(doc.documentElement, {
      scrollHeight: { get: () => height },
      scrollWidth: { get: () => width },
    });
    if (script) new Script(script.textContent!).runInNewContext({
      window: win, document: doc, innerHeight: 2198, innerWidth: 360,
      getComputedStyle: win.getComputedStyle.bind(win),
      ResizeObserver: class {
        constructor(callback: () => void) { resize = callback; }
        observe() {}
      },
    });
    doc.dispatchEvent(new win.Event('DOMContentLoaded'));
    const media = () => doc.querySelector('style')?.media;
    expect(media()).toBe('all');
    height = 6300;
    resize();
    expect(media()).toBe('not all');
    height = 420;
    width = 800;
    doc.dispatchEvent(new win.Event('touchstart'));
    expect(media()).toBe('not all');
    width = 360;
    win.dispatchEvent(new win.Event('resize'));
    expect(media()).toBe('all');
    doc.documentElement.style.overflowY = 'scroll';
    resize();
    expect(media()).toBe('not all');
    expect(doc.documentElement.style.overflowY).toBe('scroll');
  } finally {
    iframe.remove();
  }
});

it('uses a readable editing size only for the focused small text input on iOS', async () => {
  state.os = 'ios';
  await prepareMcpAppNativeDocument(document, 'native-key');
  const html = state.files.get('file:///cache/mcp-apps/' + '01'.repeat(24) + '/0')!;
  const iframe = globalThis.document.createElement('iframe');
  globalThis.document.body.append(iframe);
  try {
    const win = iframe.contentWindow as Window & typeof globalThis;
    const doc = win.document;
    const script = new win.DOMParser().parseFromString(html, 'text/html')
      .querySelector('script[data-cindy-ios-scroll]')!;
    doc.head.innerHTML = '<style>input {font-size:13px} .large {font-size:21px}</style>';
    doc.body.innerHTML = '<input value="draft"><input class="large"><input readonly>';
    new Script(script.textContent!).runInNewContext({
      window: win, document: doc, HTMLInputElement: win.HTMLInputElement,
      innerHeight: 500, innerWidth: 360, getComputedStyle: win.getComputedStyle.bind(win),
      ResizeObserver: class { observe() {} },
    });
    doc.dispatchEvent(new win.Event('DOMContentLoaded'));
    const [small, large, readOnly] = Array.from(doc.querySelectorAll('input'));
    const size = (field: HTMLInputElement) => win.getComputedStyle(field).fontSize;
    small.setSelectionRange(1, 3);
    small.focus();
    expect(size(small)).toBe('16px');
    expect([small.value, small.selectionStart, small.selectionEnd]).toEqual(['draft', 1, 3]);
    small.blur();
    expect(size(small)).toBe('13px');
    small.focus();
    small.remove();
    large.focus();
    expect(size(large)).toBe('21px');
    readOnly.focus();
    expect(size(readOnly)).toBe('13px');
  } finally {
    iframe.remove();
  }
});

it('mounts a code package at its original hierarchy with a private list for each View', async () => {
  const wasm = new Uint8Array([0, 97, 115, 109]);
  const files = new Map([
    ['data/测试.json', new Uint8Array([123, 125])],
    ['code/entry.mjs', new Uint8Array([59])],
    ['font/regular.woff2', new Uint8Array([1])],
    ['code/core.wasm', wasm],
  ]);
  const viewPackage = { html: '<div id="bundled"></div>', entry: 'pages/文档.html', files, size: 75 };
  const first = await prepareMcpAppNativeDocument(document, 'key-a', false, viewPackage);
  const second = await prepareMcpAppNativeDocument(document, 'key-b', false, viewPackage);
  const [firstSource, firstProxy, secondSource] = state.start.mock.calls;
  expect(firstSource[0]).not.toBe(secondSource[0]);
  expect(firstSource[4]).toEqual([
    ['initialize.html', '2', 'text/html'],
    ['__cindy/assets/pages/文档.html', '0', 'text/html'],
    ['__cindy/assets/data/测试.json', '6', 'application/json'],
    ['__cindy/assets/code/entry.mjs', '7', 'text/javascript'],
    ['__cindy/assets/font/regular.woff2', '8', 'font/woff2'],
    ['__cindy/assets/code/core.wasm', '9', 'application/wasm'],
  ]);
  expect(firstSource[3]).toBe(document.csp);
  expect(firstProxy[4]).toEqual([['proxy.html', '1', 'text/html']]);
  expect(state.files.get('file://' + firstSource[0] + '/9')).toEqual(wasm);
  const entryPath = '/__cindy/assets/pages/' + encodeURIComponent('文档.html');
  expect(state.files.get('file://' + firstSource[0] + '/2')).toContain(entryPath);
  expect(first.documentUrls).toContain(new URL(entryPath, first.resourceUrl).href);
  await first.close();
  expect(state.stop).toHaveBeenCalledTimes(2);
  expect(state.removed).toEqual(['file://' + firstSource[0]]);
  await second.close();
  expect(state.stop).toHaveBeenCalledTimes(4);
});

it('reports trusted non-repeating mobile interactions to the outer sandbox wrapper', () => {
  const script = MCP_APP_FOCUS_SCRIPT.slice(
    MCP_APP_FOCUS_SCRIPT.indexOf('>') + 1,
    MCP_APP_FOCUS_SCRIPT.lastIndexOf('</script>'),
  );
  const windowListeners = new Map<string, (event: { isTrusted: boolean; repeat?: boolean }) => void>();
  const postMessage = vi.fn();
  new Script(script).runInNewContext({
    document: { addEventListener: vi.fn(), activeElement: null },
    window: { addEventListener: (name: string, fn: (event: { isTrusted: boolean; repeat?: boolean }) => void) => windowListeners.set(name, fn) },
    parent: { postMessage },
    requestAnimationFrame: vi.fn(),
  });
  windowListeners.get('touchend')!({ isTrusted: false });
  windowListeners.get('keydown')!({ isTrusted: true, repeat: true });
  expect(postMessage).not.toHaveBeenCalled();
  windowListeners.get('touchend')!({ isTrusted: true });
  windowListeners.get('pointerup')!({ isTrusted: true });
  windowListeners.get('keydown')!({ isTrusted: true, repeat: false });
  expect(postMessage.mock.calls).toEqual([
    [{ type: 'cindy:resource-interaction' }, '*'],
    [{ type: 'cindy:resource-interaction' }, '*'],
    [{ type: 'cindy:resource-interaction' }, '*'],
  ]);
});

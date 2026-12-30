import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const path = relative => fileURLToPath(new URL(relative, import.meta.url));
const ports = {
  '@kit.ScanKit': 'export const scanCore = { ScanType: { QR_CODE: 7 } }, detectBarcode = { decode: (...args) => globalThis.qrPorts.decode(...args) }',
  '@kit.BasicServicesKit': 'export const pasteboard = { MIMETYPE_TEXT_PLAIN: "text/plain", createData: (type, text) => ({ type, text }), getSystemPasteboard: () => globalThis.qrPorts }',
  './attachmentFiles': 'export const originalAsset = (...args) => globalThis.qrPorts.originalAsset(...args)',
  './homeManagement': 'export const managementText = (locale, key, values) => [locale, key, values?.site].filter(Boolean).join(" ")',
};
const bundle = await build({
  entryPoints: [path('../entry/src/main/ets/services/imageQrMenu.ets')],
  platform: 'node', format: 'esm', write: false, bundle: true, loader: { '.ets': 'ts' },
  banner: { js: 'const $r = name => name;' },
  plugins: [{ name: 'image-qr-ports', setup(builder) {
    builder.onResolve({ filter: /^\.\/protocol\.generated$/ }, () => ({ path: path('../../../packages/maker-shared/src/imageQrCode.ts') }));
    builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(ports, args.path) ? { path: args.path, namespace: 'port' } : undefined);
    builder.onLoad({ filter: /.*/, namespace: 'port' }, args => ({ contents: ports[args.path] }));
  } }],
});
const { ImageQrMenu } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'));

function fixture(t, source, values, index = 0) {
  const requests = [], menus = [], wants = [], copies = [], messages = [], released = [];
  const ports = globalThis.qrPorts = {
    originalAsset: async () => ({ url: 'file://staged', dispose: async () => released.push(source) }),
    decode: async (...args) => { requests.push(args); return values.map(originalValue => ({ originalValue })); },
    startAbility: async want => { wants.push(want); },
    setData: async data => { copies.push(data); },
    showActionMenu: async ({ buttons }) => { menus.push(buttons.map(button => button.text)); return { index }; },
    showToast: ({ message }) => messages.push(message),
  };
  t.after(() => { delete globalThis.qrPorts; });
  const ui = { getHostContext: () => ports, getPromptAction: () => ports };
  const owner = { value: 'first' };
  const menu = new ImageQrMenu(() => owner.value);
  const show = () => menu.show(ui, { name: 'picture.png' }, source, 'en', () => true);
  return { ports, show, menu, owner, ui, requests, menus, wants, copies, messages, released };
}

test('QR scan stages the image once and opens the first valid web URL only by selection', async t => {
  const url = 'https://example.test/picture';
  const f = fixture(t, 'https://example.test/web.png', [undefined, '', url]);
  await f.show();
  await f.show();
  assert.deepEqual(f.requests, [[{ uri: 'file://staged' }, { scanTypes: [7], enableMultiMode: false, enableAlbum: true }]]);
  assert.equal(f.released.length, 1);
  assert.deepEqual(f.menus[0], ['en qr.open example.test', 'en qr.copyLink']);
  assert.deepEqual(f.wants[0], { action: 'ohos.want.action.viewData', entities: ['entity.system.browsable'], uri: url });
  assert.deepEqual(f.copies, []);
});

test('app links retry without the browsable entity and report a missing handler', async t => {
  const uri = 'weixin://example';
  const f = fixture(t, 'file://app.png', [uri]);
  f.ports.originalAsset = async () => ({ url: 'file://app.png' });
  f.ports.startAbility = async want => { f.wants.push(want); throw new Error('NO_HANDLER'); };
  await f.show();
  assert.deepEqual(f.menus, [['en qr.openApp weixin', 'en qr.copyLink']]);
  assert.deepEqual(f.wants[0].entities, ['entity.system.browsable']);
  assert.deepEqual(f.wants[1], { action: 'ohos.want.action.viewData', uri });
  assert.deepEqual(f.messages, ['en qr.openFailed']);
});

test('blocked schemes stay copy-only and failed clipboard writes report failure', async t => {
  const text = 'javascript:alert(1)';
  const f = fixture(t, 'file://text.png', [text]);
  await f.show();
  assert.deepEqual(f.copies, [{ type: 'text/plain', text }]);
  assert.deepEqual(f.menus, [['en qr.copyText']]);
  assert.deepEqual(f.wants, []);
  f.ports.setData = async () => { throw new Error('DENIED'); };
  await f.show();
  assert.deepEqual(f.messages, ['en qr.copied', 'en qr.copyFailed']);
});

test('an empty scan stays silent and a transient error releases the asset without caching failure', async t => {
  const f = fixture(t, 'file://blank.png', []);
  const decode = f.ports.decode;
  f.ports.decode = async () => { throw new Error('FAILED'); };
  await f.show();
  f.ports.decode = decode;
  await f.show();
  await f.show();
  assert.equal(f.released.length, 2);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.menus, []);
  assert.deepEqual(f.messages, []);
});

test('changing the image suppresses a late scan and still disposes staged bytes', async t => {
  const f = fixture(t, 'file://old.png', []);
  const ready = Promise.withResolvers();
  const scan = Promise.withResolvers();
  f.ports.decode = () => { ready.resolve(); return scan.promise; };
  const showing = f.show();
  await ready.promise;
  f.menu.cancel();
  scan.resolve([{ originalValue: 'https://example.test' }]);
  await showing;
  assert.equal(f.released.length, 1);
  assert.deepEqual(f.menus, []);
  assert.deepEqual(f.wants, []);
});

test('copying a web address from the second row never opens it', async t => {
  const url = 'https://example.test/copied';
  const f = fixture(t, 'file://web-link.png', [url], 1);
  await f.show();
  assert.deepEqual(f.wants, []);
  assert.deepEqual(f.copies, [{ type: 'text/plain', text: url }]);
  assert.deepEqual(f.messages, ['en qr.copied']);
});

test('cancelling a download stops it and removes the temporary file on late completion', async t => {
  const f = fixture(t, 'https://example.test/cancelled.png', ['ignored']);
  const download = Promise.withResolvers();
  let stopped = false;
  f.ports.originalAsset = async (context, file, source, cancel) => {
    cancel(() => { stopped = true; });
    return download.promise;
  };
  const showing = f.show();
  f.menu.cancel();
  assert.equal(stopped, true);
  download.resolve({ url: 'file://late.png', dispose: async () => f.released.push('late') });
  await showing;
  assert.deepEqual(f.released, ['late']);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.menus, []);
});

test('inspecting the preview menu silently fills its QR actions and shares the result with long press', async t => {
  const f = fixture(t, 'file://preview.png', ['https://example.test/page']);
  const results = [];
  assert.equal(f.requests.length, 0);
  await f.menu.inspect(f.ui, { name: 'preview.png' }, 'file://preview.png', () => true, qr => results.push(qr));
  assert.equal(results[0].openLink.site, 'example.test');
  assert.deepEqual(f.menus, []);
  assert.deepEqual(f.wants, []);
  await f.show();
  assert.equal(f.requests.length, 1);
  assert.equal(f.menus.length, 1);
});

for (const outcome of ['miss', 'error', 'hit']) {
  test('thumbnail scan omits full size and resolves original on demand: ' + outcome, async t => {
    const f = fixture(t, 'https://example.test/thumb-' + outcome, []);
    const inputs = [];
    f.ports.originalAsset = async (context, file, source) => {
      inputs.push([source, file.size]);
      return { url: source, dispose: async () => f.released.push(source) };
    };
    f.ports.decode = async ({ uri }) => {
      if (uri.includes('thumb') && outcome === 'error') throw new Error('THUMBNAIL_FAILED');
      if (uri.includes('thumb') && outcome === 'miss') return [];
      return [{ originalValue: 'https://example.test/qr' }];
    };
    const source = 'https://example.test/thumb-' + outcome;
    const original = 'https://example.test/original-' + outcome;
    let loads = 0;
    await f.menu.show(f.ui, { name: 'file.png', size: 2000 }, source, 'en', () => true, undefined,
      async file => { loads++; return { ...file, url: original }; });
    assert.equal(loads, outcome === 'hit' ? 0 : 1);
    assert.deepEqual(inputs, outcome === 'hit' ? [[source, undefined]] : [[source, undefined], [original, 2000]]);
    assert.deepEqual(f.released, inputs.map(([url]) => url));
    assert.equal(f.wants.length, 1);
  });
}

test('cache, late decode and delayed menu selections are isolated by account and host generation', async t => {
  const values = ['https://example.test/first'];
  const f = fixture(t, 'file://shared.png', values);
  await f.show();
  f.owner.value = 'second';
  values[0] = 'https://example.test/second';
  await f.show();
  assert.deepEqual(f.wants.map(w => w.uri), ['https://example.test/first', 'https://example.test/second']);
  f.ports.showActionMenu = async () => { f.owner.value = 'third'; return { index: 0 }; };
  await f.show();
  assert.equal(f.wants.length, 2);
  f.ports.decode = async () => { f.owner.value = 'fourth'; return [{ originalValue: 'late' }]; };
  const results = [];
  await f.menu.inspect(f.ui, { name: 'shared.png' }, 'file://shared.png', () => true, qr => results.push(qr));
  assert.deepEqual(results, []);
  assert.equal(f.released.length, 3);
});

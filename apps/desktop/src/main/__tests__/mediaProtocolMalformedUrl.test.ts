import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { buildRangedMediaResponse } from '../cindy-media/rangeResponse';

type ProtocolHandler = (request: Request) => Promise<Response>;

const handle = vi.fn<(scheme: string, handler: ProtocolHandler) => void>();
vi.mock('electron', () => ({
  app: { getPath: vi.fn(() => '/tmp/cindy-media-protocol-test') },
  protocol: { handle },
}));
vi.mock('../logger', () => ({ createLogger: () => ({ error: vi.fn() }) }));

const { registerImageProtocolHandler } = await import('../imageProtocol');
const { registerVideoProtocolHandler } = await import('../videoProtocol');
const { registerModelProtocolHandler } = await import('../modelProtocol');

describe('media protocol responses', () => {
  beforeEach(() => vi.clearAllMocks());

  function captureResponseBody() {
    const inputs: unknown[] = [];
    vi.stubGlobal('Response', new Proxy(Response, {
      construct(target, args) {
        inputs.push(args[0]);
        return Reflect.construct(target, args);
      },
    }));
    onTestFinished(() => { vi.unstubAllGlobals(); });
    return (expected: Buffer) => {
      expect(inputs).toHaveLength(1);
      const view = inputs[0] as Uint8Array;
      expect(view).toBeInstanceOf(Uint8Array);
      expect(view.buffer).toBe(expected.buffer);
      expect(view.byteOffset).toBe(expected.byteOffset);
      expect(view.byteLength).toBe(expected.byteLength);
    };
  }

  it.each([
    [null, 0, 10],
    ['bytes=2-4', 2, 5],
  ] as const)('passes the selected bytes directly to Response for %s', async (rangeHeader, start, end) => {
    const backing = Buffer.alloc(64, 35);
    const buffer = backing.subarray(7, 17);
    buffer.write('0123456789');
    const checkBody = captureResponseBody();
    const response = buildRangedMediaResponse({ buffer, mimeType: 'image/png', rangeHeader, cacheControl: 'no-cache' });
    checkBody(buffer.subarray(start, end));
    backing.fill(0);
    expect(await response.text()).toBe('0123456789'.slice(start, end));
  });

  it.each(['xdt-image', 'xdt-model'])('serves the exact %s buffer window without pre-copying it', async scheme => {
    const store = scheme === 'xdt-image' ? await import('../imageCacheStore.desktop') : await import('../modelCacheStore');
    const mimeType = scheme === 'xdt-image' ? 'image/png' : 'model/gltf-binary';
    const backing = Buffer.alloc(64, 35);
    const buffer = backing.subarray(5, 9);
    buffer.write('body');
    const read = vi.spyOn(store, 'readFile').mockResolvedValue({ buffer, mimeType });
    const checkBody = captureResponseBody();
    try {
      if (scheme === 'xdt-image') registerImageProtocolHandler();
      else registerModelProtocolHandler();
      const handler = new Map(handle.mock.calls).get(scheme)!;
      const response = await handler(new Request(scheme + '://fixture/item'));
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe(mimeType);
      expect(response.headers.get('Cache-Control')).toBe('no-cache');
      if (scheme === 'xdt-model') expect(response.headers.get('Content-Length')).toBe('4');
      checkBody(buffer);
      backing.fill(0);
      expect(await response.text()).toBe('body');
    } finally {
      read.mockRestore();
    }
  });

  it('returns 403 instead of 500 for malformed percent encoding', async () => {
    registerImageProtocolHandler();
    registerVideoProtocolHandler();
    registerModelProtocolHandler();
    const handlers = new Map<string, ProtocolHandler>(handle.mock.calls);
    for (const scheme of ['xdt-image', 'xdt-video', 'xdt-model']) {
      const handler = handlers.get(scheme);
      expect(handler).toBeTypeOf('function');
      if (!handler) throw new Error(`missing protocol handler for ${scheme}`);
      await expect(handler(new Request(`${scheme}://session/%E0%A4%A`))).resolves.toMatchObject({ status: 403 });
    }
  });
});

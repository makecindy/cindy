// @vitest-environment jsdom
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';

let server: Server;
let url = '';
let received = 0;

beforeAll(async () => {
  server = createServer(() => {
    received += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function expectFetchAbortsInFlight(
  controller: AbortController,
  reason: unknown,
): Promise<void> {
  const before = received;
  const outcome = fetch(url, { signal: controller.signal }).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(received).toBe(before + 1));
  } finally {
    controller.abort(reason);
  }
  expect(await outcome).toBe(reason);
}

describe('jsdom abort signals passed to Request and fetch', () => {
  it('applies a signal that is already aborted and keeps its reason', async () => {
    const reason = new Error('stopped before the request');
    const signal = AbortSignal.abort(reason);
    const before = received;

    const request = new Request(url, { signal });
    expect(request.signal.aborted).toBe(true);
    expect(request.signal.reason).toBe(reason);
    await expect(fetch(url, { signal })).rejects.toBe(reason);
    expect(received).toBe(before);
  });

  it('forwards a later abort with its reason to a request and a fetch sharing one listener', async () => {
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const reason = { code: 'USER_STOPPED' };
    const request = new Request(url, { signal: controller.signal });
    const onAbort = vi.fn();
    request.signal.addEventListener('abort', onAbort);
    expect(request.signal.aborted).toBe(false);

    await expectFetchAbortsInFlight(controller, reason);

    expect(onAbort).toHaveBeenCalledOnce();
    expect(request.signal.reason).toBe(reason);
    expect(added).toHaveBeenCalledOnce();
  });

  it('keeps the other request options and the Request identity', async () => {
    const { signal } = new AbortController();
    const inherited = { method: 'POST', headers: { 'x-probe': 'kept' } };
    const init = Object.freeze(
      Object.create(inherited, {
        body: { value: 'payload', enumerable: false },
        signal: { value: signal, enumerable: true },
      }),
    ) as RequestInit;
    const request = new Request(url, init);

    expect(request).toBeInstanceOf(Request);
    expect(request.clone()).toBeInstanceOf(Request);
    expect(request.method).toBe('POST');
    expect(request.headers.get('x-probe')).toBe('kept');
    await expect(request.text()).resolves.toBe('payload');
    expect(new Request(url, { signal: null }).signal.aborted).toBe(false);
    expect(() => new Request(url, { signal: {} as AbortSignal })).toThrow(TypeError);
    expect(new Request(url, Object.assign(() => {}, { method: 'POST', signal })).method).toBe('POST');
    expect(new Request(url, new Request(url, { method: 'PUT' })).method).toBe('PUT');
  });

  it('reads the signal once and reports a failing read the way fetch does', async () => {
    const { signal } = new AbortController();
    const readSignal = vi.fn(() => signal);
    new Request(url, {
      get signal() {
        return readSignal();
      },
    });
    expect(readSignal).toHaveBeenCalledOnce();

    const failure = new Error('signal unavailable');
    const pending = fetch(url, {
      get signal(): AbortSignal {
        throw failure;
      },
    });
    await expect(pending).rejects.toBe(failure);
  });

  it('leaves a fetch replaced by a test untouched and bridges again once it is restored', async () => {
    const replacement = vi.fn(async (..._args: Parameters<typeof fetch>) => new Response('stubbed'));
    const init = { signal: new AbortController().signal };
    vi.stubGlobal('fetch', replacement);
    try {
      await expect((await fetch(url, init)).text()).resolves.toBe('stubbed');
      expect(globalThis.fetch).toBe(replacement);
      expect(replacement).toHaveBeenCalledOnce();
      expect(replacement.mock.calls[0][1]).toBe(init);
    } finally {
      vi.unstubAllGlobals();
    }
    await expectFetchAbortsInFlight(new AbortController(), new Error('after restore'));
  });
});

describe('signals shared between a whole file and one test', () => {
  const controller = new AbortController();
  const added = vi.spyOn(controller.signal, 'addEventListener');
  const removed = vi.spyOn(controller.signal, 'removeEventListener');
  const fromTest: Request[] = [];
  const createRequest = () => new Request(url, { signal: controller.signal });
  let fromFile: Request;

  beforeAll(() => {
    fromFile = createRequest();
  });

  beforeEach(() => () => {
    fromTest.push(createRequest());
  });

  afterAll(() => {
    expect(fromTest).toHaveLength(3);
    expect(added).toHaveBeenCalledTimes(2);
    expect(removed).toHaveBeenCalledExactlyOnceWith('abort', added.mock.calls[1][1]);

    controller.abort();

    expect(fromFile.signal.aborted).toBe(true);
    expect(fromTest.map((request) => request.signal.aborted)).toEqual([false, false, false]);
  });

  it('releases what the test and its cleanup created and keeps what the file created', () => {
    onTestFinished(() => {
      fromTest.push(createRequest());
    });
    fromTest.push(createRequest());
    expect(removed).not.toHaveBeenCalled();
  });
});

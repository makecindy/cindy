import { request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  shell: { openExternal: vi.fn() },
  app: {
    getPath: vi.fn(() => '/tmp/xdt-maker-test'),
    getAppPath: vi.fn(() => '/tmp/xdt-maker-test/app'),
    isPackaged: false,
  },
  safeStorage: { isEncryptionAvailable: vi.fn(() => false) },
}));

import {
  CallbackListener,
  XAI_CALLBACK_PORT_OCCUPIED_MESSAGE,
  xaiCallbackCorsHeaders,
} from '../grok-oauth-login.desktop.js';

const PORT = 56121;
const XAI_ORIGIN = 'https://accounts.x.ai';
let callbackPort = PORT;

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function send(
  method: string,
  path: string,
  headers: Record<string, string> = {},
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port: callbackPort, method, path, headers, agent: false },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString('utf-8')));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}

function nextCallbackRequest(listener: CallbackListener): Promise<{
  request: IncomingMessage;
  response: ServerResponse;
}> {
  const { server } = listener as unknown as { server: Server };
  return new Promise((resolve) => {
    server.once('request', (request, response) => resolve({ request, response }));
  });
}

async function expectStillPending(p: Promise<unknown>, wait = 50): Promise<void> {
  const outcome = await Promise.race([
    p.then(
      () => 'settled',
      () => 'settled',
    ),
    new Promise<string>((r) => setTimeout(() => r('pending'), wait)),
  ]);
  expect(outcome).toBe('pending');
}

describe('xaiCallbackCorsHeaders', () => {
  it('白名单 origin(accounts.x.ai / auth.x.ai)返回完整 CORS + PNA 头', () => {
    for (const origin of ['https://accounts.x.ai', 'https://auth.x.ai']) {
      const h = xaiCallbackCorsHeaders(origin);
      expect(h['Access-Control-Allow-Origin']).toBe(origin);
      expect(h['Access-Control-Allow-Methods']).toBe('GET, OPTIONS');
      expect(h['Access-Control-Allow-Private-Network']).toBe('true');
      expect(h.Vary).toBe('Origin');
    }
  });

  it('非白名单 / 缺失 origin 不放行', () => {
    expect(xaiCallbackCorsHeaders('https://evil.example')).toEqual({});
    expect(xaiCallbackCorsHeaders('http://accounts.x.ai')).toEqual({});
    expect(xaiCallbackCorsHeaders(undefined)).toEqual({});
  });
});

async function startFreshListener(): Promise<CallbackListener> {
  const candidate = new CallbackListener(0);
  try {
    callbackPort = await candidate.start();
    return candidate;
  } catch (err) {
    candidate.close();
    throw err;
  }
}

describe('CallbackListener(xAI loopback 回调)', () => {
  let listener: CallbackListener;

  beforeEach(async () => {
    listener = await startFreshListener();
  });

  afterEach(() => {
    listener?.close();
  });

  it('OPTIONS preflight 回 204 + CORS/PNA 头,且不终止登录流', async () => {
    const codePromise = listener.waitForCode('state-1');
    codePromise.catch(() => undefined);

    const res = await send('OPTIONS', '/callback', {
      origin: XAI_ORIGIN,
      'access-control-request-method': 'GET',
      'access-control-request-private-network': 'true',
    });
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-origin']).toBe(XAI_ORIGIN);
    expect(res.headers['access-control-allow-private-network']).toBe('true');

    await expectStillPending(codePromise);

    const getPromise = send('GET', '/callback?code=abc123&state=state-1', {
      origin: XAI_ORIGIN,
    });
    await expect(codePromise).resolves.toBe('abc123');
    listener.succeed();
    const getRes = await getPromise;
    expect(getRes.status).toBe(200);
    expect(getRes.headers['access-control-allow-origin']).toBe(XAI_ORIGIN);
  });

  it('无 code 无 error 的杂请求回 400 但登录继续等待', async () => {
    const codePromise = listener.waitForCode('state-2');
    codePromise.catch(() => undefined);

    const res = await send('GET', '/callback');
    expect(res.status).toBe(400);
    const matchedNoCode = await send('GET', '/callback?state=state-2');
    expect(matchedNoCode.status).toBe(400);
    await expectStillPending(codePromise);

    const getPromise = send('GET', '/callback?code=xyz&state=state-2');
    await expect(codePromise).resolves.toBe('xyz');
    listener.succeed();
    await getPromise;
  });

  it('state 匹配的 error 回调终止登录并透出 error_description', async () => {
    const codePromise = listener.waitForCode('state-3');
    codePromise.catch(() => undefined);
    const res = await send(
      'GET',
      '/callback?error=access_denied&error_description=user%20denied&state=state-3',
      { origin: XAI_ORIGIN },
    );
    expect(res.status).toBe(400);
    expect(res.headers['access-control-allow-origin']).toBe(XAI_ORIGIN);
    await expect(codePromise).rejects.toThrow('No authorization code received');
  });

  it('state 不匹配的回调(旧登录 tab 滞留重试)回 400 但不终止当前登录', async () => {
    const codePromise = listener.waitForCode('expected-state');

    const staleCode = await send('GET', '/callback?code=abc&state=wrong-state', {
      origin: XAI_ORIGIN,
    });
    expect(staleCode.status).toBe(400);
    const staleError = await send(
      'GET',
      '/callback?error=access_denied&state=wrong-state',
      { origin: XAI_ORIGIN },
    );
    expect(staleError.status).toBe(400);
    await expectStillPending(codePromise);

    const getPromise = send('GET', '/callback?code=real&state=expected-state', {
      origin: XAI_ORIGIN,
    });
    await expect(codePromise).resolves.toBe('real');
    listener.succeed();
    await getPromise;
  });

  it('exchange 进行中的重试回调挂起同候,succeed() 后与首个一起收到 200', async () => {
    const codePromise = listener.waitForCode('state-5');

    const firstGet = send('GET', '/callback?code=first&state=state-5', {
      origin: XAI_ORIGIN,
    });
    await expect(codePromise).resolves.toBe('first');

    const retryReceived = nextCallbackRequest(listener);
    const retry = send('GET', '/callback?code=first&state=state-5', {
      origin: XAI_ORIGIN,
    });
    const { request, response } = await retryReceived;
    expect(request.method).toBe('GET');
    expect(request.url).toBe('/callback?code=first&state=state-5');
    expect(response.writableEnded).toBe(false);

    const staleDuringExchange = await send('GET', '/callback?code=x&state=wrong', {
      origin: XAI_ORIGIN,
    });
    expect(staleDuringExchange.status).toBe(400);

    listener.succeed();
    const [first, second] = await Promise.all([firstGet, retry]);
    for (const r of [first, second]) {
      expect(r.status).toBe(200);
      expect(r.headers['access-control-allow-origin']).toBe(XAI_ORIGIN);
      expect(r.body).toContain('html');
    }

    const late = await send('GET', '/callback?code=first&state=state-5', {
      origin: XAI_ORIGIN,
    });
    expect(late.status).toBe(200);
    const staleAfterSuccess = await send('GET', '/callback?code=x&state=wrong', {
      origin: XAI_ORIGIN,
    });
    expect(staleAfterSuccess.status).toBe(400);
  });

  it('exchange 失败后挂起的重试与首个一起收到 500,迟到回调重放 400', async () => {
    const codePromise = listener.waitForCode('state-5b');
    const firstGet = send('GET', '/callback?code=bad&state=state-5b', {
      origin: XAI_ORIGIN,
    });
    await expect(codePromise).resolves.toBe('bad');
    const retryReceived = nextCallbackRequest(listener);
    const retry = send('GET', '/callback?code=bad&state=state-5b', {
      origin: XAI_ORIGIN,
    });
    const { request, response } = await retryReceived;
    expect(request.method).toBe('GET');
    expect(request.url).toBe('/callback?code=bad&state=state-5b');
    expect(response.writableEnded).toBe(false);

    listener.fail('exchange exploded');
    const [first, second] = await Promise.all([firstGet, retry]);
    expect(first.status).toBe(500);
    expect(second.status).toBe(500);

    const late = await send('GET', '/callback?code=bad&state=state-5b', {
      origin: XAI_ORIGIN,
    });
    expect(late.status).toBe(400);
  });

  it('error 终态后的重试回调重放 4xx,不得误报成功', async () => {
    const codePromise = listener.waitForCode('state-5c');
    codePromise.catch(() => undefined);
    const first = await send('GET', '/callback?error=access_denied&state=state-5c', {
      origin: XAI_ORIGIN,
    });
    expect(first.status).toBe(400);
    await expect(codePromise).rejects.toThrow('No authorization code received');

    const retry = await send('GET', '/callback?error=access_denied&state=state-5c', {
      origin: XAI_ORIGIN,
    });
    expect(retry.status).toBe(400);
    expect(retry.headers['access-control-allow-origin']).toBe(XAI_ORIGIN);
  });

  it('非白名单 origin 的响应不带 CORS 放行头', async () => {
    const codePromise = listener.waitForCode('state-6');
    const getPromise = send('GET', '/callback?code=ok&state=state-6', {
      origin: 'https://evil.example',
    });
    await expect(codePromise).resolves.toBe('ok');
    listener.succeed();
    const res = await getPromise;
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('挂起连接被客户端中止后 succeed() 不抛错,状态机不受影响', async () => {
    const codePromise = listener.waitForCode('state-7');

    const aborted = await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: callbackPort,
          method: 'GET',
          path: '/callback?code=abort-me&state=state-7',
          headers: { origin: XAI_ORIGIN },
          agent: false,
        },
        () => resolve(),
      );
      req.on('error', reject);
      req.end();
      void codePromise.then(() => {
        setTimeout(() => {
          req.destroy();
          resolve();
        }, 30);
      });
    }).then(
      () => true,
      () => true,
    );
    expect(aborted).toBe(true);
    await expect(codePromise).resolves.toBe('abort-me');

    expect(() => listener.succeed()).not.toThrow();

    const late = await send('GET', '/callback?code=abort-me&state=state-7', {
      origin: XAI_ORIGIN,
    });
    expect(late.status).toBe(200);
  });

  it('回调端口被占用时 start() 报可读错误', async () => {
    const blocker = new CallbackListener(callbackPort);
    await expect(blocker.start()).rejects.toThrow(XAI_CALLBACK_PORT_OCCUPIED_MESSAGE);
    blocker.close();
    expect(XAI_CALLBACK_PORT_OCCUPIED_MESSAGE).toContain(String(PORT));
  });
});

import { expect, it, vi } from 'vitest';
import { AcmeClient, AcmeError, AcmeNetworkError, createAccountKey } from '../acme';

const CA = 'https://ca.invalid';
const directory = { newNonce: `${CA}/nonce`, newAccount: `${CA}/account`, newOrder: `${CA}/order` };

function networkError(code: string): TypeError {
  return Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });
}

function client(fetchImpl: typeof fetch, sleep = vi.fn(async () => {})) {
  return { sleep, acme: new AcmeClient({ directoryUrl: `${CA}/directory`, accountKey: createAccountKey(), fetchImpl, sleep }) };
}

it('retries network blips and surfaces the certificate authority’s own answer', async () => {
  const failOnce = new Set([`GET ${CA}/directory`, `POST ${CA}/account`]);
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${String(url)}`;
    if (failOnce.delete(key)) throw networkError('ECONNRESET');
    const nonce = { 'Replay-Nonce': 'nonce' };
    if (key === `GET ${CA}/directory`) return new Response(JSON.stringify(directory));
    if (key === `HEAD ${CA}/nonce`) return new Response(null, { headers: nonce });
    if (key === `POST ${CA}/account`) return new Response('{}', { status: 201, headers: { ...nonce, Location: `${CA}/acct/1` } });
    return new Response(JSON.stringify({ type: 'urn:ietf:params:acme:error:rejectedIdentifier', detail: 'not allowed' }), {
      status: 400,
      headers: nonce,
    });
  }) as unknown as typeof fetch;
  const { acme, sleep } = client(fetchImpl);
  const error = await acme.obtainCertificate({ type: 'ip', value: '203.0.113.10' }, new Map()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AcmeError);
  expect(error).not.toBeInstanceOf(AcmeNetworkError);
  expect((error as Error).message).toContain('rejectedIdentifier');
  expect(sleep).toHaveBeenCalledTimes(2);
});

it('reports an unreachable certificate authority as a transient error with the network cause', async () => {
  const fetchImpl = vi.fn(async () => {
    throw networkError('ETIMEDOUT');
  }) as unknown as typeof fetch;
  const { acme } = client(fetchImpl);
  const error = await acme.obtainCertificate({ type: 'ip', value: '203.0.113.10' }, new Map()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(AcmeNetworkError);
  expect(error).toMatchObject({ transient: true, message: expect.stringContaining('ETIMEDOUT') });
  expect(fetchImpl).toHaveBeenCalledTimes(3);
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GitlabClient,
  GitlabApiError,
  assertSafeBaseUrl,
  fetchWithSafeRedirect,
  isLoopbackHost,
} from '@cindy/gitlab-client';

type RequestFn = (method: string, path: string, body?: unknown) => Promise<unknown>;
function rawRequest(c: GitlabClient): RequestFn {
  return (c as unknown as { request: RequestFn }).request.bind(c);
}

type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('assertSafeBaseUrl (gitlab, allowInsecureHttp)', () => {
  it('accepts https and loopback http', () => {
    expect(() => assertSafeBaseUrl('https://gitlab.example.com')).not.toThrow();
    expect(() => assertSafeBaseUrl('http://localhost:8080', { allowInsecureHttp: true })).not.toThrow();
    expect(() => assertSafeBaseUrl('http://127.0.0.1', { allowInsecureHttp: true })).not.toThrow();
    expect(() => assertSafeBaseUrl('http://localhost')).not.toThrow();
  });

  it('accepts non-loopback http only when allowInsecureHttp', () => {
    expect(() => assertSafeBaseUrl('http://git.internal.example', { allowInsecureHttp: true })).not.toThrow();
    expect(() => assertSafeBaseUrl('http://git.internal.example')).toThrow(/https/);
  });

  it('rejects userinfo (phishing host rewrite)', () => {
    expect(() => assertSafeBaseUrl('https://gitlab.example.com@evil.example')).toThrow(/userinfo/);
    expect(() => assertSafeBaseUrl('https://user:pw@gitlab.example.com')).toThrow(/userinfo/);
  });

  it('rejects non-http(s) protocols and unparseable input', () => {
    expect(() => assertSafeBaseUrl('ftp://gitlab.example.com')).toThrow(/http/);
    expect(() => assertSafeBaseUrl('file:///etc/passwd')).toThrow(/http/);
    expect(() => assertSafeBaseUrl('not a url')).toThrow(/invalid baseUrl/);
    expect(() => assertSafeBaseUrl('')).toThrow(/invalid baseUrl/);
  });

  it('GitlabClient constructor rejects an unsafe baseUrl', () => {
    expect(() => new GitlabClient({ baseUrl: 'https://a@evil.example', token: 't' })).toThrow(/userinfo/);
    expect(() => new GitlabClient({ baseUrl: 'http://git.internal.example', token: 't' })).not.toThrow();
  });
});

describe('isLoopbackHost', () => {
  it('recognizes loopback hosts incl. bracketed ipv6', () => {
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('[::1]')).toBe(true);
    expect(isLoopbackHost('foo.localhost')).toBe(true);
    expect(isLoopbackHost('gitlab.example.com')).toBe(false);
  });
});

describe('fetchWithSafeRedirect', () => {
  it('returns non-3xx responses unchanged', async () => {
    const spy = vi.fn<FetchImpl>(async () => new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const res = await fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', {
      headers: { 'PRIVATE-TOKEN': 'SECRET' },
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][1] as RequestInit).redirect).toBe('manual');
  });

  it('follows same-origin redirects and keeps credentials', async () => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://gitlab.example.com/api/v4/moved' },
        }),
      )
      .mockResolvedValueOnce(new Response('final', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const res = await fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', {
      headers: { 'PRIVATE-TOKEN': 'SECRET' },
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    for (const call of spy.mock.calls) {
      const init = call[1] as RequestInit;
      expect((init.headers as Record<string, string>)['PRIVATE-TOKEN']).toBe('SECRET');
    }
    expect(spy.mock.calls[1][0]).toBe('https://gitlab.example.com/api/v4/moved');
  });

  it('refuses cross-host redirects and never replays the token', async () => {
    const spy = vi.fn<FetchImpl>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/steal' },
      }),
    );
    vi.stubGlobal('fetch', spy);
    await expect(
      fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', {
        headers: { 'PRIVATE-TOKEN': 'SECRET' },
      }),
    ).rejects.toThrow(/cross-host/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('https://gitlab.example.com/api/v4/user');
  });

  it('refuses HTTPS→HTTP same-host downgrade redirect', async () => {
    const spy = vi.fn<FetchImpl>(async () =>
      new Response(null, {
        status: 301,
        headers: { location: 'http://gitlab.example.com/api/v4/user' },
      }),
    );
    vi.stubGlobal('fetch', spy);
    await expect(
      fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', {
        headers: { 'PRIVATE-TOKEN': 'SECRET' },
      }),
    ).rejects.toBeInstanceOf(GitlabApiError);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('refuses HTTPS→HTTP same-host downgrade with a downgrade error and no replay', async () => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://gitlab.example.com/api/v4/user' },
        }),
      )
      .mockResolvedValueOnce(new Response('leaked', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const err = await fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', {
      headers: { 'PRIVATE-TOKEN': 'SECRET' },
    }).catch(e => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect(err.message).toMatch(/downgrade/);
    expect(err.message).toMatch(/HTTPS→HTTP/);
    expect(err.message).not.toMatch(/cross-host/);
    expect(err.status).toBe(302);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('https://gitlab.example.com/api/v4/user');
  });

  it('refuses an HTTPS→HTTP downgrade after an HTTP→HTTPS upgrade hop', async () => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://git.internal.example/api/v4/user' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'http://git.internal.example/api/v4/user' },
        }),
      )
      .mockResolvedValueOnce(new Response('leaked', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const err = await fetchWithSafeRedirect('http://git.internal.example/api/v4/user', {
      headers: { 'PRIVATE-TOKEN': 'SECRET' },
    }).catch(e => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect(err.message).toMatch(/downgrade/);
    expect(err.message).not.toMatch(/cross-host/);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0]).toBe('https://git.internal.example/api/v4/user');
  });

  it.each([
    'ftp://gitlab.example.com/api/v4/user',
    'ws://gitlab.example.com/api/v4/user',
  ])('refuses redirect to non-http(s) protocol %s without replaying token', async (location) => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location },
        }),
      )
      .mockResolvedValueOnce(new Response('leaked', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const err = await fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', {
      headers: { 'PRIVATE-TOKEN': 'SECRET' },
    }).catch(e => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect(err.message).toMatch(/unsupported protocol/);
    expect(err.message).not.toMatch(/cross-host/);
    expect(err.status).toBe(302);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('throws on too many redirects with last 3xx status', async () => {
    const spy = vi.fn<FetchImpl>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://gitlab.example.com/loop' },
      }),
    );
    vi.stubGlobal('fetch', spy);
    const err = await fetchWithSafeRedirect(
      'https://gitlab.example.com/api/v4/user', { headers: {} }, 2,
    ).catch(e => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect(err.message).toMatch(/too many redirects/);
    expect(err.status).toBe(302);
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('follows HTTP→HTTPS same-host upgrade redirect (common nginx self-hosted pattern)', async () => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'https://git.internal.example/api/v4/user' },
        }),
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', spy);
    const res = await fetchWithSafeRedirect('http://git.internal.example/api/v4/user', {
      headers: { 'PRIVATE-TOKEN': 'SECRET' },
    });
    expect(res.status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    expect((spy.mock.calls[1][1] as RequestInit & { headers: Record<string, string> }).headers['PRIVATE-TOKEN']).toBe('SECRET');
  });

  it('returns a 3xx without Location unchanged', async () => {
    const spy = vi.fn<FetchImpl>(async () => new Response(null, { status: 302 }));
    vi.stubGlobal('fetch', spy);
    const res = await fetchWithSafeRedirect('https://gitlab.example.com/api/v4/user', { headers: {} });
    expect(res.status).toBe(302);
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('GitlabClient.uploadProjectFile() redirect safety', () => {
  const uploadBody = () =>
    Response.json(
      {
        alt: 'diagram',
        url: '/uploads/abc/diagram.png',
        markdown: '![diagram](/uploads/abc/diagram.png)',
      },
      { status: 201 },
    );

  it('refuses same-host HTTPS→HTTP downgrade and does not replay the token', async () => {
    const spy = vi.fn<FetchImpl>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://gitlab.example.com/api/v4/projects/grp%2Fproj/uploads' },
      }),
    );
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'https://gitlab.example.com',
      projectPath: 'grp/proj',
      fetchImpl: spy as unknown as typeof fetch,
    });
    const err = await client
      .uploadProjectFile(new Uint8Array([1, 2, 3]), { filename: 'diagram.png' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect((err as GitlabApiError).message).toMatch(/downgrade/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(
      'https://gitlab.example.com/api/v4/projects/grp%2Fproj/uploads',
    );
    const init = spy.mock.calls[0][1] as RequestInit & { headers: Record<string, string> };
    expect(init.redirect).toBe('manual');
    expect(init.headers['PRIVATE-TOKEN']).toBe('SECRET-TOKEN');
  });

  it('refuses cross-host redirect and does not replay the token', async () => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/uploads' },
        }),
      )
      .mockResolvedValueOnce(uploadBody());
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'https://gitlab.example.com',
      projectPath: 'grp/proj',
      fetchImpl: spy as unknown as typeof fetch,
    });
    const err = await client
      .uploadProjectFile(new Uint8Array([1, 2, 3]), { filename: 'diagram.png' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect((err as GitlabApiError).message).toMatch(/cross-host/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe(
      'https://gitlab.example.com/api/v4/projects/grp%2Fproj/uploads',
    );
    expect((spy.mock.calls[0][1] as RequestInit).redirect).toBe('manual');
  });

  it.each([301, 302, 303])('follows an upload %i with a bodyless GET', async (status) => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(new Response(null, { status, headers: { location: '/result' } }))
      .mockResolvedValueOnce(uploadBody());
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'https://gitlab.example.com',
      projectPath: 'grp/proj',
      fetchImpl: spy as unknown as typeof fetch,
    });
    await client.uploadProjectFile(new Uint8Array([1]), { filename: 'diagram.png' });
    const [url, init] = spy.mock.calls[1];
    expect(url).toBe('https://gitlab.example.com/result');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
    expect(new Headers(init?.headers).get('PRIVATE-TOKEN')).toBe('SECRET-TOKEN');
  });

  it.each([307, 308])('follows same-host HTTPS %i and uploads to the target URL', async (status) => {
    const target = 'https://gitlab.example.com/api/v4/projects/grp%2Fproj/uploads?moved=1';
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status,
          headers: { location: target },
        }),
      )
      .mockResolvedValueOnce(uploadBody());
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'https://gitlab.example.com',
      projectPath: 'grp/proj',
      fetchImpl: spy as unknown as typeof fetch,
    });
    const result = await client.uploadProjectFile(new Uint8Array([1, 2, 3]), {
      filename: 'diagram.png',
      contentType: 'image/png',
    });
    expect(result.url).toBe('/uploads/abc/diagram.png');
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy.mock.calls[1][0]).toBe(target);
    const init = spy.mock.calls[1][1] as RequestInit & { headers: Record<string, string> };
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('manual');
    expect(init.body).toBeInstanceOf(FormData);
    expect(init.headers['PRIVATE-TOKEN']).toBe('SECRET-TOKEN');
  });
});

describe('GitlabClient.request() end-to-end redirect safety', () => {
  it.each([301, 302, 303])('preserves the createIssue POST on a same-host %i upgrade', async (status) => {
    const location = 'https://gitlab.example.com/api/v4/projects/grp%2Fproj/issues';
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(new Response(null, { status, headers: { location } }))
      .mockImplementationOnce(async (_, init) =>
        Response.json(init?.method === 'POST' ? { iid: 7 } : [{ iid: 1 }]),
      );
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'http://gitlab.example.com',
      projectPath: 'grp/proj',
      fetchImpl: spy as unknown as typeof fetch,
    });
    await expect(client.createIssue({ title: 'example' })).resolves.toEqual({ iid: 7 });
    const [url, init] = spy.mock.calls[1];
    expect(url).toBe(location);
    expect(init?.method).toBe('POST');
    expect(init?.body).toBe(JSON.stringify({ title: 'example' }));
    expect(new Headers(init?.headers).get('Content-Type')).toBe('application/json');
  });

  it('throws GitlabApiError on cross-host redirect, token not sent to evil host', async () => {
    const spy = vi.fn<FetchImpl>(async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example.com/steal' },
      }),
    );
    vi.stubGlobal('fetch', spy);
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'https://gitlab.example.com',
      projectPath: 'grp/proj',
    });
    await expect(rawRequest(client)('GET', '/user')).rejects.toBeInstanceOf(GitlabApiError);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('https://gitlab.example.com/api/v4/user');
  });

  it('throws GitlabApiError on same-host HTTPS→HTTP downgrade, token not replayed over http', async () => {
    const spy = vi
      .fn<FetchImpl>()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 301,
          headers: { location: 'http://gitlab.example.com/api/v4/user' },
        }),
      )
      .mockResolvedValueOnce(Response.json({ ok: true }));
    vi.stubGlobal('fetch', spy);
    const client = new GitlabClient({
      token: 'SECRET-TOKEN',
      baseUrl: 'https://gitlab.example.com',
      projectPath: 'grp/proj',
    });
    const err = await rawRequest(client)('GET', '/user').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitlabApiError);
    expect((err as GitlabApiError).message).toMatch(/downgrade/);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0][0]).toBe('https://gitlab.example.com/api/v4/user');
  });
});

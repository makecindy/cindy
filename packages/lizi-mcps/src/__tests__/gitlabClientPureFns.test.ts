import { afterEach, describe, expect, it, vi } from 'vitest';
import { GitlabClient } from '@cindy/gitlab-client';

type RequestFn = (method: string, path: string, body?: unknown) => Promise<unknown>;
function rawRequest(c: GitlabClient): RequestFn {
  return (c as unknown as { request: RequestFn }).request.bind(c);
}

function client() {
  return new GitlabClient({ token: 'SECRET-TOKEN', baseUrl: 'https://gitlab.example.com', projectPath: 'grp/proj' });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('request() empty-body short-circuit', () => {
  const emptyCases: Array<{ name: string; res: () => Response }> = [
    { name: '304 Not Modified', res: () => new Response(null, { status: 304 }) },
    { name: '204 No Content', res: () => new Response(null, { status: 204 }) },
    {
      name: 'Content-Length: 0',
      res: () => new Response('', { status: 200, headers: { 'content-length': '0' } }),
    },
    { name: 'empty text body', res: () => new Response('', { status: 200 }) },
  ];

  for (const { name, res } of emptyCases) {
    it(`returns undefined for ${name} (never JSON.parses an empty body)`, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => res()));
      await expect(rawRequest(client())('GET', '/x')).resolves.toBeUndefined();
    });
  }

  it('parses a non-empty JSON body', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ id: 7 }), { status: 200 })),
    );
    await expect(rawRequest(client())('GET', '/x')).resolves.toEqual({ id: 7 });
  });
});

describe('getRepositoryArchiveUrl', () => {
  it('builds a URL that never embeds the token, and masks the header', () => {
    const desc = client().getRepositoryArchiveUrl({ sha: 'abc123', format: 'tar.gz' });
    expect(desc.url).toContain('/api/v4/projects/grp%2Fproj/repository/archive.tar.gz');
    expect(desc.url).not.toContain('SECRET-TOKEN');
    expect(desc.url.toLowerCase()).not.toContain('private_token');
    expect(desc.url.toLowerCase()).not.toContain('token=');
    expect(desc.header['PRIVATE-TOKEN']).toBe('***');
    expect(desc.header['PRIVATE-TOKEN']).not.toBe('SECRET-TOKEN');
  });
});

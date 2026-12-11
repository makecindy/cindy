import { afterEach, describe, expect, it, vi } from 'vitest';
import { GithubClient, GithubApiError } from '@cindy/github-client';

function graphqlResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function client() {
  return new GithubClient({ token: 't', owner: 'makecindy', repo: 'cindy' });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('listPullRequestReviewThreads', () => {
  it('throws GithubApiError(404) when the PR does not exist (pullRequest: null)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => graphqlResponse({ data: { repository: { pullRequest: null } } })));
    const err = await client()
      .listPullRequestReviewThreads(999999)
      .then(() => null)
      .catch((e) => e);
    expect(err).toBeInstanceOf(GithubApiError);
    expect((err as GithubApiError).status).toBe(404);
  });

  it('passes pageInfo (hasNextPage / endCursor) through verbatim', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        graphqlResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: true, endCursor: 'CURSOR_XYZ' },
                  nodes: [],
                },
              },
            },
          },
        }),
      ),
    );
    const res = await client().listPullRequestReviewThreads(1, { first: 10, after: 'PREV' });
    expect(res.pageInfo).toEqual({ hasNextPage: true, endCursor: 'CURSOR_XYZ' });
    expect(res.threads).toEqual([]);
  });

  it('sets commentsTruncated when totalCount exceeds the returned comment count', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        graphqlResponse({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: 'PRRT_full',
                      isResolved: false,
                      isOutdated: false,
                      path: 'a.ts',
                      line: 1,
                      comments: {
                        totalCount: 1,
                        nodes: [{ databaseId: 111, body: 'x', createdAt: '2026-01-01', author: { login: 'a' } }],
                      },
                    },
                    {
                      id: 'PRRT_truncated',
                      isResolved: false,
                      isOutdated: false,
                      path: 'b.ts',
                      line: 2,
                      comments: {
                        totalCount: 80,
                        nodes: [{ databaseId: null, body: 'y', createdAt: '2026-01-02', author: null }],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
      ),
    );
    const res = await client().listPullRequestReviewThreads(1);
    expect(res.threads[0].commentsTruncated).toBe(false);
    expect(res.threads[1].commentsTruncated).toBe(true);
    expect(res.threads[1].comments[0].id).toBeNull();
    expect(res.threads[1].comments[0].author).toBeNull();
  });

  it('fails fast when owner/repo are not configured (no GraphQL call)', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const bare = new GithubClient({ token: 't' });
    await expect(bare.listPullRequestReviewThreads(1)).rejects.toThrow(/owner and repo are required/);
    expect(spy).not.toHaveBeenCalled();
  });
});

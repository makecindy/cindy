import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { initGithubIssueSubmit, submitGithubIssueForSession } from '../index';
import { IssueConfirmBridge, setIssueConfirmBridge } from '../issueConfirmBridge';

const h = vi.hoisted(() => ({
  owner: 'account-a:1',
  fetch: vi.fn<typeof fetch>(),
  refresh: vi.fn(async () => true),
  login: vi.fn(async () => ({ login: 'tester' })),
  createIssue: vi.fn<() => Promise<unknown>>(),
  record: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.0', getLocale: () => 'zh-CN' },
  net: { fetch: h.fetch },
}));
vi.mock('../../authManager.js', () => ({
  getCurrentMembershipDisplayName: () => 'Tester',
  getAccessToken: () => 'synthetic-auth',
  refresh: h.refresh,
  invalidateSession: vi.fn(),
}));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'zh-CN' }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => h.owner }));
vi.mock('../../appCapabilities.js', () => ({ getAppCapabilities: () => ({ canUseCindyAccountServices: true }) }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../clientEndpointsService', () => ({ getClientEndpoint: () => 'https://api.example.invalid' }));
vi.mock('../../log-upload/collectRuntime', () => ({ collectLogsFromDisk: vi.fn() }));
vi.mock('../submittedIssueLedger.js', () => ({ recordSubmittedIssue: h.record }));
vi.mock('../myIssuesRuntime.js', () => ({ invalidateMyIssuesCache: h.invalidate }));
vi.mock('../cindyGithubGhostDeps.js', () => ({
  buildGithubUserSubmitterDeps: () => ({
    resolveInstanceId: () => 'fixture',
    callGhostTool: async ({ args }: { args: { name: string } }) => {
      if (args.name === 'get_current_user') return { ok: true, result: { data: await h.login() } };
      if (args.name !== 'create_issue') throw new Error('unexpected operation');
      return { ok: true, result: { data: await h.createIssue() } };
    },
  }),
}));

const req = {
  sessionId: 'fixture-session', agentKind: 'codex', workingDir: '/fixture',
  title: 'Original account title', body: 'Test description', type: 'bug',
} as const;
const url = 'https://github.com/makecindy/cindy/issues/123';
const confirmed = { ...req, confirmed: true, publicName: 'Tester' } as const;
const bridge = new IssueConfirmBridge({ broadcast: vi.fn() });

beforeEach(() => {
  h.owner = 'account-a:1';
  initGithubIssueSubmit(bridge, async () => undefined, () => false);
  vi.spyOn(bridge, 'request').mockResolvedValue(confirmed);
});

afterEach(() => {
  setIssueConfirmBridge(null);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  h.fetch.mockReset();
  h.createIssue.mockReset();
});

it('refreshes after a rejected POST and creates exactly one issue', async () => {
  h.fetch.mockResolvedValueOnce(Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 }))
    .mockResolvedValueOnce(Response.json({ githubIssue: { number: 123, url } }, { status: 201 }));
  expect(await submitGithubIssueForSession(req)).toMatchObject({ ok: true, issueNumber: 123, issueUrl: url });
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect(h.fetch.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'POST']);
  expect(h.record).toHaveBeenCalledTimes(1);
  expect(h.record).toHaveBeenCalledWith(expect.objectContaining({ number: 123 }), 'account-a:1');
});

it('does not replay the rejected POST under a different account after refresh', async () => {
  h.fetch.mockResolvedValueOnce(Response.json({ error: { code: 'TOKEN_EXPIRED' } }, { status: 401 }));
  h.refresh.mockImplementationOnce(async () => {
    h.owner = 'account-b:2';
    return true;
  });
  expect(await submitGithubIssueForSession(req)).toMatchObject({ ok: false, errorCode: 'AUTH_NOT_READY' });
  expect(h.refresh).toHaveBeenCalledTimes(1);
  expect(h.fetch).toHaveBeenCalledTimes(1);
  expect(h.record).not.toHaveBeenCalled();
});

it('does not open an old draft when the account changes during the identity probe', async () => {
  h.login.mockImplementationOnce(async () => {
    h.owner = 'account-b:2';
    return { login: 'tester' };
  });
  expect(await submitGithubIssueForSession(req)).toMatchObject({ ok: false, errorCode: 'AUTH_NOT_READY' });
  expect(bridge.request).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
});

it('does not create an issue after the account changes during the final identity check', async () => {
  vi.mocked(bridge.request).mockResolvedValue({
    ...confirmed, submissionIdentity: { kind: 'github-user', login: 'tester' },
  });
  h.login.mockResolvedValueOnce({ login: 'tester' }).mockImplementationOnce(async () => {
    h.owner = 'account-b:2';
    return { login: 'tester' };
  });
  expect(await submitGithubIssueForSession(req)).toMatchObject({ ok: false, errorCode: 'AUTH_NOT_READY' });
  expect(h.login).toHaveBeenCalledTimes(2);
  expect(h.createIssue).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
});

describe.each(['platform', 'github-user'] as const)('%s submission', (channel) => {
  const create = channel === 'platform' ? h.fetch : h.createIssue;
  beforeEach(() => {
    if (channel === 'github-user') {
      vi.mocked(bridge.request).mockResolvedValue({
        ...confirmed, submissionIdentity: { kind: 'github-user', login: 'tester' },
      });
    }
  });

  function respond(number: unknown, address: unknown) {
    if (channel === 'platform') {
      h.fetch.mockResolvedValueOnce(Response.json({ githubIssue: { number, url: address } }, { status: 201 }));
    } else {
      h.createIssue.mockResolvedValueOnce({ number, html_url: address });
    }
  }

  it('does not dispatch after an account change while confirmation is open', async () => {
    vi.mocked(bridge.request).mockImplementation(async () => {
      h.owner = 'account-b:2';
      return { ...confirmed, submissionIdentity: { kind: channel, login: 'tester' } };
    });
    expect(await submitGithubIssueForSession(req)).toMatchObject({ ok: false, errorCode: 'AUTH_NOT_READY' });
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.createIssue).not.toHaveBeenCalled();
  });

  it.each([
    [123, undefined], [123, ''], [123, '   '], [123, 'not a URL'], [123, 'file:///invalid'],
    [123, url.replace('github.com', 'github.com.example.org')], [123, url.replace('https:', 'http:')],
    [123, url.replace('/123', '/999')], [123, url.replace('/makecindy/', '/other/')],
    [undefined, url], [0, url], [-1, url], [1.5, url], ['123', url],
  ])('does not record or retry an incomplete result (%s, %s)', async (number, address) => {
    respond(number, address);
    const result = await submitGithubIssueForSession(req);
    expect(create).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ ok: false, errorCode: 'SERVER_ERROR' });
    if (!result.ok) {
      expect(result.message).toContain('结果不确定');
      expect(result.message).toContain('不要直接重试');
      expect(result.message).not.toContain('未提交');
    }
    expect(h.record).not.toHaveBeenCalled();
    expect(h.invalidate).not.toHaveBeenCalled();
  });

  it.each([url, 'https://github.com/MakeCindy/Cindy/issues/123/?from=test#issue'])('records %s once for the original account', async (address) => {
    respond(123, address);
    expect(await submitGithubIssueForSession(req)).toMatchObject({ ok: true, issueNumber: 123, issueUrl: address });
    expect(create).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledTimes(1);
    expect(h.record).toHaveBeenCalledWith(expect.objectContaining({ number: 123 }), 'account-a:1');
  });

  it.each(['success', 'error'])('hides a late %s after the account changes', async (outcome) => {
    const pending = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const waitForResponse = async () => {
      started.resolve();
      await pending.promise;
      if (outcome === 'error') throw new Error('original account details');
    };
    h.fetch.mockImplementationOnce(async () => {
      await waitForResponse();
      return Response.json({ githubIssue: { number: 123, url } }, { status: 201 });
    });
    h.createIssue.mockImplementationOnce(async () => {
      await waitForResponse();
      return { number: 123, html_url: url };
    });
    const result = submitGithubIssueForSession(req);
    await started.promise;
    h.owner = 'account-b:2';
    pending.resolve();
    const response = await result;
    expect(create).toHaveBeenCalledTimes(1);
    expect(response).toMatchObject({ ok: false, errorCode: 'AUTH_NOT_READY' });
    expect(JSON.stringify(response)).not.toMatch(/Original account title|original account details|issues\/123/);
    expect(h.record).not.toHaveBeenCalled();
    expect(h.invalidate).not.toHaveBeenCalled();
  });
});

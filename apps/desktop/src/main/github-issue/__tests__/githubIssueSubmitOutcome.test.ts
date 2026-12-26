import { describe, expect, it, vi } from 'vitest';

import { createServerApiClient } from '../../serverApiClient.js';
import {
  submitGithubIssueWithConfirm,
  type GithubIssuePostResponse,
  type GithubIssueSubmitServiceDeps,
} from '../githubIssueSubmitService';
import { postGithubIssueAsUser, type GithubUserIssueSubmitterDeps } from '../githubUserIssueSubmitter';

const REQ = {
  sessionId: 'sess-submit-outcome',
  agentKind: 'codex' as const,
  workingDir: '/repo',
  title: '响应中断时误报未提交',
  body: '## 现象\n网络超时或响应中断后不应断言未提交。',
  type: 'bug' as const,
};

function makeDeps(
  postIssue: GithubIssueSubmitServiceDeps['postIssue'],
  uiLanguage = 'zh-CN',
): GithubIssueSubmitServiceDeps {
  return {
    confirm: vi.fn(async () => ({
      confirmed: true as const,
      title: REQ.title,
      body: REQ.body,
      type: REQ.type,
      publicName: 'Tester',
      uiLanguage,
    })),
    resolveSubmissionChoices: async () => ({
      platform: { kind: 'platform', login: 'cindy-issue' },
    }),
    postIssue,
    getAppVersion: () => '0.1.0',
    getOsInfo: () => ({ platform: 'darwin', arch: 'arm64', osVersion: '25.0.0' }),
    getTurnModelId: async () => 'gpt-5',
    getRegion: () => 'cn',
    getFallbackLocale: () => uiLanguage,
    getSubmitterName: () => 'Tester',
  };
}

async function submitFailing(err: unknown, uiLanguage?: string) {
  const postIssue = vi.fn(async () => Promise.reject(err));
  const onSubmitted = vi.fn();
  const result = await submitGithubIssueWithConfirm(
    { ...makeDeps(postIssue, uiLanguage), onSubmitted },
    REQ,
  );
  expect(postIssue).toHaveBeenCalledTimes(1);
  expect(onSubmitted).not.toHaveBeenCalled();
  if (result.ok) throw new Error('expected a failed submission');
  return result;
}

function expectUncertain(message: string) {
  expect(message).toContain('结果不确定');
  expect(message).toContain('可能已经创建');
  expect(message).toContain('不要直接重试');
  expect(message).toContain('到 GitHub 查看');
  expect(message).not.toContain('未提交');
}

function expectNotSubmitted(message: string) {
  expect(message).toContain('issue 未提交');
  expect(message).not.toContain('可能已经创建');
}

function withFields(message: string, fields: Record<string, unknown>) {
  return Object.assign(new Error(message), fields);
}

describe('issue 提交失败后的结果判定', () => {
  it.each([
    ['ENOTFOUND', withFields('getaddrinfo ENOTFOUND api.example.invalid', { code: 'ENOTFOUND' })],
    ['EAI_AGAIN', withFields('getaddrinfo EAI_AGAIN api.example.invalid', { code: 'EAI_AGAIN' })],
    ['ECONNREFUSED', withFields('connect ECONNREFUSED 127.0.0.1:1', { code: 'ECONNREFUSED' })],
    ['status 0 且只有错误文本', withFields('connect ECONNREFUSED 127.0.0.1:1', { statusCode: 0 })],
    ['cause 中的 DNS 失败', new TypeError('fetch failed', { cause: withFields('dns', { code: 'ENOTFOUND' }) })],
  ])('明确没有连上服务端时仍提示未提交: %s', async (_label, err) => {
    const result = await submitFailing(err);
    expect(result.errorCode).toBe('NETWORK_ERROR');
    expectNotSubmitted(result.message);
  });

  it.each([
    [400, 'SERVER_ERROR'],
    [401, 'AUTH_NOT_READY'],
    [403, 'SERVER_ERROR'],
    [422, 'SERVER_ERROR'],
    [429, 'SERVER_ERROR'],
  ] as const)('HTTP %i 明确拒绝时仍提示未提交', async (statusCode, errorCode) => {
    const result = await submitFailing(withFields('rejected', { statusCode }));
    expect(result.errorCode).toBe(errorCode);
    expectNotSubmitted(result.message);
  });

  it.each([
    ['响应中断', withFields('socket hang up', { statusCode: 0 }), 'NETWORK_ERROR'],
    ['ECONNRESET', withFields('read ECONNRESET', { code: 'ECONNRESET' }), 'NETWORK_ERROR'],
    ['ETIMEDOUT', withFields('timeout', { code: 'ETIMEDOUT' }), 'NETWORK_ERROR'],
    ['AbortError', new DOMException('The operation was aborted', 'AbortError'), 'NETWORK_ERROR'],
    ['TimeoutError', new DOMException('The operation timed out', 'TimeoutError'), 'NETWORK_ERROR'],
    ['无底层错误码的 status 0', withFields('请求失败 (0)', { statusCode: 0 }), 'NETWORK_ERROR'],
    ['500', withFields('boom', { statusCode: 500 }), 'SERVER_ERROR'],
    ['502', withFields('upstream ECONNREFUSED', { statusCode: 502 }), 'SERVER_ERROR'],
    ['503', withFields('unavailable', { statusCode: 503 }), 'SERVER_ERROR'],
    ['504', withFields('504 Gateway Timeout', { statusCode: 504 }), 'SERVER_ERROR'],
    ['成功状态但响应体为空', withFields('响应体为空', { statusCode: 201 }), 'SERVER_ERROR'],
    ['未知错误', new Error('mystery'), 'SERVER_ERROR'],
    ['非 Error 值', 'mystery', 'SERVER_ERROR'],
  ])('可能已送达时提示结果不确定: %s', async (_label, err, errorCode) => {
    const result = await submitFailing(err);
    expect(result.errorCode).toBe(errorCode);
    expectUncertain(result.message);
  });

  it('底层错误自带重试建议时不转述，避免与不要直接重试冲突', async () => {
    for (const detail of ['服务繁忙，请稍后重试', 'Please try again later']) {
      const result = await submitFailing(withFields(detail, { statusCode: 503 }));
      expectUncertain(result.message);
      expect(result.message).not.toContain(detail);
    }
  });

  it('中英文界面返回同一份给 Agent 的说明', async () => {
    const zh = await submitFailing(withFields('socket hang up', { statusCode: 0 }), 'zh-CN');
    const en = await submitFailing(withFields('socket hang up', { statusCode: 0 }), 'en');
    expect(en.message).toBe(zh.message);
    expect(zh.message).toBe(
      'issue 提交结果不确定,可能已经创建。不要直接重试,请先如实告知用户,由用户到 GitHub 查看是否已创建后再决定是否重试。原因: socket hang up',
    );
  });

  it('确认前的身份解析失败从未发出提交，不提示可能已创建', async () => {
    const postIssue = vi.fn();
    const result = await submitGithubIssueWithConfirm(
      {
        ...makeDeps(postIssue),
        resolveSubmissionChoices: async () => Promise.reject(withFields('socket hang up', { statusCode: 0 })),
      },
      REQ,
    );
    if (result.ok) throw new Error('expected a failed submission');
    expectNotSubmitted(result.message);
    expect(postIssue).not.toHaveBeenCalled();
  });
});

describe('平台通道保留底层传输结果', () => {
  function platformSubmit(fetch: typeof globalThis.fetch, timeoutMs?: number) {
    const log = { debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const client = createServerApiClient({
      fetch,
      locale: () => 'en',
      log,
      auth: { getAccessToken: () => null, refresh: vi.fn(), invalidateSession: vi.fn() },
    });
    return submitGithubIssueWithConfirm(
      makeDeps((_identity, bodyFactory) =>
        client<GithubIssuePostResponse>('/api/github/issues', {
          method: 'POST',
          bodyFactory,
          baseUrl: 'https://api.example.invalid',
          timeoutMs,
        }),
      ),
      REQ,
    );
  }

  it.each([
    ['net::ERR_NAME_NOT_RESOLVED', false],
    ['net::ERR_CONNECTION_REFUSED', false],
    ['net::ERR_CONNECTION_RESET', true],
    ['net::ERR_TIMED_OUT', true],
    ['net::ERR_INTERNET_DISCONNECTED', true],
  ])('%s 的不确定性为 %s，且只发送一次', async (message, uncertain) => {
    const fetch = vi.fn(async () => Promise.reject(new Error(message)));
    const result = await platformSubmit(fetch);
    if (result.ok) throw new Error('expected a failed submission');
    expect(result.errorCode).toBe('NETWORK_ERROR');
    if (uncertain) expectUncertain(result.message);
    else expectNotSubmitted(result.message);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('客户端超时提示结果不确定', async () => {
    const fetch = vi.fn(() => new Promise<Response>(() => undefined));
    const result = await platformSubmit(fetch, 1);
    if (result.ok) throw new Error('expected a failed submission');
    expectUncertain(result.message);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('成功响应的正文中断时提示结果不确定', async () => {
    const body = new ReadableStream({ start: (controller) => controller.error(new Error('terminated')) });
    const result = await platformSubmit(vi.fn(async () => new Response(body, { status: 201 })));
    if (result.ok) throw new Error('expected a failed submission');
    expectUncertain(result.message);
  });
});

describe('GitHub 用户本人通道', () => {
  type ToolResult = Awaited<ReturnType<GithubUserIssueSubmitterDeps['callGhostTool']>>;
  const LOGIN: ToolResult = { ok: true, result: { data: { login: 'octocat' } } };

  async function submitAsUser(...results: Array<ToolResult | Error>) {
    const callGhostTool = vi.fn(async () => {
      const next = results.shift();
      if (!next) throw new Error('unexpected extra call');
      if (next instanceof Error) throw next;
      return next;
    });
    const expectedCalls = results.length;
    const result = await submitGithubIssueWithConfirm(
      makeDeps((_identity, body) =>
        postGithubIssueAsUser(
          { resolveInstanceId: () => 'cindy-github', callGhostTool },
          { kind: 'github-user', login: 'octocat' },
          body(),
        ),
      ),
      REQ,
    );
    expect(callGhostTool).toHaveBeenCalledTimes(expectedCalls);
    if (result.ok) throw new Error('expected a failed submission');
    return result;
  }

  const failure = (message: string, errorCode = 'INTERNAL'): ToolResult => ({ ok: false, errorCode, message });

  it.each([
    ['DNS 失败', failure('域名解析失败(getaddrinfo ENOTFOUND api.github.com)')],
    ['连接被拒', failure('连接被拒绝(connect ECONNREFUSED 127.0.0.1:1)')],
    ['HTTP 403', failure('没有权限(HTTP 403)')],
    ['HTTP 422', failure('GitHub API HTTP 422 Validation Failed')],
    ['插件已卸载', failure('插件未安装', 'GHOST_NOT_FOUND')],
  ])('创建请求明确失败时仍提示未提交: %s', async (_label, created) => {
    expectNotSubmitted((await submitAsUser(LOGIN, created)).message);
  });

  it.each<[string, ToolResult | Error]>([
    ['连接中断', failure('连接被中断(read ECONNRESET)')],
    ['请求超时', failure('请求超时(30000ms)')],
    ['HTTP 502', failure('GitHub API HTTP 502: upstream ECONNREFUSED')],
    ['插件执行中崩溃', failure('插件执行中崩溃', 'GHOST_CRASHED')],
    ['插件调用超时', failure('执行超时(稍后重试或许能直接取回已完成的结果)', 'TIMEOUT')],
    ['调用抛错', new Error('channel closed')],
    ['响应缺少 data', { ok: true, result: {} }],
    ['创建结果不完整', { ok: true, result: { data: { number: 1 } } }],
  ])('创建请求可能已送达时提示结果不确定: %s', async (_label, created) => {
    const { message } = await submitAsUser(LOGIN, created);
    expectUncertain(message);
    expect(message).not.toContain('稍后重试');
  });

  it('身份复核超时发生在创建之前，仍提示未提交', async () => {
    expectNotSubmitted((await submitAsUser(failure('请求超时(30000ms)'))).message);
  });
});

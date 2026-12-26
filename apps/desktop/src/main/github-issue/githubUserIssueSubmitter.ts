import { MY_ISSUES_REPOSITORY } from '../../shared/myIssues.js';
import type { GithubIssuePostBody, GithubIssuePostResponse } from './githubIssueSubmitService';
import type { IssueSubmissionChoices, IssueSubmissionIdentity } from './issueConfirmBridge';
import { isDefiniteFailureText, readCreatedIssue, uncertainSubmitMessage } from './issueSubmitOutcome';

export const CINDY_GITHUB_GHOST_ID = 'cindy-github';
export const CINDY_GITHUB_SECRET_KEY = 'github_pat';
export const PLATFORM_ISSUE_SUBMISSION_IDENTITY = {
  kind: 'platform',
  login: 'cindy-issue',
} as const satisfies IssueSubmissionIdentity;

type GhostToolCallResult =
  { ok: true; result: unknown } | { ok: false; errorCode: string; message: string };

export interface GithubUserIssueSubmitterDeps {
  resolveInstanceId: (workdir?: string | null, instanceId?: string) => string | null | Promise<string | null>;
  callGhostTool: (request: {
    ghostId: string;
    tool: string;
    args: Record<string, unknown>;
  }) => Promise<GhostToolCallResult>;
  identityProbeTimeoutMs?: number;
  logger?: { warn: (message: string, meta?: Record<string, unknown>) => void };
}

interface IssueSubmissionError extends Error {
  issueErrorCode: 'AUTH_NOT_READY' | 'NETWORK_ERROR' | 'SERVER_ERROR';
}

export interface GithubOperationFailure {
  ok: false;
  errorCode: string;
  message: string;
}

export type CindyGithubReadOperation = 'get_current_user' | 'search_issues_and_prs';

type CindyGithubOperation = CindyGithubReadOperation | 'create_issue';

export function callCindyGithubOperation(
  deps: GithubUserIssueSubmitterDeps,
  name: CindyGithubReadOperation,
  args: Record<string, unknown>,
  options: { timeoutMs?: number; workdir?: string | null; instanceId?: string } = {},
): Promise<{ ok: true; data: unknown } | GithubOperationFailure> {
  return callGithubOperation(deps, name, args, options);
}

export async function resolveGithubIssueSubmissionChoices(
  deps: GithubUserIssueSubmitterDeps,
  workdir?: string | null,
): Promise<IssueSubmissionChoices> {
  const platformOnly: IssueSubmissionChoices = {
    platform: PLATFORM_ISSUE_SUBMISSION_IDENTITY,
  };

  let operation: { ok: true; data: unknown } | GithubOperationFailure;
  try {
    operation = await callGithubOperation(
      deps,
      'get_current_user',
      {},
      {
        timeoutMs: deps.identityProbeTimeoutMs ?? 5000,
        workdir,
      },
    );
  } catch (err) {
    logOptionalIdentityUnavailable(deps, 'identity probe failed', err);
    return platformOnly;
  }
  if (!operation.ok) {
    logOptionalIdentityUnavailable(deps, 'identity probe unavailable', operation);
    return platformOnly;
  }

  try {
    return {
      ...platformOnly,
      githubUser: { kind: 'github-user', login: parseGithubLogin(operation.data) },
    };
  } catch (err) {
    logOptionalIdentityUnavailable(deps, 'identity response invalid', err);
    return platformOnly;
  }
}

export async function postGithubIssueAsUser(
  deps: GithubUserIssueSubmitterDeps,
  identity: Extract<IssueSubmissionIdentity, { kind: 'github-user' }>,
  body: GithubIssuePostBody,
  workdir?: string | null,
): Promise<GithubIssuePostResponse> {
  const currentUser = await requireGithubOperation(deps, 'get_current_user', {}, { workdir });
  const options = { workdir, instanceId: currentUser.instanceId };
  const currentLogin = parseGithubLogin(currentUser.data);
  if (currentLogin !== identity.login) {
    throw submissionError(
      'AUTH_NOT_READY',
      `确认期间 GitHub 身份已从 @${identity.login} 切换为 @${currentLogin}，issue 未提交。请重新发起并确认提交身份。`,
    );
  }

  const createdOperation = await requireGithubOperation(deps, 'create_issue', {
    owner: MY_ISSUES_REPOSITORY.owner,
    repo: MY_ISSUES_REPOSITORY.repo,
    title: body.title,
    body: buildDirectIssueBody(body),
    labels: [body.type === 'bug' ? 'bug' : 'feature'],
  }, options);
  const created = createdOperation.data;
  const githubIssue = isRecord(created) ? readCreatedIssue(created.number, created.html_url) : null;
  if (!githubIssue) {
    throw submissionError(
      'SERVER_ERROR',
      uncertainSubmitMessage('Cindy GitHub 返回的 issue 创建结果不完整'),
    );
  }
  return { githubIssue };
}

async function requireGithubOperation(
  deps: GithubUserIssueSubmitterDeps,
  name: 'get_current_user' | 'create_issue',
  args: Record<string, unknown>,
  options: { workdir?: string | null; instanceId?: string },
): Promise<{ data: unknown; instanceId: string }> {
  let operation: { ok: true; data: unknown; instanceId: string } | GithubOperationFailure;
  try {
    operation = await callGithubOperation(deps, name, args, options);
  } catch (err) {
    if (name === 'create_issue') {
      throw submissionError(
        'SERVER_ERROR',
        uncertainSubmitMessage(err instanceof Error ? err.message : String(err)),
      );
    }
    throw malformedResponseError(`Cindy GitHub 的 ${name} 调用失败`, err);
  }
  if (operation.ok) return operation;
  const code = operation.errorCode === 'AUTH_NOT_READY' || isGithubAuthFailure(operation.message)
    ? 'AUTH_NOT_READY'
    : isNetworkFailure(operation.message)
      ? 'NETWORK_ERROR'
      : 'SERVER_ERROR';
  if (name === 'create_issue' && code !== 'AUTH_NOT_READY' && !isDefiniteCreateFailure(operation)) {
    throw submissionError(code, uncertainSubmitMessage(operation.message));
  }
  throw submissionError(
    code,
    code === 'AUTH_NOT_READY'
      ? `GitHub 用户身份或仓库权限不可用，issue 未提交。请到「插件」→「Cindy GitHub」检查 token 权限：${operation.message}`
      : `GitHub 用户身份提交失败，issue 未提交且未切换为平台代提交：${operation.message}`,
  );
}

async function callGithubOperation(
  deps: GithubUserIssueSubmitterDeps,
  name: CindyGithubOperation,
  args: Record<string, unknown>,
  options: { timeoutMs?: number; workdir?: string | null; instanceId?: string } = {},
): Promise<{ ok: true; data: unknown; instanceId: string } | GithubOperationFailure> {
  const instanceId = await deps.resolveInstanceId(options.workdir, options.instanceId);
  if (!instanceId || (options.instanceId !== undefined && options.instanceId !== instanceId)) {
    return { ok: false, errorCode: 'AUTH_NOT_READY', message: 'GitHub credential or plugin instance is unavailable' };
  }
  const result = await withOptionalTimeout(
    deps.callGhostTool({
      ghostId: instanceId,
      tool: 'call_tool',
      args: { name, args },
    }),
    options.timeoutMs,
    () => ({
      ok: false as const,
      errorCode: 'GHOST_TIMEOUT',
      message: `Cindy GitHub ${name} 超时`,
    }),
  );
  if (!result.ok) return result;
  if (!isRecord(result.result) || !Object.prototype.hasOwnProperty.call(result.result, 'data')) {
    throw new Error('响应缺少 data');
  }
  return { ok: true, data: result.result.data, instanceId };
}

function parseGithubLogin(value: unknown): string {
  if (!isRecord(value) || typeof value.login !== 'string' || !value.login.trim()) {
    throw submissionError(
      'SERVER_ERROR',
      'Cindy GitHub 未返回有效的 GitHub 用户名，issue 未提交。',
    );
  }
  return value.login.trim();
}

function buildDirectIssueBody(body: GithubIssuePostBody): string {
  return [
    `**客户端版本**: ${body.appVersion}`,
    `**反馈类型**: ${body.type}`,
    '',
    '---',
    '',
    body.description ?? '',
  ].join('\n');
}

function isDefiniteCreateFailure(failure: GithubOperationFailure): boolean {
  return (
    failure.errorCode === 'GHOST_NOT_FOUND' ||
    failure.errorCode === 'TOOL_NOT_FOUND' ||
    isDefiniteFailureText(failure.message)
  );
}

function isGithubAuthFailure(message: string): boolean {
  return /token 未配置|token.*失效|凭证.*尚未配置|HTTP 401|HTTP 403|没有权限.*token scope|token scope 不够/i.test(
    message,
  );
}

function isNetworkFailure(message: string): boolean {
  return /网络|network|fetch|ECONN|ENOTFOUND|timed? ?out/i.test(message);
}

function malformedResponseError(context: string, err: unknown): IssueSubmissionError {
  return submissionError(
    'SERVER_ERROR',
    `${context}，issue 未提交：${err instanceof Error ? err.message : String(err)}`,
  );
}

function logOptionalIdentityUnavailable(
  deps: GithubUserIssueSubmitterDeps,
  reason: string,
  detail: unknown,
): void {
  if (!deps.logger) return;
  const meta: Record<string, unknown> = { reason };
  if (detail instanceof Error) {
    meta.errorName = detail.name;
  } else if (isRecord(detail) && typeof detail.errorCode === 'string') {
    meta.errorCode = detail.errorCode;
  }
  try {
    deps.logger.warn(
      'GitHub user identity unavailable; platform issue submission remains available',
      meta,
    );
  } catch {
  }
}

function submissionError(
  issueErrorCode: IssueSubmissionError['issueErrorCode'],
  message: string,
): IssueSubmissionError {
  return Object.assign(new Error(message), { issueErrorCode });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function withOptionalTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  fallback: () => T,
): Promise<T> {
  if (timeoutMs === undefined || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => resolve(fallback()), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import { CINDY_REGION_CODE } from '../../shared/regionCode.js';
import { normalizeIssuePublicName } from '../../shared/issuePublicName.js';
import {
  issueHarnessForAgentKind,
  normalizeIssueModelId,
  type IssueAgentKind,
} from '../../shared/issueRuntimeMetadata.js';
import type { IssueReceipt, SubmittedIssueRecord } from '../../shared/myIssues.js';
import { myIssueUrl } from '../../shared/myIssues.js';
import { redactSensitive } from '../learn-host/redaction';
import { RELATED_LOG_SECTION_MARKER } from './issueDiagnostics';
import type {
  IssueConfirmDecision,
  IssueDraft,
  IssueEnvInfo,
  IssueSubmissionChoices,
  IssueSubmissionIdentity,
} from './issueConfirmBridge';

export type GithubIssueSubmitResult =
  | {
      ok: true;
      issueNumber: number;
      issueUrl: string;
      finalTitle: string;
      editedByUser: boolean;
      privacyRedacted: boolean;
    }
  | {
      ok: false;
      errorCode:
        | 'USER_CANCELLED'
        | 'CONFIRM_TIMEOUT'
        | 'HOST_NOT_READY'
        | 'AUTH_NOT_READY'
        | 'NETWORK_ERROR'
        | 'SERVER_ERROR';
      message: string;
    };

export interface SubmitIssueRequest {
  sessionId: string;
  agentKind: IssueAgentKind;
  workingDir: string;
  title: string;
  body: string;
  type: 'bug' | 'feature';
  includeRelatedLogs?: boolean;
}

export interface GithubIssuePostBody {
  title: string;
  description?: string;
  type: 'bug' | 'feature';
  appVersion: string;
  userName?: string;
}

export interface GithubIssuePostResponse {
  githubIssue: { number: number; url: string };
}

export interface GithubIssueSubmitServiceDeps {
  isAcpSession?: (sessionId: string) => boolean;
  confirm: (
    sessionId: string,
    draft: IssueDraft,
    env: IssueEnvInfo,
    submissionChoices: IssueSubmissionChoices,
    suggestedPublicName?: string,
  ) => Promise<IssueConfirmDecision>;
  resolveSubmissionChoices: (workingDir: string) => Promise<IssueSubmissionChoices>;
  postIssue: (
    submissionIdentity: IssueSubmissionIdentity,
    bodyFactory: () => GithubIssuePostBody,
  ) => Promise<GithubIssuePostResponse>;
  getAppVersion: () => string;
  getOsInfo: () => { platform: string; arch: string; osVersion: string };
  getTurnModelId: (sessionId: string) => Promise<string | undefined>;
  getRegion: () => CindyRegion;
  getFallbackLocale: () => string;
  getSubmitterName: () => string | undefined;
  collectRelatedLogs?: () => Promise<{ section: string; recordCount: number }>;
  isCurrentOwner?: () => boolean;
  onReceipt?: (receipt: IssueReceipt) => void;
  onSubmitted?: (record: SubmittedIssueRecord) => void;
}

const SERVER_TITLE_MAX = 200;
const SERVER_DESC_MAX = 5000;

function markdownCodeSpan(value: string): string {
  let fence = '`';
  for (const match of value.matchAll(/`+/g)) {
    if (match[0].length >= fence.length) {
      fence = '`'.repeat(match[0].length + 1);
    }
  }
  return `${fence} ${value} ${fence}`;
}

export async function submitGithubIssueWithConfirm(
  deps: GithubIssueSubmitServiceDeps,
  req: SubmitIssueRequest,
): Promise<GithubIssueSubmitResult> {
  const result = await submitIssue(deps, req);
  if (result.ok) {
    const { identity, ...success } = result;
    if (deps.isCurrentOwner?.() !== false) deps.onReceipt?.({ status: 'created', number: result.issueNumber, identity });
    return success;
  } else {
    const { outcomeUnknown, ...failure } = result;
    const status = result.errorCode === 'USER_CANCELLED' ? 'cancelled'
      : result.errorCode === 'CONFIRM_TIMEOUT' ? 'expired'
      : outcomeUnknown ? 'unknown' : 'failed';
    if (deps.isCurrentOwner?.() !== false) deps.onReceipt?.({ status });
    return failure;
  }
}

type SubmissionOutcome =
  | (Extract<GithubIssueSubmitResult, { ok: true }> & { identity: SubmittedIssueRecord['identity'] })
  | (Extract<GithubIssueSubmitResult, { ok: false }> & { outcomeUnknown?: boolean });

async function submitIssue(
  deps: GithubIssueSubmitServiceDeps,
  req: SubmitIssueRequest,
): Promise<SubmissionOutcome> {
  const harness = deps.isAcpSession?.(req.sessionId) ? 'ACP' : issueHarnessForAgentKind(req.agentKind);
  let modelId = 'unknown';
  try {
    modelId = normalizeIssueModelId(await deps.getTurnModelId(req.sessionId)) ?? 'unknown';
  } catch {
  }
  const env: IssueEnvInfo = {
    appVersion: deps.getAppVersion(),
    ...deps.getOsInfo(),
    harness,
    modelId,
    region: deps.getRegion(),
  };

  let submissionChoices: IssueSubmissionChoices;
  try {
    submissionChoices = await deps.resolveSubmissionChoices(req.workingDir);
  } catch (err) {
    return mapSubmitError(err);
  }

  const suggestedPublicName = normalizeIssuePublicName(deps.getSubmitterName()) ?? undefined;
  let draftBody = req.body;
  if (req.includeRelatedLogs === true && deps.collectRelatedLogs) {
    try {
      draftBody += (await deps.collectRelatedLogs()).section;
    } catch {
      draftBody += '\n\n---\n## 相关日志\n\n未能读取本机相关日志。';
    }
  }
  const preparedDraft = redactIssueDraft({ ...req, body: draftBody });
  if (req.includeRelatedLogs === true) {
    preparedDraft.draft.body = fitIssueBody(preparedDraft.draft.body, 4000);
  }
  if (deps.isCurrentOwner?.() === false) return accountChanged();
  const decision = await deps.confirm(
    req.sessionId,
    preparedDraft.draft,
    env,
    submissionChoices,
    suggestedPublicName,
  );

  if (deps.isCurrentOwner?.() === false) return accountChanged();
  if (!decision.confirmed) {
    if (decision.reason === 'timeout') {
      return {
        ok: false,
        errorCode: 'CONFIRM_TIMEOUT',
        message: '确认卡片超时未响应,本次未提交。告知用户可以再说一声重新发起。',
      };
    }
    return {
      ok: false,
      errorCode: 'USER_CANCELLED',
      message: '用户取消了本次 issue 提交。如实告知即可,不要换参数自动重试。',
    };
  }

  const submissionIdentity = decision.submissionIdentity ?? submissionChoices.platform;
  const confirmedPublicName =
    submissionIdentity.kind === 'platform' ? normalizeIssuePublicName(decision.publicName) : null;
  if (submissionIdentity.kind === 'platform' && !confirmedPublicName) {
    return {
      ok: false,
      errorCode: 'USER_CANCELLED',
      message: '公开署名未确认，本次 issue 未提交。请重新发起并确认署名。',
    };
  }

  const finalTitle = decision.title.slice(0, SERVER_TITLE_MAX);
  const editedByUser =
    decision.title !== preparedDraft.draft.title ||
    decision.body !== preparedDraft.draft.body ||
    decision.type !== preparedDraft.draft.type;

  const uiLanguage = decision.uiLanguage ?? deps.getFallbackLocale();
  const regionCode = CINDY_REGION_CODE[env.region];
  const envBlock = [
    '',
    '---',
    '## 提交时的任务环境',
    '',
    '仅代表提交时快照,不一定是故障环境。OS 来自提交客户端本机,不含 SSH 远端主机;Harness / 模型来自当前任务。与运行环境无关的反馈可忽略本段。',
    ...(regionCode ? [`**版本区域**: ${regionCode}`] : []),
    `**OS**: ${env.platform} ${env.arch} (${env.osVersion})`,
    `**Harness**: ${env.harness}`,
    `**Model ID**: ${markdownCodeSpan(env.modelId)}`,
    `**界面语言**: ${uiLanguage}`,
  ].join('\n');
  const description = buildIssueDescription(decision.body, envBlock);

  try {
    const result = await deps.postIssue(submissionIdentity, () => ({
      title: finalTitle,
      description,
      type: decision.type,
      appVersion: env.appVersion,
      ...(confirmedPublicName ? { userName: confirmedPublicName } : {}),
    }));
    if (!Number.isSafeInteger(result?.githubIssue?.number) || result.githubIssue.number <= 0) {
      return unknownSubmission('SERVER_ERROR');
    }
    recordSubmission(deps, submissionIdentity, {
      number: result.githubIssue.number,
      title: finalTitle,
      type: decision.type,
      publicName: confirmedPublicName,
    });
    return {
      ok: true,
      identity: submissionIdentity.kind,
      issueNumber: result.githubIssue.number,
      issueUrl: result.githubIssue.url,
      finalTitle,
      editedByUser,
      privacyRedacted: preparedDraft.privacyRedacted,
    };
  } catch (err) {
    const mapped = mapSubmitError(err);
    const status = err && typeof err === 'object' && 'statusCode' in err ? err.statusCode : undefined;
    if (mapped.errorCode === 'AUTH_NOT_READY' ||
        (typeof status === 'number' && status >= 400 && status < 500 && status !== 408)) {
      return mapped;
    }
    return unknownSubmission(mapped.errorCode);
  }
}

function accountChanged(): SubmissionOutcome {
  return { ok: false, errorCode: 'AUTH_NOT_READY', message: '账号已切换，未提交 Issue。' };
}

function unknownSubmission(errorCode: Extract<GithubIssueSubmitResult, { ok: false }>['errorCode']): SubmissionOutcome {
  return {
    ok: false,
    errorCode,
    outcomeUnknown: true,
    message: '无法确认 Issue 是否已创建，请先到 GitHub 核实，不要自动重试。',
  };
}

function buildIssueDescription(body: string, envBlock: string): string {
  const bodyBudget = Math.max(0, SERVER_DESC_MAX - envBlock.length);
  return fitIssueBody(body, bodyBudget) + envBlock;
}

function fitIssueBody(body: string, bodyBudget: number): string {
  if (body.length <= bodyBudget) return body;
  const relatedLogsAt = body.lastIndexOf(RELATED_LOG_SECTION_MARKER);
  if (relatedLogsAt < 0) return body.slice(0, bodyBudget);

  const userBody = body.slice(0, relatedLogsAt);
  const section = body.slice(relatedLogsAt);
  const logs = section.length <= bodyBudget
    ? section
    : RELATED_LOG_SECTION_MARKER + '\n\n日志区块超过正文长度限制，未附带。';
  const note = '\n…（正文因长度限制省略）\n';
  const userBodyBudget = Math.max(0, bodyBudget - logs.length - note.length);
  return userBody.slice(0, userBodyBudget) + note + logs;
}

function redactIssueDraft(req: SubmitIssueRequest): {
  draft: Pick<SubmitIssueRequest, 'title' | 'body' | 'type'>;
  privacyRedacted: boolean;
} {
  const title = redactSensitive(req.title);
  const body = redactSensitive(req.body);
  return {
    draft: {
      title: title.text.trim(),
      body: body.text.trim(),
      type: req.type,
    },
    privacyRedacted: title.hitCount > 0 || body.hitCount > 0,
  };
}

function recordSubmission(
  deps: GithubIssueSubmitServiceDeps,
  submissionIdentity: IssueSubmissionIdentity,
  submitted: {
    number: number;
    title: string;
    type: 'bug' | 'feature';
    publicName: string | null;
  },
): void {
  if (!deps.onSubmitted || deps.isCurrentOwner?.() === false) return;
  try {
    deps.onSubmitted({
      number: submitted.number,
      url: myIssueUrl(submitted.number),
      title: submitted.title,
      type: submitted.type,
      submittedAt: new Date().toISOString(),
      identity: submissionIdentity.kind === 'github-user' ? 'github-user' : 'platform',
      ...(submissionIdentity.kind === 'github-user'
        ? { githubLogin: submissionIdentity.login }
        : {}),
      ...(submitted.publicName ? { publicName: submitted.publicName } : {}),
    });
  } catch {
  }
}

function mapSubmitError(err: unknown): GithubIssueSubmitResult & { ok: false } {
  const issueErrorCode =
    err && typeof err === 'object' && 'issueErrorCode' in err
      ? (err as { issueErrorCode?: unknown }).issueErrorCode
      : undefined;
  if (
    issueErrorCode === 'AUTH_NOT_READY' ||
    issueErrorCode === 'NETWORK_ERROR' ||
    issueErrorCode === 'SERVER_ERROR'
  ) {
    return {
      ok: false,
      errorCode: issueErrorCode,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  const statusCode =
    err && typeof err === 'object' && 'statusCode' in err
      ? (err as { statusCode?: unknown }).statusCode
      : undefined;
  const message = err instanceof Error ? err.message : String(err);
  if (statusCode === 0) {
    return {
      ok: false,
      errorCode: 'NETWORK_ERROR',
      message: `网络不可用,issue 未提交: ${message}`,
    };
  }
  if (statusCode === 401) {
    return {
      ok: false,
      errorCode: 'AUTH_NOT_READY',
      message: `登录态失效,issue 未提交,请用户重新登录后再试: ${message}`,
    };
  }
  return {
    ok: false,
    errorCode: 'SERVER_ERROR',
    message: `服务端拒绝或异常,issue 未提交: ${message}`,
  };
}

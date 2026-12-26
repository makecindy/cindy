import { app } from 'electron';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { getCurrentMembershipDisplayName } from '../authManager';
import { createLogger } from '../logger.js';
import { serverApiFetch } from '../serverApiClient.desktop';
import { getClientEndpoint } from '../clientEndpointsService';
import { getIssueConfirmBridge, setIssueConfirmBridge, type IssueConfirmBridge } from './issueConfirmBridge';
import { getAppCapabilities } from '../appCapabilities.js';
import { buildGithubUserSubmitterDeps } from './cindyGithubGhostDeps.js';
import {
  submitGithubIssueWithConfirm,
  type GithubIssueSubmitResult,
  type SubmitIssueRequest,
} from './githubIssueSubmitService';
import { invalidateMyIssuesCache } from './myIssuesRuntime.js';
import { formatRelatedIssueLogs } from './issueDiagnostics';
import { getIssueOsInfo } from './issueOsInfo';
import { collectLogsFromDisk } from '../log-upload/collectRuntime';
import { recordSubmittedIssue } from './submittedIssueLedger.js';
import {
  postGithubIssueAsUser,
  resolveGithubIssueSubmissionChoices,
  type GithubUserIssueSubmitterDeps,
} from './githubUserIssueSubmitter';

export { IssueConfirmBridge } from './issueConfirmBridge';
export type { IssueConfirmDecision, IssueConfirmInteractionSnapshot } from './issueConfirmBridge';

const log = createLogger('github-issue');

let getTurnModelIdHolder: ((sessionId: string) => Promise<string | undefined>) | null = null;
let isAcpSessionHolder: ((sessionId: string) => boolean) | null = null;

export function initGithubIssueSubmit(
  bridge: IssueConfirmBridge,
  getTurnModelId: (sessionId: string) => Promise<string | undefined>,
  isAcpSession: (sessionId: string) => boolean,
): void {
  setIssueConfirmBridge(bridge);
  getTurnModelIdHolder = getTurnModelId;
  isAcpSessionHolder = isAcpSession;
}

export async function submitGithubIssueForSession(
  req: SubmitIssueRequest,
): Promise<GithubIssueSubmitResult> {
  if (!getAppCapabilities().canUseCindyAccountServices) {
    return {
      ok: false,
      errorCode: 'AUTH_NOT_READY',
      message: '提交官方反馈需要登录 Cindy 账号。',
    };
  }
  const bridge = getIssueConfirmBridge();
  const getTurnModelId = getTurnModelIdHolder;
  const isAcpSession = isAcpSessionHolder;
  if (!bridge || !getTurnModelId || !isAcpSession) {
    return {
      ok: false,
      errorCode: 'HOST_NOT_READY',
      message: 'Cindy 主进程 issue 提交服务尚未就绪,请告知用户稍等几秒后重试。',
    };
  }
  const submitScope = activeOwnerScopeKey();
  const isCurrentOwner = () => activeOwnerScopeKey() === submitScope;
  const requireCurrentOwner = () => {
    if (!isCurrentOwner()) throw new Error('提交账号已切换');
  };
  const plugin = buildGithubUserSubmitterDeps({ pinInstallation: true });
  const githubUserSubmitterDeps: GithubUserIssueSubmitterDeps = {
    ...plugin,
    callGhostTool: (request) => {
      requireCurrentOwner();
      return plugin.callGhostTool(request);
    },
  };
  const result = await submitGithubIssueWithConfirm(
    {
      confirm: async (sessionId, draft, env, submissionChoices, suggestedPublicName) => {
        if (!isCurrentOwner()) return { confirmed: false, reason: 'session_closed' };
        return bridge.request(sessionId, draft, env, submissionChoices, suggestedPublicName, isCurrentOwner);
      },
      resolveSubmissionChoices: (workdir) =>
        resolveGithubIssueSubmissionChoices(githubUserSubmitterDeps, workdir),
      postIssue: (submissionIdentity, bodyFactory) => {
        requireCurrentOwner();
        if (submissionIdentity.kind === 'github-user') {
          return postGithubIssueAsUser(githubUserSubmitterDeps, submissionIdentity, bodyFactory(), req.workingDir);
        }
        return serverApiFetch<{ githubIssue: { number: number; url: string } }>(
          '/api/github/issues',
          {
            method: 'POST',
            beforeHop: requireCurrentOwner,
            bodyFactory,
            baseUrl: () => getClientEndpoint('githubApiBaseUrl'),
          },
        );
      },
      getAppVersion: () => app.getVersion(),
      getOsInfo: getIssueOsInfo,
      getTurnModelId,
      isAcpSession,
      getRegion: () => CURRENT_CINDY_REGION,
      getFallbackLocale: () => app.getLocale(),
      getSubmitterName: getCurrentMembershipDisplayName,
      collectRelatedLogs: async () => {
        const nowMs = Date.now();
        const result = await collectLogsFromDisk({
          reason: 'manual',
          anchors: [],
          includeAgentLogs: true,
        });
        return formatRelatedIssueLogs(result.records, nowMs, req.workingDir);
      },
      onSubmitted: (record) => {
        if (!isCurrentOwner()) return;
        try {
          recordSubmittedIssue(record, submitScope);
        } catch (err) {
          log.warn('submitted issue ledger write failed', {
            issueNumber: record.number,
            error: err instanceof Error ? err.message : String(err),
          });
        } finally {
          invalidateMyIssuesCache();
        }
      },
    },
    req,
  );
  if (!isCurrentOwner()) {
    return {
      ok: false,
      errorCode: 'AUTH_NOT_READY',
      message: '提交期间账号已切换，无法向当前账号返回原账号的结果。不要直接重试，请切回原账号核实。',
    };
  }
  return result;
}

import { app } from 'electron';

import { CURRENT_CINDY_REGION } from '../../shared/brandRegion.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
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
  const githubUserSubmitterDeps: GithubUserIssueSubmitterDeps = buildGithubUserSubmitterDeps({ pinInstallation: true });
  const submitScope = activeOwnerScopeKey();
  const isCurrent = () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === submitScope;
  return submitGithubIssueWithConfirm(
    {
      confirm: (sessionId, draft, env, submissionChoices, suggestedPublicName) =>
        bridge.request(sessionId, draft, env, submissionChoices, suggestedPublicName, isCurrent),
      resolveSubmissionChoices: (workdir) =>
        resolveGithubIssueSubmissionChoices(githubUserSubmitterDeps, workdir),
      postIssue: (submissionIdentity, bodyFactory) => {
        if (submissionIdentity.kind === 'github-user') {
          return postGithubIssueAsUser(githubUserSubmitterDeps, submissionIdentity, bodyFactory(), req.workingDir);
        }
        return serverApiFetch<{ githubIssue: { number: number; url: string } }>(
          '/api/github/issues',
          {
            method: 'POST',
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
      isCurrentOwner: isCurrent,
      onReceipt: (receipt) => bridge.showReceipt(receipt),
      onSubmitted: (record) => {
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
}

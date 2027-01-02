import { useState } from 'react';
import { useLocation } from 'react-router-dom';
import { TURN_OUTCOME_UNKNOWN_MESSAGE, TURN_OUTCOME_UNKNOWN_REASON } from '@cindy/maker-shared/error-redaction';
import type { PluginEngineView } from '../../../src/shared/pluginEngines';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { ErrorTailErrorBanner } from '../../../src/renderer/components/chat/InterruptedTurnBanner';
import { UnreadFailedScheduleBanner } from '../../../src/renderer/components/chat/UnreadFailedScheduleBanner';
import { SubagentErrorNotice } from '../../../src/renderer/features/right-sidebar/plugins/subagents/SubagentChrome';
import { mountPage, subscription } from '../../ui-page/harness';

const error = 'queued heartbeat Codex thread provider identity does not match the current session route; api_key=private-fixture-value';
const resumeError = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
const loginError = 'Claude Code cannot resume this session with the current sign-in. Use the original account or API key, or start a new session.';
const reviewError = '[AUTO_REVIEW_NO_AVAILABLE_MODEL] No automatic review model is available.';
const catalogError = '[MODEL_CATALOG_UNCONFIRMED] The model list could not be confirmed. The saved model selection has been kept.';
const remoteWindowError = '[PRECONDITION_FAILED] Cannot switch from example-small to example-large. The remote model catalog is stale. Select the previous model or retry after the catalog refreshes.';
const preRunError = 'pre-run hook failed with exit code 1: release not found (HTTP 404)';
const timeoutError = '[REMOTE_AGENT_TIMEOUT] [INVOKE_TIMEOUT] no invoke-result within 30000ms after first socket write\nrequestedTarget=mock-peer; channel=maker:remote-agent';
const safetyRefusalError = "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you're doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.";

const pluginInstance = 'example-worker';
const boundEngine: PluginEngineView = {
  key: 'example-worker:worker',
  providerId: 'acp-plugin:example-worker:worker',
  ghostId: pluginInstance,
  harnessId: 'worker',
  name: 'Example Worker',
  availability: { state: 'available' },
  models: [],
  permissionModes: [],
  defaultPermissionMode: 'ask',
  byokModelRelay: true,
  boundByokModels: { enterprise: ['example-model'] },
};
const pluginSignInError = 'LAZY_CREATE_FAILED: The agent needs you to sign in before it can start a session';

const unsupportedTools = `400: ${JSON.stringify({ message: 'demo/vision:v2 does not support tools' })}`;

function Fixture({ kind }: { kind: string }) {
  const [count, setCount] = useState(0);
  const [retryCount, setRetryCount] = useState(0);
  const [chooseCount, setChooseCount] = useState(0);
  const [switchModelCount, setSwitchModelCount] = useState(0);
  const onDiagnose = () => setCount((value) => value + 1);
  const embedded = kind === 'embedded-schedule';
  const stagedTools = kind === 'tools-unsupported-staged' || kind === 'tools-unsupported-reopened-staged';
  const pendingModelSwitch = stagedTools && chooseCount ? { model: 'demo/tools' } : null;
  const location = useLocation();
  return (
    <div
      className="p-4"
      data-route={location.pathname + location.search}
      data-diagnosis-count={count}
      data-retry-count={retryCount}
      data-choose-count={chooseCount}
      data-switch-model-count={switchModelCount}
    >
      {kind === 'tools-unsupported' || kind === 'tools-unsupported-switched' || kind === 'tools-unsupported-staged' ? (
        <ErrorBanner error={unsupportedTools} errorReason="turn-failed" agentKind="pi"
          pendingModelSwitch={pendingModelSwitch}
          failureId="tools-failure" modelId={kind === 'tools-unsupported-switched' && chooseCount ? 'demo/tools' : 'demo/vision:v2'}
          retryText="Continue the task" onRetry={() => setRetryCount(value => value + 1)}
          onReselectFailedModel={() => setChooseCount(value => value + 1)} />
      ) : kind === 'tools-unsupported-reopened' || kind === 'tools-unsupported-reopened-staged' ? (
        <ErrorTailErrorBanner errorText={unsupportedTools} errorReason="turn-failed" agentKind="pi"
          pendingModelSwitch={pendingModelSwitch}
          failureId="session:tools-row" modelId={!stagedTools && chooseCount ? 'demo/tools' : 'demo/vision:v2'}
          onContinue={() => setRetryCount(value => value + 1)} onDismiss={() => {}}
          onReselectFailedModel={() => setChooseCount(value => value + 1)} />
      ) : kind.startsWith('unknown-outcome') ? (
        <ErrorBanner error={TURN_OUTCOME_UNKNOWN_MESSAGE} errorReason={TURN_OUTCOME_UNKNOWN_REASON} agentKind="codex"
          failedInputHasAttachments={kind === 'unknown-outcome-attachments'} retryText="Continue the task"
          onRetry={() => setRetryCount(value => value + 1)} onCancel={() => {}} />
      ) : kind === 'tools-unsupported-history' ? (
        <ErrorMessageCard message={unsupportedTools} />
      ) : kind === 'safety-refusal' || kind === 'safety-refusal-switched' ? (
        <ErrorBanner
          error={safetyRefusalError}
          errorReason="provider-safety-refusal"
          agentKind="codex"
          retryText="Audit the firewall rules carefully."
          onRetry={() => setRetryCount((value) => value + 1)}
          onSwitchModelAndRetry={() => setSwitchModelCount((value) => value + 1)}
          modelSwitchedSinceRefusal={kind === 'safety-refusal-switched'}
          modelGroupSwitch={kind === 'safety-refusal'
            ? { label: '换到 Claude Opus 4.6 继续', onSwitch: async () => true }
            : undefined}
          onCancel={() => {}}
        />
      ) : kind === 'claude-login' ? (
        <ErrorBanner error={loginError} errorReason="claude-session-login-mismatch" agentKind="claude-code"
          retryText="Continue the task" onRetry={() => setRetryCount(value => value + 1)} />
      ) : kind === 'claude-login-history' ? (
        <ErrorMessageCard message={loginError} reason="claude-session-login-mismatch" />
      ) : kind === 'moved-source-unavailable' ? (
        <ErrorBanner error="LAZY_CREATE_FAILED: pi not authenticated: cindy_gateway_key_unavailable"
          agentKind="pi" inputNotDispatched retryText="Continue the moved task"
          onRetry={() => setRetryCount(value => value + 1)} />
      ) : kind === 'plugin-resume-timeout' ? (
        <ErrorBanner error="LAZY_CREATE_FAILED: [PLUGIN_ENGINE_RESUME_TIMEOUT] ACP session/load did not answer within 60000 ms"
          agentKind="acp" queuedSendRecovery inputNotDispatched retryText="Original queued message"
          getRecoveryClientId={() => 'original-client'}
          onRetry={(text, id) => { if (text === 'Original queued message' && id === 'original-client') setRetryCount(value => value + 1); }} />
      ) : kind === 'unsent-recovery' || kind === 'started-recovery' ? (
        <ErrorBanner error="[REHYDRATE_FAILED] Could not complete the project operation."
          agentKind="codex" inputNotDispatched={kind === 'unsent-recovery'} retryText="Original queued message"
          getRecoveryClientId={() => 'original-client'}
          onRetry={(_text, clientId) => { if (clientId === 'original-client') setRetryCount(value => value + 1); }} />
      ) : kind.startsWith('review-') ? (
        kind === 'review-remote-narrow'
          ? <ErrorBanner error={reviewError} deviceLinkDeviceId="mock-execution-computer" />
          : kind === 'review-history-narrow'
            ? <ErrorMessageCard message={reviewError} canConfigureAutoReview />
            : <ErrorBanner error={reviewError} />
      ) : kind === 'plugin-action-required' ? (
        <ErrorBanner error="Link this workspace to your organization in the plugin settings."
          errorReason="acp-action-required" agentKind="acp" providerId={boundEngine.providerId + '@enterprise'}
          actionRequired={{
            action: 'open-plugin-settings',
            userMessages: { zh: '请在插件设置中关联此工作区所属的组织。' },
          }}
          retryText="Continue the task" onRetry={() => setRetryCount(value => value + 1)} />
      ) : kind.startsWith('plugin-managed-sign-in') ? (
        <ErrorBanner error={pluginSignInError} agentKind="acp" providerId={boundEngine.providerId + '@enterprise'}
          onRetry={() => setRetryCount(value => value + 1)} />
      ) : kind.startsWith('plugin-sign-in') ? (
        <ErrorBanner error="The agent needs you to sign in again." errorReason="acp-auth-required"
          providerId="acp-plugin:fixture-antigravity:agy" retryText="Continue the task"
          onRetry={() => setRetryCount((value) => value + 1)} onDiagnose={onDiagnose} />
      ) : kind === 'remote-model-window' ? (
        <ErrorBanner error={remoteWindowError} agentKind="claude-code" onDiagnose={onDiagnose} />
      ) : kind === 'timeout-live' ? (
        <ErrorBanner error={timeoutError} agentDeviceId="share:timeout-target" retryText="Check task progress first"
          onChooseComputer={() => setChooseCount((value) => value + 1)}
          onRetry={() => setRetryCount((value) => value + 1)} onDiagnose={onDiagnose} />
      ) : kind === 'timeout-history' ? (
        <ErrorMessageCard message={timeoutError} onDiagnose={onDiagnose} />
      ) : kind.startsWith('resume-live') ? (
        <ErrorBanner error={resumeError} retryText="Continue the existing task"
          onRetry={() => setRetryCount((value) => value + 1)}
          onContinueAfterError={async () => setRetryCount((value) => value + 1)}
          onDiagnose={onDiagnose} />
      ) : kind === 'resume-history-narrow' ? (
        <ErrorMessageCard message={resumeError} onDiagnose={onDiagnose} />
      ) : kind === 'history' ? (
        <ErrorMessageCard message={error} onDiagnose={onDiagnose} />
      ) : kind === 'subagent' ? (
        <SubagentErrorNotice rawError={error} onDiagnose={onDiagnose} />
      ) : kind.startsWith('missed-once') ? (
        <UnreadFailedScheduleBanner dataOwnerId="fixture-owner" sessionId="fixture-task"
          latestFailedRun={{ runId: 'once-missed-fixture', scheduleId: 'fixture-once', scheduleName: '每周数据检查',
            firedAt: new Date(2026, 11, 29, 15, 5).getTime(), errorMsg: '[SCHEDULE_ONCE_MISSED] raw detail' }} />
      ) : (
        <UnreadFailedScheduleBanner dataOwnerId="fixture-owner" sessionId="fixture-task"
          latestFailedRun={{ runId: 'fixture-run', firedAt: 1, errorMsg: kind === 'pr-dns' ? 'lookup api.github.com: no such host'
            : kind === 'catalog-unconfirmed' ? catalogError : kind === 'pre-run-blocked' ? preRunError : error,
            ...(kind === 'pre-run-blocked' && { failureKind: 'precheck', preRunBlocked: true,
              scheduleName: 'Release monitor', precheckContext: { script: 'release-check.mjs', failures: 4, code: 'HTTP 404' } }),
            ...(kind === 'pr-dns' && { failureKind: 'precheck', prCheckDiagnosis: {
              kind: 'dns', host: 'api.github.com', device: 'Build Mac', failures: 3, retryAt: Date.UTC(2026, 10, 19, 14, 4),
            } }),
          }}
          allowAiResolve={!embedded}
          onDiagnose={embedded ? undefined : onDiagnose} />
      )}
    </div>
  );
}

void mountPage({
  route: '/tasks/fixture',
  host: {
    ghosts: {
      listSync: () => ({ ghosts: [{ manifest: { id: pluginInstance, settingsHtml: 'settings.html' } }] }),
      onChanged: subscription('ghostsChanged'),
    },
    maker: {
      schedule: {
        update: async (id: string, patch: { cronExpr: string }) => {
          document.documentElement.dataset.missedAnswer = `${id} ${patch.cronExpr}`;
          return { id, ...patch, status: 'active' };
        },
      },
      listPluginEngines: async () => [boundEngine],
      onPluginEnginesChanged: subscription('pluginEnginesChanged'),
      codexRuntimeRouteGet: async () => ({ authInjection: 'env-key' }),
      onCodexRuntimeRouteChanged: subscription('codexRuntimeRouteChanged'),
      auth: {
        getState: async () => ({ authenticated: false }),
        onStateChanged: subscription('authStateChanged'),
        onLoginProgress: subscription('loginProgress'),
      },
    },
  },
  render: (ctx) => <Fixture kind={ctx.case} />,
});

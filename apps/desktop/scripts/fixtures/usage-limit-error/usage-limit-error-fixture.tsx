import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { MessageItem } from '../../../src/renderer/components/chat/MessageStream';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '../../../src/renderer/cindy-brain/PluginUiContributions';
import { ErrorTailErrorBanner } from '../../../src/renderer/components/chat/InterruptedTurnBanner';
import { EMPTY_SESSION_STATE, handleStreamEvent, mapServerMessages } from '../../../src/renderer/lib/makerChatStore';
import type { Message } from '../../../src/renderer/lib/ccAgent.types';
import { mountPage } from '../../ui-page/harness';

const error = "You've hit your session limit · resets 4:10pm (Asia/Shanghai)";
const resetAtMs = Date.now() + 70 * 60 * 1000;
const syntheticResetAt = Date.UTC(2030, 0, 2, 12);
const acpProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';

function GatewayHistory() {
  const [saved] = mapServerMessages([{
    id: 'budget', clientId: 'budget', sessionId: 'quota-history', role: 'error',
    content: { providerId: 'xd', message: 'HTTP 429: ' + JSON.stringify({ error: { code: 'budget_exceeded' } }) },
    createdAt: '2030-01-01T00:00:00.000Z',
  } as Message]);
  return <MessageItem message={saved!} workingDir="" localFileRefs={[]} pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
    onViewBalance={() => {}} />;
}

function AcpQuotaAfterSwitch({ unknown }: { unknown: boolean }) {
  const sessionId = 'synthetic-acp-quota';
  const data = { message: 'Individual quota reached.', reason: 'acp-usage-limit', isTerminal: true,
    providerId: unknown ? undefined : acpProviderId, usageResetAt: syntheticResetAt };
  const live = handleStreamEvent(EMPTY_SESSION_STATE, { type: 'error', sessionId, data });
  const [reopened] = mapServerMessages([{
    id: 'after-switch', clientId: 'after-switch', sessionId, role: 'error',
    content: data, createdAt: '2030-01-01T00:00:00.000Z',
  } as Message]);
  return <div className="space-y-5 p-4">
    <div data-testid="acp-live">
      <ErrorBanner error={live.error!} errorReason={live.errorReason} agentKind="acp" providerId="openai"
        errorSourceProviderId={live.errorSourceProviderId}
        errorSourceProviderName={live.errorSourceProviderId === acpProviderId ? 'Antigravity' : undefined}
        usageLimitRecovery={live.usageLimitRecovery} onRetry={() => {}} />
    </div>
    <div data-testid="acp-reopened">
      <ErrorTailErrorBanner errorText={reopened!.content} errorReason={reopened!.errorReason}
        errorSourceProviderId={reopened!.errorProviderId}
        errorSourceProviderName={reopened!.errorProviderId === acpProviderId ? 'Antigravity' : undefined}
        errorCreatedAt={reopened!.createdAt} usageResetAt={reopened!.errorUsageResetAt}
        agentKind="acp" providerId="openai" onContinue={() => {}} onDismiss={() => {}} />
    </div>
  </div>;
}

void mountPage({
  render: ctx => ctx.case === 'acp-after-switch' || ctx.case === 'acp-unknown-source'
    ? <AcpQuotaAfterSwitch unknown={ctx.case === 'acp-unknown-source'} /> : (
    <div className="p-4">
      {ctx.case === 'context-usage-unknown'
        ? <ErrorBanner agentKind="pi" inputNotDispatched queuedSendRecovery
            error="[MODEL_CONTEXT_USAGE_UNKNOWN] current context usage is unknown and the target window cannot be verified to retain it"
            retryText="original input" onReselectFailedModel={() => {}} onRetry={() => {}} />
        : ctx.case === 'gateway-history'
        ? <GatewayHistory />
        : ctx.case === 'history'
        ? <ErrorMessageCard message={error} />
        : ctx.case === 'acp-host-routed-history'
          ? <ErrorMessageCard message="Individual quota reached." reason="acp-usage-limit"
              providerId={`${acpProviderId}@synthetic-host-source`} usageResetAt={syntheticResetAt}
              providers={[{ id: acpProviderId, name: 'Antigravity' }]} />
          : ctx.case === 'tail'
          ? <ErrorTailErrorBanner errorText={error} agentKind="cc" onContinue={() => {}} onDismiss={() => {}} />
          : <ErrorBanner error={error} agentKind="cc" onRetry={() => {}} retryText="original input" onCancel={() => {}}
              usageLimitRecovery={{ resetAtMs }}
              usageLimitWait={ctx.case === 'cancelled' ? null : { resumeAt: resetAtMs + 60_000 }}
              onCancelUsageLimitWait={() => {}} />}
    </div>
  ),
});

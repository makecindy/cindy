import { formatUnavailableModelGroup, pluginPoolUnavailableMessage } from '@cindy/maker-shared/error-redaction';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { ErrorTailErrorBanner } from '../../../src/renderer/components/chat/InterruptedTurnBanner';
import { mountPage } from '../../ui-page/harness';

const subscriptionError = 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000';
const resumeError = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
const ownerLimit = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED] This provider account has reached its 30-day token usage limit.';
const reserveHeld = '[MODEL_SELECTION_UNAVAILABLE] ' + formatUnavailableModelGroup('', ['belowReserve']);
const chooseComputer = () => { document.documentElement.dataset.recoveryChosen = 'true'; };
const error = '402: {"message":"OpenAIException - Insufficient Balance","type":"insufficient_balance_error"}';
const throttle = '429: {"error":{"code":"rate_limit_exceeded","type":"insufficient_quota"}}';
const cooling = '429: {"error":{"type":"rate_limit_error","message":"Request quota reached for this minute"}}';
void mountPage({
  render: ctx => (
    <div className="p-4">
      {ctx.case.startsWith('account-reserve')
        ? <ErrorBanner error={reserveHeld} agentKind="cc" providerId="anthropic" inputNotDispatched retryText="original input"
            onRetry={() => { document.documentElement.dataset.retried = 'true'; }} onCancel={() => {}}
            onUseReservedQuota={async () => { document.documentElement.dataset.reserveReleased = 'true'; }} />
        : ctx.case === 'rate-limit'
        ? <ErrorBanner error={cooling} agentKind="pi" errorSourceProviderId="xd"
            onRetry={() => {}} retryText="original input" onViewBalance={() => {}} />
        : ctx.case === 'rate-limit-history'
        ? <ErrorMessageCard message={throttle} providerId="openai" usageResetAt={1900000000000} />
        : ctx.case === 'plugin-cooling'
        ? <ErrorBanner error={'LAZY_CREATE_FAILED: ' + pluginPoolUnavailableMessage('cooling', 1900000000000)}
            agentKind="acp" inputNotDispatched onRetry={() => {}} retryText="original input" />
        : ctx.case === 'owner-token-limit'
        ? <ErrorBanner error={ownerLimit} agentKind="pi" agentDeviceId="same-account-device"
            retryText="original input" onRetry={() => {}} onContinueAfterError={() => {}} />
        : ctx.case === 'owner-token-history'
        ? <ErrorMessageCard message={ownerLimit} />
        : ctx.case === 'member-token-limit'
        ? <ErrorBanner error="[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner."
            agentKind="pi" agentDeviceId="share:fixture" retryText="original input" onRetry={() => {}} onChooseComputer={chooseComputer} />
        : ctx.case.startsWith('shared-resume')
        ? ctx.case === 'shared-resume-tail'
          ? <ErrorTailErrorBanner errorText={resumeError} agentKind="codex" agentDeviceId="share:fixture"
              onContinue={() => {}} onDismiss={() => {}} onChooseComputer={chooseComputer} />
          : <ErrorBanner error={resumeError} agentKind="codex" agentDeviceId="share:fixture"
              retryText="original input" onRetry={() => {}} onChooseComputer={chooseComputer} />
        : ctx.case.startsWith('subscription')
        ? ctx.case === 'subscription-history'
          ? <ErrorMessageCard message={subscriptionError} />
          : <ErrorBanner error={subscriptionError} agentKind="cc" providerId="anthropic" onRetry={() => {}} retryText="original input" />
        : ctx.case === 'tail'
        ? <ErrorTailErrorBanner errorText={error} agentKind="cc" providerId="custom" errorSourceProviderId="custom"
            onContinue={() => {}} onDismiss={() => {}} />
        : <ErrorBanner error={error} agentKind="cc" providerId={ctx.case === 'gateway' ? 'xd' : 'custom'}
            errorSourceProviderId={ctx.case === 'unknown-source' ? undefined : ctx.case === 'gateway' ? 'xd' : 'custom'}
            onRetry={() => {}} retryText="original input" onViewBalance={() => {}} />}
    </div>
  ),
});

import { pluginPoolUnavailableMessage } from '@cindy/maker-shared/error-redaction';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { ErrorTailErrorBanner } from '../../../src/renderer/components/chat/InterruptedTurnBanner';
import { useSharedTaskRecovery } from '../../../src/renderer/hooks/useSharedTaskRecovery';
import { remoteErrorMessageForBanner } from '../../../src/renderer/lib/makerChatStore';
import { mountPage } from '../../ui-page/harness';

const subscriptionError = 'LAZY_CREATE_FAILED: [SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1900000000000';
const resumeError = 'LAZY_CREATE_FAILED: [REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer';
const chooseComputer = () => { document.documentElement.dataset.recoveryChosen = 'true'; };
const error = '402: {"message":"OpenAIException - Insufficient Balance","type":"insufficient_balance_error"}';
const memberPause = '[REMOTE_AGENT_MEMBER_TOKEN_LIMIT_PAUSED] This shared provider has reached the 30-day token usage limit set by the owner.';

function MemberPauseBanner({ tail }: { tail: boolean }) {
  const error = remoteErrorMessageForBanner(memberPause);
  const agentDeviceId = 'share:fixture';
  const { askAgain } = useSharedTaskRecovery({ sessionId: 'member-pause', agentDeviceId, agentKind: 'pi', error, active: true });
  return tail
    ? <ErrorTailErrorBanner errorText={error} agentKind="pi" agentDeviceId={agentDeviceId}
        onContinue={() => {}} onDismiss={() => {}} onChooseComputer={askAgain} />
    : <ErrorBanner error={error} agentKind="pi" agentDeviceId={agentDeviceId} errorSourceProviderId="xd"
        retryText="original input" onRetry={() => {}} onChooseComputer={askAgain} onViewBalance={() => {}} />;
}

void mountPage({
  render: ctx => (
    <div className="p-4">
      {ctx.case === 'member-pause-history'
        ? <ErrorMessageCard message={memberPause} />
        : ctx.case.startsWith('member-pause')
        ? <MemberPauseBanner tail={ctx.case === 'member-pause-tail'} />
        : ctx.case === 'plugin-cooling'
        ? <ErrorBanner error={'LAZY_CREATE_FAILED: ' + pluginPoolUnavailableMessage('cooling', 1900000000000)}
            agentKind="acp" inputNotDispatched onRetry={() => {}} retryText="original input" />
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

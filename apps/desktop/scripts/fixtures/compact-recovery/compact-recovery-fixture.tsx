import { useState } from 'react';
import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { ErrorTailErrorBanner } from '../../../src/renderer/components/chat/InterruptedTurnBanner';
import { mountPage, subscription } from '../../ui-page/harness';

const error = 'Error running remote compact task: invalid_encrypted_content';

function Fixture({ kind }: { kind: string }) {
  const [retries, setRetries] = useState(0);
  if (kind === 'input-item-limit') {
    return <div className="p-4">
      <ErrorTailErrorBanner errorText="API Error: 400 Invalid input: Maximum of 256 items allowed in input."
        agentKind="pi" onContinue={() => setRetries(retries + 1)} onDismiss={() => {}} />
    </div>;
  }
  if (kind === 'overflow-tail') {
    return <div className="p-4"><ErrorTailErrorBanner errorText="API Error: 400 maximum context length exceeded"
      agentKind="cc" onContinue={() => setRetries(retries + 1)} onDismiss={() => {}} /></div>;
  }
  const message = kind === 'overflow'
    ? 'Error running remote compact task: maximum context length exceeded'
    : kind.endsWith('-split') ? 'Error running remote compact task' : error;
  return (
    <div className="p-4" data-retries={retries}>
      {kind.startsWith('history') ? (
        <ErrorMessageCard message={message} reason="context-overflow" />
      ) : (
        <ErrorBanner error={message}
          errorReason={kind.startsWith('legacy') || kind === 'overflow' ? 'context-overflow' : 'remote-compact-encrypted-content'}
          agentKind="codex" retryText="Continue the fixture task"
          onRetry={() => setRetries((value) => value + 1)} />
      )}
    </div>
  );
}

void mountPage({
  host: {
    maker: {
      codexRuntimeRouteGet: async () => ({ authInjection: 'oauth-bearer' }),
      onCodexRuntimeRouteChanged: subscription('codexRuntimeRouteChanged'),
      auth: { onStateChanged: subscription('authStateChanged') },
    },
  },
  render: (ctx) => <Fixture kind={ctx.case} />,
});

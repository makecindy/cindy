import { useState } from 'react';
import {
  CONTEXT_OVERFLOW_REASON,
  PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE,
} from '@cindy/maker-shared/context-overflow-error';
import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { ErrorTailErrorBanner } from '../../../src/renderer/components/chat/InterruptedTurnBanner';
import { mountPage, subscription } from '../../ui-page/harness';

const error = 'Error running remote compact task: invalid_encrypted_content';

function Fixture({ kind }: { kind: string }) {
  const [retries, setRetries] = useState(0);
  const [continues, setContinues] = useState(0);
  if (kind === 'pi-preflight' || kind === 'pi-preflight-history') {
    const message = `${PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE} The request was not sent to the model. Estimated input: 275010 tokens. Available input budget: 267904 tokens.`;
    return (
      <div className="p-4">
        {kind === 'pi-preflight-history' ? (
          <ErrorMessageCard
            message={PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE}
            reason={CONTEXT_OVERFLOW_REASON}
          />
        ) : (
          <ErrorBanner
            error={message}
            errorReason={CONTEXT_OVERFLOW_REASON}
            agentKind="pi"
            onRetry={() => setRetries((value) => value + 1)}
          />
        )}
      </div>
    );
  }
  if (kind.startsWith('media-')) {
    const errorText = 'ACP session/prompt failed (-32603): mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
    const props = { agentKind: 'acp' as const, sessionSource: 'desktop', errorReason: 'acp-request-failed' };
    const resume = async () => setContinues(value => value + 1);
    return <div className="p-4" data-continues={continues} data-retries={retries}>
      {kind === 'media-tail'
        ? <ErrorTailErrorBanner {...props} errorText={errorText} onContinue={resume} onDismiss={() => {}} />
        : <ErrorBanner {...props} error={errorText} onContinueAfterError={resume} retryText="Check the image"
            onRetry={() => setRetries(value => value + 1)} />}
    </div>;
  }
  if (kind === 'input-item-limit') {
    return <div className="p-4">
      <ErrorTailErrorBanner errorText="API Error: 400 Invalid input: Maximum of 256 items allowed in input."
        agentKind="pi" onContinue={() => setRetries(retries + 1)} onDismiss={() => {}} />
    </div>;
  }
  if (kind === 'pi-estimate') {
    return <div className="p-4"><ErrorTailErrorBanner errorText={PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE}
      errorReason={CONTEXT_OVERFLOW_REASON} agentKind="pi" onContinue={() => setRetries(retries + 1)} onDismiss={() => {}} /></div>;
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

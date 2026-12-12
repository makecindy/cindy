import { useState } from 'react';
import { ErrorMessageCard } from '../../../src/renderer/components/chat/ErrorMessageCard';
import { mountPage, subscription } from '../../ui-page/harness';

function Fixture({ readOnly }: { readOnly: boolean }) {
  const [opened, setOpened] = useState(false);
  return (
    <div className="p-4" data-picked={opened}>
      <ErrorMessageCard
        message="The engine does not support per-message permissions."
        reason="TURN_PERMISSION_POLICY_UNSUPPORTED:agent:auto"
        onReselectFailedModel={readOnly ? undefined : () => setOpened(true)}
      />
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
  render: ctx => <Fixture readOnly={ctx.case === 'readonly'} />,
});

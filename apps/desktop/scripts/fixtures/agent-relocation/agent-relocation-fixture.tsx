import { mountPage } from '../../ui-page/harness';
import { SystemCard } from '../../../src/renderer/components/chat/SystemCard';

mountPage({
  render: ctx => (
    <main className="p-4">
      <SystemCard cardType="agent-switch" data={{
        fromAgentKind: ctx.data.delta ? 'cc' : 'codex', toAgentKind: 'codex', toModel: 'gpt-6-astra',
        ...(ctx.data.delta ? { handoffWorkLedgerCount: 4 } : {
          fromAgentDeviceId: null, toAgentDeviceId: 'mini', toAgentDeviceName: 'Mac mini',
        }),
        handoffCoverage: ctx.data.coverage,
        resumed: !ctx.data.fallback, nativeHistory: ctx.data.delta ? undefined : ctx.data.fallback ? 'fallback' : 'restored',
        handoff: ctx.data.delta ? 'Ran the build and verified the new layout.' : ctx.data.fallback ? 'Earlier requirements and latest tool outcome.' : 'Native history restored; continue with the current environment.',
      }} />
      {ctx.data.coverage && !ctx.data.delta && (
        <SystemCard cardType="context-rebuild" data={{
          reason: 'context-overflow',
          handoffCoverage: ctx.data.coverage,
        }} />
      )}
    </main>
  ),
});

import { useEffect, useState } from 'react';
import { ErrorBanner } from '../../../src/renderer/components/chat/ErrorBanner';
import { useClaudeSessionOwnerRecovery } from '../../../src/renderer/features/cc-agent/hooks/useClaudeSessionOwnerRecovery';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { getDraft, subscribeDraft } from '../../../src/renderer/lib/composerDraftStore';
import type { ChatMessage } from '../../../src/renderer/lib/makerChatStore';
import { mountPage, subscription } from '../../ui-page/harness';

if (!crypto.randomUUID) Object.defineProperty(crypto, 'randomUUID', { value: () => '00000000-0000-4000-8000-000000000001' });

const refusal = 'Claude Code cannot resume this session with the current sign-in. Use the original account or API key, or start a new session.';
const session = {
  id: 'fixture-task', title: 'Monthly report', agentKind: 'cc', model: 'claude-opus-5-5', providerId: 'anthropic',
  effort: 'high', fastMode: false, agentDeviceId: 'office', createdAt: '2026-01-01T00:00:00.000Z',
} as unknown as Session;
const messages = [
  { clientId: 'reply', role: 'assistant', content: 'The report is ready.' },
  { clientId: 'unsent', role: 'user', content: 'Please add the totals', files: [{ name: 'totals.csv', path: '/project/totals.csv' }] },
] as ChatMessage[];
const boundary = {
  id: 'move', clientId: 'move', sessionId: session.id, role: 'agent_switch', createdAt: '2026-01-01T01:00:00.000Z',
  content: { fromAgentKind: 'cc', toAgentKind: 'cc', nativeHistory: 'restored', resumed: true,
    fromAgentDeviceId: 'study', toAgentDeviceId: 'office', fromProviderId: 'anthropic' },
};
const locationName = () => 'Study Mac';
let forks = 0;

function Fixture({ kind }: { kind: string }) {
  const [sent, setSent] = useState(0);
  const [switches, setSwitches] = useState(0);
  const [draft, setDraft] = useState(() => getDraft('fixture-copy'));
  useEffect(() => subscribeDraft('fixture-copy', () => setDraft(getDraft('fixture-copy'))), []);
  const [pick] = useState(() => ({ current: async () => {
    setSwitches((value) => value + 1);
    return kind !== 'switch-failed';
  } }));
  const recovery = useClaudeSessionOwnerRecovery({
    session, refused: true, messages, copySupported: kind !== 'switch-only', taskDeviceId: null, locationName, pick,
  });
  const text = draft?.text?.content?.flatMap((node) => node.content ?? []).map((node) => node.text ?? '').join('') ?? '';
  return <div className="p-4" data-ui-page-subject data-sent={sent} data-switches={switches} data-forks={forks}
    data-draft-text={text} data-draft-files={draft?.attachments.map((file) => file.name).join(',') ?? ''}>
    <ErrorBanner error={refusal} errorReason="claude-session-login-mismatch" agentKind="cc" agentDeviceId="office" providerId="anthropic" retryText="Please add the totals"
      onRetry={() => setSent((value) => value + 1)} onCancel={() => undefined}
      modelGroupSwitch={recovery.switchBack} onContinueInCopy={recovery.continueInCopy} />
  </div>;
}

void mountPage({
  route: '/cc-agent/fixture-task',
  host: (ctx) => ({
    localDb: { sessions: { get: async () => session }, messages: { list: async (_id: string, opts?: { before?: string }) =>
      ctx.case === 'copy-only' || opts?.before ? [] : [boundary] } },
    deviceLink: {
      listDevices: async () => [], getState: async () => ({ remoteControlEnabled: false, linkStatus: 'stopped' }),
      onPresenceChanged: subscription('presence'), onStatusChanged: subscription('linkStatus'),
      onControlTargetChanged: subscription('controlTargets'), onRemotePush: subscription('remotePush'),
    },
    maker: {
      codexRuntimeRouteGet: async () => ({ authInjection: 'oauth-bearer' }),
      onCodexRuntimeRouteChanged: subscription('codexRuntimeRouteChanged'),
      auth: { onStateChanged: subscription('authStateChanged') },
      fork: async (request: { action: string }) => {
        if (request.action === 'capabilities') return { forkRequestVersion: 1, historyHandoff: true };
        forks += 1;
        return { state: 'complete', session: { id: 'fixture-copy' }, outcome: 'native' };
      },
    },
  }),
  render: (ctx) => <Fixture kind={ctx.case} />,
});

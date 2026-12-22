import { FeishuBotSectionView, FeishuBotSettings } from '../../../src/renderer/components/settings/FeishuBotSection';
import { useFeishuBot } from '../../../src/renderer/hooks/useFeishuBot';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { mountPage, subscription, forbid } from '../../ui-page/harness';

function ManualFeishuFixture() {
  const controller = useFeishuBot();
  return <FeishuBotSectionView expanded onToggle={() => {}} controller={controller} credentialEntry="form"
    routeSummary={null} defaultSettings={null} />;
}

void mountPage({
  route: '/settings?tab=im-bot',
  host: (ctx) => ({
    openExternal: async () => undefined,
    maker: {
      imDefaultSettingsGet: async () => ({
        agentKind: 'codex',
        agents: { codex: { model: 'gpt-example' } },
      }),
    },
    feishuBot: {
      getState: async () => ({
        status: ctx.data.status ?? 'error',
        error: ctx.data.error,
        appId: ctx.data.appId ?? 'cli_0123456789abcdef',
        appSecret: null,
        hasSecret: ctx.data.hasSecret ?? true,
        ownerOpenId: ctx.data.ownerOpenId ?? 'ou_example1234567890',
        lifecycleAnnouncement: false,
        service: ctx.data.service ?? 'feishu',
      }),
      reconnect: () => new Promise(() => {}),
      clear: forbid('feishuBot.clear'),
      onStatusChange: subscription('feishu-status'),
      onRegistrationStatus: subscription('feishu-registration'),
    },
  }),
  render: (ctx) => (
    <ConfirmDialogProvider>
      <div className="min-h-screen bg-[var(--surface)] p-4 text-[var(--text-primary)]">
        {ctx.data.manual ? <ManualFeishuFixture /> : <FeishuBotSettings />}
      </div>
    </ConfirmDialogProvider>
  ),
});

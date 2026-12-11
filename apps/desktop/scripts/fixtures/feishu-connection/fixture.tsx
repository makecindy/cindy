import { FeishuBotSettings } from '../../../src/renderer/components/settings/FeishuBotSection';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { mountPage, subscription, forbid } from '../../ui-page/harness';

void mountPage({
  route: '/settings?tab=im-bot',
  host: (ctx) => ({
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
        appId: ctx.data.appId ?? 'cli_example1234567890',
        appSecret: null,
        hasSecret: ctx.data.hasSecret ?? true,
        ownerOpenId: ctx.data.ownerOpenId ?? 'ou_example1234567890',
        lifecycleAnnouncement: false,
        service: 'feishu',
      }),
      reconnect: () => new Promise(() => {}),
      clear: forbid('feishuBot.clear'),
      onStatusChange: subscription('feishu-status'),
      onRegistrationStatus: subscription('feishu-registration'),
    },
  }),
  render: () => (
    <ConfirmDialogProvider>
      <div className="min-h-screen bg-[var(--surface)] p-4 text-[var(--text-primary)]">
        <FeishuBotSettings />
      </div>
    </ConfirmDialogProvider>
  ),
});

import { useCallback } from 'react';
import { UnavailableWorktreeProvider } from '../../../src/renderer/contexts/WorktreeContext';
import { BotGlanceTabBody } from '../../../src/renderer/features/right-sidebar/plugins/bot-glance/BotGlanceTabBody';
import { ToastContainer } from '../../../src/renderer/components/ui/toast';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { AppFrame, mountPage, subscription } from '../../ui-page/harness';

const now = new Date().toISOString();
const sessions = new Map<string, Session>(
  [['panel-archive', '整理项目反馈'], ['panel-confirm', '检查 Windows 验收包']].map(([id, title]) => [
    id, { id, title, agentKind: 'codex', status: 'active', createdAt: now, updatedAt: now, userSendAt: now,
      workingDir: '/workspace/Cindy' } as Session,
  ]),
);

function Panel() {
  const patchState = useCallback(() => {}, []);
  return (
    <AppFrame header={false}>
      <div className="ml-auto h-full w-[340px] border-l border-[var(--border-default)]">
        <UnavailableWorktreeProvider>
          <BotGlanceTabBody
            state={{ botId: 'cindy-default', botName: 'Cindy', templateId: 'cindy' }}
            ctx={{
              tabId: 'fixture-inbox', sessionId: 'root', workdir: '/workspace/Cindy',
              remoteHostId: null, deviceLinkDeviceId: null, patchState,
              onVisibilityChange: () => {}, setCloseInterceptor: () => () => {},
            }}
          />
        </UnavailableWorktreeProvider>
      </div>
      <ToastContainer />
    </AppFrame>
  );
}

void mountPage({
  route: '/bots/cindy-default',
  host: {
    binding: { resolveSession: async () => ({ attached: false }) },
    worktreeRemovalPreview: async () => ({ hasWorktree: false }),
    maker: {
      closeSession: async () => undefined,
      listBotGroups: async () => ({ ok: true, groups: [] }),
      onBotGroupChanged: subscription('groups'),
      schedule: { list: async () => [] },
    },
    localDb: {
      sessions: {
        list: async (_limit: number, status?: string) =>
          [...sessions.values()].filter(session => !status || status === 'all' || session.status === status),
        get: async (id: string) => sessions.get(id),
        update: async (id: string, patch: Partial<Session>) => {
          const session = sessions.get(id);
          if (!session) throw new Error('Fixture task not found');
          const next = { ...session, ...patch, archivedAt: patch.status === 'archived' ? now : null };
          sessions.set(id, next);
          return next;
        },
      },
    },
  },
  render: () => <Panel />,
});

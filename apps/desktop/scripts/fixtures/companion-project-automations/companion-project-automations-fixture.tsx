import { useRef } from 'react';
import { AppFrame, forbid, mountPage, subscription } from '../../ui-page/harness';
import { BotHomeComputerSetting } from '../../../src/renderer/features/bots/BotHomeComputerSetting';
import { RemoteBotSettings } from '../../../src/renderer/features/bots/RemoteBotSettings';
import i18n from '../../../src/renderer/i18n';
import { REMOTE_RESOURCE_GET_CHANNEL } from '@cindy/device-link';

const cloud = { deviceId: 'cloud-device-000000000000000000000001', name: 'Cloud Cindy', online: true };
const buddy = { id: 'fixture-buddy', name: 'Mia' };
const remote = {
  ...buddy, deviceId: cloud.deviceId, deviceName: cloud.name, online: true, avatar: '🦉',
  avatarColor: 'violet', description: '', preview: '', activityAt: 0, sessionId: 'fixture-main-task',
};

function ProjectSettings() {
  const beforeCloseRef = useRef<(() => Promise<boolean>) | null>(null);
  return <RemoteBotSettings bot={remote} beforeCloseRef={beforeCloseRef} onDeleted={() => {}} />;
}

void mountPage({
  route: '/bots/fixture-buddy',
  host: ctx => ({
    maker: {
      getCompanionCloudState: async () => ({
        enabled: ctx.case !== 'plans', selfDeviceId: 'fixture-desktop', humanActorId: 'fixture-account',
        demotedBotIds: [], actors: [{ id: 'fixture-actor', externalId: buddy.id, name: buddy.name, homeDeviceId: 'fixture-desktop' }],
      }),
      getCompanionHomeChoices: async () => ({
        homeDeviceId: 'fixture-desktop', mode: 'local', targets: [
          ctx.case === 'default' ? { ...cloud, projectAutomationNotice: true } : cloud,
        ],
      }),
      switchCompanionHome: forbid('maker.switchCompanionHome'),
    },
    deviceLink: {
      onRemotePush: subscription('remotePush'),
      async invoke(_device: string, channel: string) {
        if (channel !== REMOTE_RESOURCE_GET_CHANNEL) throw new Error('Unexpected settings action');
        const t = i18n.t.bind(i18n);
        const status = t('scheduler.presentation.status.active');
        const issue = t('logic.errors.scheduleRemoteAgentLocationUnsupported');
        const skipped = t('bots.cloud.projectSchedules.skipped', { count: 1 });
        return {
          ref: { collectionId: 'teammates', kind: 'bot', id: buddy.id },
          revision: 'fixture-revision',
          display: { title: buddy.name },
          blocks: [{
            id: 'project-automations',
            primitive: 'markdown',
            title: t('bots.cloud.projectSchedules.title'),
            fallbackMarkdown: [
              t('bots.cloud.projectDesktopNotificationUnavailable'), skipped + '\n' + issue,
              `• Daily reading notes · ${status}`,
            ].join('\n\n'),
          }],
        };
      },
    },
  }),
  render: ctx => (
    <AppFrame header={false}>
      {ctx.case !== 'plans' ? <BotHomeComputerSetting bot={buddy} /> : <ProjectSettings />}
    </AppFrame>
  ),
});

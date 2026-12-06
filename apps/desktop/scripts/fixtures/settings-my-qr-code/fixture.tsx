import { encodeQrLoginUrl } from '@cindy/auth-client';
import { UserProfileCard } from '../../../src/renderer/components/settings/UserProfileCard';
import { forbid, mountPage, subscription } from '../../ui-page/harness';

/** 示例登录码：内容不可用于登录，只用来渲染二维码。 */
const payload = encodeQrLoginUrl('https://cindy.example/download/', {
  kind: 'handoff',
  region: 'global',
  id: 'fixture-handoff-0001',
  scanToken: 'fixture-scan-token-00000000000001',
  deviceName: 'MacBook Pro',
  platform: 'darwin',
});

void mountPage({
  route: '/settings?tab=general',
  host: () => ({
    clientEndpoints: { websiteUrl: 'https://cindy.example' },
    openExternal: forbid('openExternal'),
    authGetContactChangeAvailability: async () => ({ available: true, type: 'phone' }),
    deviceLink: {
      getState: async () => ({
        remoteControlEnabled: true,
        keepAwake: false,
        linkStatus: 'online',
        connectionIssue: null,
        standby: false,
        controlledBy: [],
        revokedControllers: [],
        disabledControlDeviceIds: [],
        unresponsiveDeviceIds: [],
      }),
      listDevices: async () => ({
        devices: [
          {
            deviceId: 'desktop-device-1', name: 'MacBook Pro', platform: 'darwin', appVersion: '1.0.0',
            lastSeenAt: null, online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: true,
          },
        ],
      }),
      onPresenceChanged: subscription('presenceChanged'),
      onStatusChanged: subscription('statusChanged'),
      onConnectionIssue: subscription('connectionIssue'),
    },
    authQrHandoffCreate: async () => ({
      success: true,
      handoffId: 'fixture-handoff-0001',
      payload,
      expiresAt: new Date(Date.now() + 110_000).toISOString(),
    }),
    authQrHandoffState: async () => ({
      success: true,
      status: 'pending',
      expiresAt: new Date(Date.now() + 110_000).toISOString(),
    }),
    // 允许 / 拒绝会改变登录态，截图场景不点。
    authQrHandoffDecide: forbid('authQrHandoffDecide'),
  }),
  render: () => (
    <div style={{ padding: 32, maxWidth: 920 }}>
      <UserProfileCard />
    </div>
  ),
});

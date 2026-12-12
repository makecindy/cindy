import { Route, Routes } from 'react-router-dom';
import { AppFrame, forbid, mountPage, subscription } from '../../ui-page/harness';
import { RemoteBotSessionView } from '../../../src/renderer/features/bots/RemoteBotSessionView';

void mountPage({
  route: '/bots/remote/home/writer',
  host: (ctx) => ({
    selfHostedRelay: {
      command: async () => ({ state: {
        agentNetEnabled: !ctx.data.unreadable,
        agentNetLocalCredentialsUnreadable: ctx.data.unreadable ? { identity: true, sharingVault: false } : undefined,
      } }),
      onChanged: subscription('selfHostedRelayChanged'),
    },
    deviceLink: {
      getState: async () => ({ linkStatus: ctx.data.reachable ? 'online' : 'connecting' }),
      listDevices: () => ctx.data.reachable ? Promise.resolve({ devices: [{
        deviceId: 'home', name: 'Home iMac', platform: 'darwin', isSelf: false,
        online: true, controlEnabled: true, remoteControlEnabled: true,
      }] }) : new Promise(() => undefined),
      onStatusChanged: subscription('deviceLinkStatus'),
      onPresenceChanged: subscription('deviceLinkPresence'),
      onControlTargetChanged: subscription('deviceLinkControlTarget'),
      onDeviceDirectoryInvalidated: subscription('deviceLinkDirectoryInvalidated'),
      invoke: forbid('deviceLink.invoke'),
    },
  }),
  render: () => (
    <AppFrame>
      <Routes>
        <Route path="/bots/remote/:deviceId/:botId" element={<RemoteBotSessionView />} />
      </Routes>
    </AppFrame>
  ),
});

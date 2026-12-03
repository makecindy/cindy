import { AppFrame, forbid, mountPage, subscription } from '../../ui-page/harness';
import { useLocation } from 'react-router-dom';
import { BotSessionContentHeaderRegistration } from '../../../src/renderer/features/bots/BotSessionContentHeader';

// Roster, device list and delegation hooks are replaced at build time (ui-page.mjs `stubs`); the
// header, 近况 popover, menus, toast, theme and translations are the production implementations.

function RouteProbe() {
  const location = useLocation();
  return <output hidden data-ui-page-control data-testid="header-route">{location.search}</output>;
}

mountPage({
  route: '/bots/cindy-default',
  host: () => ({
    maker: {
      onBotWorkbenchChanged: subscription('workbench'),
      listBotGroups: async () => ({ ok: true, groups: [{ id: 'header-group', name: 'UI 验证群', serverBacked: true, members: [] }] }),
      onBotGroupChanged: subscription('botGroupChanged'),
      chatServer: {
        ownedBots: async () => ({ ok: true, bots: [{ actorId: 'header-actor', botId: 'cindy-default', name: 'Cindy' }] }),
        manage: () => new Promise(resolve => { Object.assign(window, { __finishHeaderJoin: () => resolve({ ok: true }) }); }),
      },
    },
    deviceLink: { invoke: forbid('deviceLink.invoke'), onRemotePush: subscription('remote') },
    openPath: forbid('openPath'),
  }),
  render: (ctx) => (
    <AppFrame>
      <BotSessionContentHeaderRegistration
        bot={ctx.case === 'new'
          ? { id: 'bot-new', name: '葫芦', sessionId: 'chat-new', canonicalChat: true }
          : { id: 'cindy-default', name: 'Cindy', avatar: 'cindy://avatar/preset/cindy', templateId: 'cindy',
            sessionId: ctx.case === 'header-no-session' ? null : 'chat-1', canonicalChat: true,
            ...(ctx.case === 'header-remote' ? { deviceId: 'mini', deviceName: 'Mac-mini' } : {}) }}
      />
      <RouteProbe />
      <div className="min-h-0 flex-1 p-6" data-ui-page-subject />
    </AppFrame>
  ),
});

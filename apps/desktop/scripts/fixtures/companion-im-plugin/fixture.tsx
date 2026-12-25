import { BotChannelsPage } from '../../../src/renderer/features/bots/BotChannelsPage';
import type { BotProfile } from '../../../src/renderer/features/bots/botStore';
import type { BotImPluginBindInput, BotImPluginConnectionView } from '../../../src/shared/botImConnection';
import { forbid, mountPage, subscription } from '../../ui-page/harness';

const bot = { id: 'fixture-buddy', name: 'Mia', status: 'active' } as BotProfile;
const pluginId = '_ns__local__acme-chat';
const plugin = {
  instanceKey: pluginId,
  enabled: true,
  manifest: {
    id: 'acme-chat', name: 'Acme Adapter', imEntrance: true,
    imEntranceMetadata: { name: 'Acme Chat' }, agent: { tasks: true, targets: true },
  },
};
const connection: BotImPluginConnectionView = {
  id: '111111111111', botId: bot.id, pluginId, name: 'Acme Chat',
  availability: 'enabled', status: { kind: 'connected' },
};

mountPage({
  route: '/bots/fixture-buddy?settings=1&settingsPage=channels',
  host: (ctx) => {
    const availability = ctx.data.availability === 'uninstalled' ? 'uninstalled'
      : ctx.data.availability === 'disabled' ? 'disabled' : 'enabled';
    let bound = ctx.data.bound === true;
    let ownerSenderId = ctx.data.edit ? 'sender-42' : undefined;
    let ownerRouteKey = ctx.data.edit ? 'account:direct:42' : undefined;
    const list = () => ({
      connections: [],
      pluginConnections: bound ? [{ ...connection, availability, ownerSenderId, ownerRouteKey }] : [],
    });
    return {
      ghosts: {
        listSync: () => ({ ghosts: availability === 'uninstalled' ? [] : [{ ...plugin, enabled: availability === 'enabled' }] }),
        onChanged: subscription('ghosts'),
      },
      botImConnection: {
        list: async () => list(),
        onChanged: subscription('connections'),
        bindPlugin: async (request: BotImPluginBindInput) => {
          if (request.pluginId !== pluginId || request.botId !== bot.id || request.channel !== 'plugin'
            || request.connectionId !== (bound ? connection.id : undefined)) {
            throw new Error('Unexpected fixture bind input');
          }
          bound = true;
          ownerSenderId = request.ownerSenderId;
          ownerRouteKey = request.ownerRouteKey;
          return list();
        },
        remove: ctx.data.unbind ? async ({ id }: { id: string }) => {
          if (!bound || id !== connection.id) throw new Error('Unexpected fixture remove input');
          bound = false;
          return { ...list(), archivedSessionIds: [] };
        } : forbid('botImConnection.remove'),
        listLanes: async () => ({
          connectionId: connection.id,
          lanes: [{
            sessionId: 'fixture-room', kind: 'group', chatId: 'room-42', threadId: null,
            name: 'Design room', state: 'idle', lastActivityAt: null, contextMessageCount: 0,
          }],
        }),
        resetLane: forbid('botImConnection.resetLane'),
        archiveLane: forbid('botImConnection.archiveLane'),
      },
    };
  },
  render: () => <div className="mx-auto max-w-xl p-4"><BotChannelsPage bot={bot} /></div>,
});

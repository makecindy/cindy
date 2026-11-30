import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

export async function createDiscordPlatformFixture() {
  const token = 'synthetic-discord-bot-canary.0000.connection';
  const rejectedToken = 'synthetic-discord-rejected-canary.0000.connection';
  const bot = { id: '222222222222222222', username: 'Fixture Bot', discriminator: '0000', bot: true, avatar: null };
  const owner = { id: '111111111111111111', username: 'Fixture Owner', discriminator: '0000', avatar: null };
  const dm = { id: '333333333333333333', type: 1, recipients: [owner] };
  const guildId = '666666666666666666';
  const allowed = { id: '777777777777777777', guild_id: guildId, type: 0, name: 'allowed-' + token, position: 0, permission_overwrites: [] };
  const blocked = { ...allowed, id: '888888888888888888', name: 'blocked', position: 1 };
  const channels = new Map([dm, allowed, blocked].map(channel => [channel.id, channel]));
  const member = { roles: [], joined_at: '2026-01-01T00:00:00.000Z', mute: false, deaf: false, flags: 0 };
  const sockets = new Map();
  const posted = new Map();
  const terminal = [];
  const unexpected = [];
  let opens = 0;
  let nextId = 444444444444444444n;

  function message(id, author, content, channel = dm, mentioned = false) {
    return {
      id, channel_id: channel.id, channel_type: channel.type, author, content, timestamp: new Date().toISOString(),
      ...(channel.guild_id ? { guild_id: channel.guild_id, member } : {}),
      edited_timestamp: null, type: 0, flags: 0, pinned: false, tts: false, mention_everyone: false,
      mentions: mentioned ? [bot] : [], mention_roles: [], attachments: [], embeds: [], components: [],
    };
  }

  const rest = createServer(async (req, res) => {
    const endpoint = new URL(req.url, 'http://127.0.0.1').pathname.replace(/^\/api\/v10/, '');
    const channel = channels.get(endpoint.split('/')[2]);
    let body;
    if (req.headers.authorization !== 'Bot ' + token) {
      res.statusCode = 401;
      body = { message: `Unauthorized ${rejectedToken}`, code: 0 };
    } else if (endpoint === '/gateway/bot') {
      body = {
        url: gatewayUrl, shards: 1,
        session_start_limit: { total: 1000, remaining: 999, reset_after: 86_400_000, max_concurrency: 1 },
      };
    } else if (endpoint === '/users/@me/channels') {
      body = dm;
    } else if (channel && endpoint === '/channels/' + channel.id) {
      body = channel;
    } else if (endpoint === '/users/' + owner.id) {
      body = owner;
    } else if (channel && endpoint === '/channels/' + channel.id + '/messages') {
      if (req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const post = JSON.parse(raw);
        if (post.enforce_nonce) terminal.push(post.content);
        body = message(String(nextId++), bot, post.content ?? '', channel);
        posted.set(body.id, body);
      } else {
        body = [];
      }
    } else if (channel && endpoint.startsWith('/channels/' + channel.id + '/messages/')) {
      if (req.method === 'DELETE' || req.method === 'PUT') { res.writeHead(204).end(); return; }
      const id = endpoint.split('/')[4];
      body = posted.get(id) ?? message(id, owner, 'Fixture input', channel);
    } else {
      unexpected.push({ method: req.method, endpoint });
      res.statusCode = 404;
      body = { message: 'Unknown fixture endpoint', code: 0 };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  });
  const gateway = new WebSocketServer({ server: rest, path: '/gateway' });
  rest.listen(0, '127.0.0.1');
  await once(rest, 'listening');
  const address = '127.0.0.1:' + rest.address().port;
  const gatewayUrl = 'ws://' + address + '/gateway';

  gateway.on('connection', socket => {
    let serial = 0;
    socket.once('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
    socket.on('message', raw => {
      const frame = JSON.parse(raw);
      if (frame.op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
      if (frame.op !== 2) return;
      assert.equal(frame.d.token === token, true, 'fixture accepts only its synthetic credential');
      opens++;
      const dispatch = (t, d) => socket.send(JSON.stringify({ op: 0, t, s: ++serial, d }));
      sockets.set(socket, dispatch);
      dispatch('READY', { v: 10, session_id: 'fixture-' + opens, resume_gateway_url: gatewayUrl,
        application: { id: bot.id, flags: 0 }, user: bot, guilds: [{ id: guildId, unavailable: true }] });
      dispatch('GUILD_CREATE', { id: guildId, name: 'Fixture Guild', unavailable: false, owner_id: owner.id,
        roles: [{ id: guildId, name: '@everyone', permissions: '8', position: 0 }],
        members: [{ ...member, user: bot }], channels: [allowed, blocked] });
      dispatch('CHANNEL_CREATE', dm);
    });
  });

  return {
    token, rejectedToken, ownerUserId: owner.id, appId: bot.id,
    guildId, allowedChannelId: allowed.id, blockedChannelId: blocked.id,
    terminal, unexpected,
    get opens() { return opens; },
    get connected() { return sockets.size; },
    push(text, user = owner) {
      const nativeId = String(nextId++);
      for (const dispatch of sockets.values()) dispatch('MESSAGE_CREATE', message(nativeId, user, text));
      return nativeId;
    },
    mention(channelId, text) {
      const channel = channels.get(channelId);
      const input = message(String(nextId++), owner, `<@${bot.id}> ${text}`, channel, true);
      for (const dispatch of sockets.values()) dispatch('MESSAGE_CREATE', input);
    },
    makeRequest(url, init) {
      const target = new URL(url);
      assert.equal(target.origin, 'https://discord.com');
      return fetch('http://' + address + target.pathname + target.search, {
        method: init.method, headers: init.headers, body: init.body,
        signal: init.signal ?? AbortSignal.timeout(3000), redirect: 'error',
      });
    },
    async close() {
      for (const socket of gateway.clients) socket.terminate();
      await new Promise(resolve => gateway.close(resolve));
      rest.closeAllConnections();
      await new Promise(resolve => rest.close(resolve));
    },
  };
}

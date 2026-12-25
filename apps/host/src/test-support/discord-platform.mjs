import assert from 'node:assert/strict';
import dns from 'node:dns';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { connect } from 'node:net';
import tls from 'node:tls';
import { WebSocketServer } from 'ws';
import { createLoopbackCertificate } from '../../../../packages/anthropic-compat-proxy/src/test-loopback-server.ts';

const initialHost = 'discord-gateway-fixture.invalid';
const resumeHost = 'discord-resume-fixture.invalid';
const gatewayHosts = [initialHost, resumeHost];

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function stop(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function startConnectProxy(t, targetPort, allowedTargets) {
  const connects = [];
  const tunnels = new Set();
  const proxy = createServer();
  let refusal;
  const proxyUser = 'synthetic-discord-proxy-user';
  const proxyPassword = 'synthetic-discord-proxy-password';
  const encodedCredentials = Buffer.from(`${proxyUser}:${proxyPassword}`).toString('base64');
  proxy.on('connect', (request, client, head) => {
    connects.push(request.url);
    if (request.headers['proxy-authorization'] !== `Basic ${encodedCredentials}`) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="fixture"\r\n\r\n');
      return;
    }
    if (!allowedTargets.includes(request.url)) { client.destroy(); return; }
    if (refusal) { client.end(`HTTP/1.1 ${refusal} Fixture Refusal\r\n\r\n`); return; }
    const upstream = connect(targetPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    tunnels.add(client);
    client.once('close', () => { tunnels.delete(client); upstream.destroy(); });
    client.once('error', () => upstream.destroy());
    upstream.once('error', () => client.destroy());
  });
  const proxyPort = await listen(proxy);

  const keys = ['HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'];
  const saved = new Map(keys.map(key => [key, process.env[key]]));
  const useDirect = () => keys.forEach(key => delete process.env[key]);
  t.after(() => {
    useDirect();
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  });
  useDirect();
  process.env.HTTPS_PROXY = `http://${proxyUser}:${proxyPassword}@127.0.0.1:${proxyPort}`;

  return {
    connects, useDirect, canaries: [proxyUser, proxyPassword, encodedCredentials],
    refuse(status) {
      refusal = status;
      for (const client of tunnels) client.destroy();
    },
    close() {
      for (const client of tunnels) client.destroy();
      return stop(proxy);
    },
  };
}

async function startGatewayProxy(t, acceptUpgrade) {
  const certificate = await createLoopbackCertificate(gatewayHosts);
  const target = createTlsServer(certificate);
  target.on('upgrade', acceptUpgrade);
  const targetPort = await listen(target);
  const initial = `${initialHost}:${targetPort}`;
  const resume = `${resumeHost}:${targetPort}`;
  const proxy = await startConnectProxy(t, targetPort, [initial, resume]);
  const directLookups = [];
  const dial = tls.connect;
  t.mock.method(tls, 'connect', (...args) => {
    const [options] = args;
    if (gatewayHosts.includes(options?.servername)) args[0] = { ...options, ca: certificate.cert };
    return dial(...args);
  });
  const lookup = dns.lookup;
  t.mock.method(dns, 'lookup', (host, options, callback) => {
    if (!gatewayHosts.includes(host)) return lookup(host, options, callback);
    directLookups.push(host);
    queueMicrotask(() => options.all
      ? callback(null, [{ address: '127.0.0.1', family: 4 }])
      : callback(null, '127.0.0.1', 4));
  });

  return {
    ...proxy, initial, resume, directLookups,
    async close() {
      await Promise.all([proxy.close(), stop(target)]);
    },
  };
}

export async function createDiscordPlatformFixture({ additionalToken, beforeReady } = {}) {
  const token = 'synthetic-discord-bot-canary.0000.connection';
  const rejectedToken = 'synthetic-discord-rejected-canary.0000.connection';
  const accepts = value => value === token || value === additionalToken && Boolean(additionalToken);
  const identifiedTokens = [];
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
  const history = new Map();
  const terminal = [];
  const restRequests = [];
  const unexpected = [];
  let opens = 0;
  let resumes = 0;
  let proxy;
  let restProxy;
  let nextGuildCreate;
  let messagePostStatus;
  let previousSerial = 0;
  let nextId = 444444444444444444n;

  function message(id, author, content, channel = dm, mentioned = false) {
    return {
      id, channel_id: channel.id, channel_type: channel.type, author, content, timestamp: new Date().toISOString(),
      ...(channel.guild_id ? { guild_id: channel.guild_id, member } : {}),
      edited_timestamp: null, type: 0, flags: 0, pinned: false, tts: false, mention_everyone: false,
      mentions: mentioned ? [bot] : [], mention_roles: [], attachments: [], embeds: [], components: [],
    };
  }

  const handleRest = async (req, res) => {
    const endpoint = new URL(req.url, 'http://127.0.0.1').pathname.replace(/^\/api\/v10/, '');
    restRequests.push({ method: req.method, endpoint });
    const channel = channels.get(endpoint.split('/')[2]);
    let body;
    if (!accepts(req.headers.authorization?.slice(4))) {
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
        if (messagePostStatus === 302) {
          res.writeHead(302, { location: '/api/v10/fixture-redirect-target' }).end();
          return;
        }
        if (messagePostStatus === 400) {
          res.writeHead(400, { 'content-type': 'application/json' })
            .end(JSON.stringify({ message: `Invalid fixture message ${rejectedToken}`, code: 50035 }));
          return;
        }
        if (post.enforce_nonce) terminal.push(post.content);
        body = message(String(nextId++), bot, post.content ?? '', channel);
        posted.set(body.id, body);
      } else {
        body = history.get(channel.id) ?? [];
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
  };
  const rest = createServer(handleRest);
  const gateway = new WebSocketServer({ noServer: true, path: '/gateway' });
  const acceptUpgrade = (req, socket, head) => gateway.handleUpgrade(req, socket, head,
    connection => gateway.emit('connection', connection));
  rest.on('upgrade', acceptUpgrade);
  const address = '127.0.0.1:' + await listen(rest);
  const directUrl = 'ws://' + address + '/gateway';
  let gatewayUrl = directUrl;
  let resumeUrl = directUrl;

  gateway.on('connection', socket => {
    const dispatch = (t, d) => socket.send(JSON.stringify({ op: 0, t, s: ++previousSerial, d }));
    socket.once('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }));
    socket.on('message', async raw => {
      const frame = JSON.parse(raw);
      if (frame.op === 1) socket.send(JSON.stringify({ op: 11, d: null }));
      if (frame.op !== 2 && frame.op !== 6) return;
      assert.ok(accepts(frame.d.token), 'fixture accepts only its synthetic credentials');
      sockets.set(socket, dispatch);
      if (frame.op === 6) {
        assert.equal(frame.d.session_id, 'fixture-' + opens);
        resumes++;
        dispatch('RESUMED', {});
        return;
      }
      if (beforeReady) {
        const closeCode = await beforeReady(frame.d.token);
        if (socket.readyState !== socket.OPEN) return;
        if (closeCode) { socket.close(closeCode); return; }
      }
      identifiedTokens.push(frame.d.token);
      opens++;
      dispatch('READY', { v: 10, session_id: 'fixture-' + opens, resume_gateway_url: resumeUrl,
        application: { id: bot.id, flags: 0 }, user: bot, guilds: [{ id: guildId, unavailable: true }] });
      const pendingGuild = nextGuildCreate;
      nextGuildCreate = undefined;
      if (pendingGuild) await pendingGuild;
      dispatch('GUILD_CREATE', { id: guildId, name: 'Fixture Guild', unavailable: false, owner_id: owner.id,
        roles: [{ id: guildId, name: '@everyone', permissions: '8', position: 0 }],
        members: [{ ...member, user: bot }], channels: [allowed, blocked] });
      dispatch('CHANNEL_CREATE', dm);
    });
  });

  return {
    token, rejectedToken, ownerUserId: owner.id, appId: bot.id,
    guildId, allowedChannelId: allowed.id, blockedChannelId: blocked.id,
    terminal, unexpected, restRequests, identifiedTokens,
    get opens() { return opens; },
    get resumes() { return resumes; },
    get connected() { return sockets.size; },
    dmTexts() { return [...posted.values()].filter(entry => entry.channel_id === dm.id).map(entry => entry.content); },
    setMessagePostStatus(status) { messagePostStatus = status; },
    async useProxiedGateway(t) {
      proxy = await startGatewayProxy(t, acceptUpgrade);
      gatewayUrl = 'wss://' + proxy.initial + '/gateway';
      resumeUrl = 'wss://' + proxy.resume + '/gateway';
      return proxy;
    },
    async useProxiedRest(t) {
      const hostname = 'discord.com';
      const certificate = await createLoopbackCertificate([hostname]);
      const target = createTlsServer(certificate, (req, res) => {
        res.setHeader('connection', 'close');
        return handleRest(req, res);
      });
      const port = await listen(target);
      const proxy = await startConnectProxy(t, port, [`${hostname}:443`]);
      const directDials = [];
      const dial = tls.connect;
      t.mock.method(tls, 'connect', (...args) => {
        const [options] = args;
        if (options?.servername === hostname) {
          args[0] = { ...options, ca: certificate.cert };
          if (!options.socket) {
            directDials.push(hostname);
            Object.assign(args[0], { host: '127.0.0.1', port });
          }
        }
        return dial(...args);
      });
      restProxy = { ...proxy, directDials, close: () => Promise.all([proxy.close(), stop(target)]) };
      return restProxy;
    },
    holdNextGuildCreate() {
      const gate = Promise.withResolvers();
      nextGuildCreate = gate.promise;
      return gate.resolve;
    },
    dropGateway() {
      for (const socket of sockets.keys()) socket.terminate();
    },
    push(text, user = owner) {
      const nativeId = String(nextId++);
      for (const dispatch of sockets.values()) dispatch('MESSAGE_CREATE', message(nativeId, user, text));
      return nativeId;
    },
    addHistoryMessage(channelId, text, attachments) {
      const channel = channels.get(channelId);
      const entry = { ...message(String(nextId++), owner, text, channel), attachments };
      history.set(channelId, [entry, ...(history.get(channelId) ?? [])]);
    },
    mention(channelId, text, user = owner) {
      const channel = channels.get(channelId);
      const input = message(String(nextId++), user, `<@${bot.id}> ${text}`, channel, true);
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
      await Promise.all([stop(rest), proxy?.close(), restProxy?.close()]);
    },
  };
}

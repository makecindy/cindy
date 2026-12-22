import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AgentNetSocket } from '@cindy/agent-net';
import { approveJoin, createJoinRequest, createPrivateNetwork, generateIdentity, startAgentNetRelay } from '@cindy/agent-net-relay';
import { AgentNetClient, submitJoin } from '@cindy/agent-net-relay/client';
import { DeviceLinkClient, PROTOCOL_VERSION, REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { expect, it, vi } from 'vitest';
import { createRecoveryStore, grantPath, turnAuthorizationId, turnMarkerPath } from '../credentials/recovery.js';
import { RemoteDaemonServer } from '../edge/daemonServer.js';
import { RemoteDaemonEdgeManager } from '../edge/edgeManager.js';

it('discovers the desktop and opens a fresh encrypted link from stored device keys without Cindy or an account token', async () => {
  const profile = await mkdtemp(path.join(tmpdir(), 'desktop-network-'));
  const root = path.join(profile, 'remote-desktop-service');
  const host = generateIdentity('test-host');
  const viewer = generateIdentity('test-phone');
  const { root: issuer, bootstrap } = createPrivateNetwork('test network', host);
  const relay = await startAgentNetRelay({ dataDir: path.join(profile, 'relay'), bootstrap, udpPort: 0 });
  let phone: DeviceLinkClient | undefined;
  let server: RemoteDaemonServer | undefined;
  try {
    const authority = new AgentNetClient(relay.url, host, bootstrap.ownerCertificate, bootstrap.rootPublicKey);
    const { joinCode } = await authority.request<{ joinCode: string }>('POST', '/join-codes');
    const secret = randomUUID();
    const join = createJoinRequest(viewer, bootstrap.networkId, joinCode, 'Phone', secret);
    await submitJoin(relay.url, join);
    const certificate = approveJoin(issuer, join, secret, bootstrap.ownerCertificate.subject);
    await authority.request('POST', '/join-requests/' + join.requestId + '/approve', { certificate });
    const viewerClient = new AgentNetClient(relay.url, viewer, certificate, bootstrap.rootPublicKey);
    const module = await WebAssembly.compile(await readFile(new URL('../../../../packages/agent-net-core/prebuilt/core.wasm', import.meta.url)));
    const openSocket = (client: AgentNetClient) => AgentNetSocket.open({
      client, module, userId: certificate.subject, udp: false, lanDiscovery: false,
      bindAddress: '127.0.0.1', stunServers: ['127.0.0.1:' + relay.udpAddress!.port],
    });
    const key = randomBytes(32);
    const grant = { id: randomUUID(), scope: 'a'.repeat(64), installDir: profile, serviceName: 'cindy' };
    const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
    await mkdir(path.dirname(grantPath(root)), { recursive: true });
    await writeFile(grantPath(root), JSON.stringify(grant));
    await writeFile(path.join(profile, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));
    await writeFile(path.join(profile, 'device-link-settings.json'), JSON.stringify(settings));
    const credentials = () => createRecoveryStore(root, grant, async () => key);
    const desktopTurn = { baseUrl: 'https://relay.invalid', grantId: randomBytes(32).toString('base64url'), expiresAt: Date.now() + 3600000 };
    const marker = turnMarkerPath(root, desktopTurn.baseUrl, bootstrap.ownerCertificate.subject, host.deviceId);
    await writeFile(marker, turnAuthorizationId(grant.id, []));
    await credentials().write({
      mode: 'agent-net', deviceName: 'Desktop', certificate: bootstrap.ownerCertificate,
      desktopTurn,
      rootPublicKey: bootstrap.rootPublicKey, relayUrl: relay.url,
      signingPrivateKey: host.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      transportPrivateKey: host.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      fallbackWsUrl: 'ws://127.0.0.1:1/api/device-link/ws', fallbackAuthorizationScheme: 'Bearer',
    });
    expect(await credentials().read()).toMatchObject({ desktopTurn });
    await writeFile(path.join(profile, 'device-link-settings.json'), JSON.stringify({ ...settings, revokedControllers: ['another-phone'] }));
    expect(await credentials().read()).not.toHaveProperty('desktopTurn');
    await writeFile(marker, 'revoking');
    await writeFile(path.join(profile, 'device-link-settings.json'), JSON.stringify(settings));
    expect(await credentials().read()).not.toHaveProperty('desktopTurn');
    server = new RemoteDaemonServer({
      rootDir: root, initialSettings: settings,
      adapter: { platform: 'darwin', canControl: async () => true,
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }] },
    });
    const edge = new RemoteDaemonEdgeManager({ daemon: server, credentialStore: credentials(), openAgentNetSocket: openSocket });
    server.attachEdgeManager(edge);
    await server.start();
    expect(await edge.startFromEnvOrStore()).toBe(true);
    await vi.waitFor(() => expect(server!.getStatus().deviceLinkConnected).toBe(true), { timeout: 6000 });
    phone = new DeviceLinkClient({
      getWsUrl: () => 'ws://local.invalid', getToken: async () => 'local',
      getHello: () => ({ deviceName: 'Phone', platform: 'ios', appVersion: 'test', remoteControlEnabled: false, busy: false }),
      createWebSocket: () => openSocket(viewerClient),
    });
    let visible = false;
    phone.onPresenceChanged(snapshot => {
      if (snapshot.deviceId === host.deviceId) visible = Boolean(snapshot.online && snapshot.remoteDesktopEnabled);
    });
    phone.start();
    await phone.waitUntilOnline(5000);
    await vi.waitFor(() => expect(visible).toBe(true), { timeout: 6000 });
    await phone.openLink(host.deviceId, { controllerName: 'Phone', protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    const query = () => phone!.invoke(host.deviceId, { channel: REMOTE_DESKTOP_CHANNEL, args: [{ op: 'capabilities' }] }, 4000);
    expect(await query()).toMatchObject({ ok: true, result: { enabled: true, canControl: true } });
    server.updateSettings({ revokedControllers: [viewer.deviceId] });
    await expect(query().then(answer => answer.ok, () => false)).resolves.toBe(false);
  } finally {
    phone?.stop();
    await server?.close();
    await relay.close();
    await rm(profile, { recursive: true, force: true });
  }
}, 25000);

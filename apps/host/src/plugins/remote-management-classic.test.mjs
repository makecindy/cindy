import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import WebSocket from 'ws';
import {
  buildPeerAttachmentRef, DeviceLinkClient, PLUGIN_COLLECTION, PROTOCOL_VERSION,
  REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL, REMOTE_RESOURCE_PROTOCOL_VERSION,
} from '@cindy/device-link';
import { createHostDeviceLink } from '../device-link.ts';
import { createHostRemotePluginManagement } from './remote-management.ts';
import { createPeerAttachmentStore } from '../../../desktop/src/main/device-link/peerAttachmentStoreCore.ts';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.ts';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';

const clientOptions = { protocolVersion: REMOTE_RESOURCE_PROTOCOL_VERSION, primitives: ['plugin-capabilities'] };
async function until(read, ready = Boolean) {
  const deadline = Date.now() + 6_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await nextTurn();
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for plugin management receipt');
}

/**
 * Test value (engineering conventions §3.2): the production Host Device Link dispatcher
 * reaches its production plugin-management provider through the classic loopback relay.
 * The relay stamps src from its synthetic Bearer identity; request-body identity is ignored.
 * A real peer inbox binds an issued package ticket to that src. The signed Agent-Net test
 * covers certificate authentication, encrypted transport and Chromium delivery separately.
 * Regression input: another admitted controller submits the first controller's ticket,
 * then the issuing controller uses the same ticket; an unlinked or revoked peer invokes.
 * Tier: Host integration, with no browser, account service, or native Agent-Net socket.
 */
test('classic Host loopback admits plugin management and binds package tickets to transport identity', async t => {
  const cleanup = lifoCleanup(t);
  const profile = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-host-plugin-classic-')));
  cleanup.after(() => fs.rm(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'classic-plugin-owner' });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop', 'phone', 'unlinked'] });
  cleanup.after(() => relay.close());
  const inbox = createPeerAttachmentStore(() => ({ root: path.join(profile, 'package-inbox'), current: () => true }));
  let inspected = 0;
  const runtime = {
    assertPluginAvailable() {},
    captureManagementMutation: () => () => {},
    manager: {
      list: () => [],
      inspect: async () => { inspected++; throw Object.assign(new Error('Fixture package reached inspection'), { code: 'PACKAGE_INSPECTED' }); },
    },
    list: () => [],
    getGhost: () => undefined,
  };
  const management = createHostRemotePluginManagement({
    runtime,
    capture: () => () => true,
    captureLink: () => () => true,
    captureReceipt: () => () => true,
    takePackage: (peer, ref, destination, check) => inbox.takePeerAttachment(peer, ref, destination, check),
  });
  // Host's generic resource port accepts the same production provider as its runtime assembly.
  const host = createHostDeviceLink({
    profileDir: profile, version: 'test', worktree: createHostWorktreeLifecycle(profile),
    sessionInTurn: () => false, getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host', canRegister: () => true,
    createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    invoke: async () => ({ status: 200, body: {} }), subscribe: () => () => {},
    createRuntimeSession: async () => ({}), closeRuntimeSession: async () => {},
    disableShareAvailability: async () => {},
    companionEntry: { ...management.provider, dispose() { management.invalidate(); } },
  });
  cleanup.after(() => host.stop());
  await host.setEnabled(true);
  await until(() => host.state().status === 'online');
  await host.revoke('unlinked');

  async function controller(id, link = true) {
    const client = new DeviceLinkClient({
      getWsUrl: () => relay.url, getToken: async () => `synthetic-${id}`,
      getHello: () => ({ deviceName: id, platform: id, appVersion: 'test', remoteControlEnabled: false }),
      createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    });
    cleanup.after(() => client.stop());
    client.start();
    await client.waitUntilOnline(4_000);
    if (link) await client.openLink('host', { controllerName: id, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
    const invoke = (channel, arg) => client.invoke('host', { channel, args: [arg] });
    return {
      invoke,
      management: (action, input) => invoke(REMOTE_RESOURCE_INVOKE_CHANNEL, {
        collectionId: PLUGIN_COLLECTION, actionId: `management:${action}`, client: clientOptions, input,
        // This is deliberately false on phone: the Host must use relay-stamped src.
        src: 'desktop', controllerDeviceId: 'desktop',
      }),
    };
  }
  const desk = await controller('desktop');
  const phone = await controller('phone');
  const unlinked = await controller('unlinked', false);
  const manifest = await desk.invoke(REMOTE_RESOURCE_MANIFEST_CHANNEL, { client: clientOptions });
  assert.ok(manifest.ok && manifest.result.collections.some(c => c.id === PLUGIN_COLLECTION));
  const installed = await desk.management('snapshot', { read: 'installed' });
  assert.equal(installed.ok, true, JSON.stringify(installed.error));
  assert.deepEqual(installed.result.result.ghosts, []);
  const denied = await unlinked.management('snapshot', { read: 'installed' }).catch(() => ({ ok: false }));
  assert.equal(denied.ok, false, 'a connected device denied before link admission cannot read the collection');

  const bytes = Buffer.from('synthetic package bytes');
  const metadata = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), mimeType: 'application/octet-stream' };
  const { ticket } = await inbox.handlePeerAttachment('desktop', { op: 'begin', ...metadata });
  await inbox.handlePeerAttachment('desktop', { op: 'write', ticket, offset: 0, data: bytes.toString('base64') });
  await inbox.handlePeerAttachment('desktop', { op: 'finish', ticket });
  const attachment = buildPeerAttachmentRef({ ...metadata, ticket });
  async function fileReceipt(controller) {
    const operationId = randomUUID();
    const started = await controller.management('begin', { kind: 'install-file', operationId, attachment });
    assert.equal(started.ok, true, JSON.stringify(started.error));
    return until(async () => {
      const response = await controller.management('operation', { operationId });
      assert.equal(response.ok, true, JSON.stringify(response.error));
      return response.result.result;
    }, receipt => receipt.phase !== 'running');
  }
  const foreign = await fileReceipt(phone);
  assert.equal(foreign.phase, 'failed');
  assert.equal(foreign.errorCode, 'GHOST_FILE_INVALID');
  assert.equal(inspected, 0, 'a foreign controller cannot consume the ticket or inspect the package');
  const issued = await fileReceipt(desk);
  assert.equal(issued.errorCode, 'PACKAGE_INSPECTED', 'issuer reached the installer after consuming the ticket');
  assert.equal(inspected, 1);

  await host.revoke('phone');
  const revoked = await phone.management('snapshot', { read: 'installed' }).catch(() => ({ ok: false }));
  assert.equal(revoked.ok, false, 'Host-side revocation denies a formerly admitted controller');
  assert.equal((await desk.management('snapshot', { read: 'installed' })).ok, true);
});

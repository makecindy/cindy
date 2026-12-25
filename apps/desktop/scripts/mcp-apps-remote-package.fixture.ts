import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { app, BrowserWindow, net, protocol } from 'electron';
import { ViewPackageBlockQueue } from '@cindy/device-link';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { RelayFrameAuthenticator } from '@cindy/device-link';
import { createClient } from '../../../scripts/device-link/relayClientFixture.js';
import { setCurrentDbClient } from '../src/main/localDb/client/current.js';
import { RemoteMcpAppViews } from '../src/main/mcp-apps/remoteViews.js';
import { buildViewPackage } from '../src/main/mcp-apps/viewPackage.js';
import { mcpAppSchemePrivilege, registerMcpAppProtocol } from '../src/main/mcp-apps/sandboxProtocol.js';

const dir = process.env.CINDY_TEST_PACKAGE_DIR!;
const channel = 'maker:mcp-apps:v1';
const cap = 'view-package-v1';
const blockBytes = 64 * 1024;
const matrix = JSON.parse(process.env.CINDY_TEST_FRAME_AUTH!);
const hostId = matrix.host.deviceId as string;
const html = '<!doctype html><html><body>Package fixture</body></html>';
app.setPath('userData', path.join(dir, 'profile'));
protocol.registerSchemesAsPrivileged([mcpAppSchemePrivilege]);

function makePeer(role: 'host' | 'controller' | 'observer') {
  const identity = matrix[role];
  const auth = new RelayFrameAuthenticator({
    crypto: nodeRelayAuthCrypto, relayId: matrix.relayId, ownerPublicKey: matrix.ownerPublicKey,
    deviceId: identity.deviceId, seed: identity.seed,
  });
  auth.setCertificates(matrix.certs);
  return createClient(process.env.CINDY_TEST_RELAY_URL!, identity.deviceId, role === 'host', {
    authorizationScheme: 'CindyRelay',
    token: process.env['CINDY_TEST_' + role.toUpperCase() + '_TOKEN'],
    desktop: true,
    frameAuth: () => ({
      peerChallenge: { session: auth, state: id => auth.peerChallenge(id) },
      sign: frame => auth.sign(frame), verify: frame => auth.verify(frame) === 'ok',
    }),
  });
}

async function eventually<T>(callback: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let attempt = 0; attempt < 400; attempt++) {
    const result = await callback();
    if (result) return result;
    await sleep(25);
  }
  throw new Error('Timed out waiting for Electron or Device Link');
}

async function main() {
  const host = makePeer('host');
  const viewers = [makePeer('controller'), makePeer('observer')];
  const windows: BrowserWindow[] = [];
  try {
    const assets = path.join(dir, 'web');
    await mkdir(path.join(assets, 'data'), { recursive: true });
    await writeFile(path.join(assets, 'index.html'), html);
    await writeFile(path.join(assets, 'data', 'sample.json'), JSON.stringify({ value: 'first' }));
    await writeFile(path.join(assets, 'data', 'padding.png'), randomBytes(150 * 1024));
    const pack = () => buildViewPackage(dir, { assetRoot: 'web', file: 'web/index.html' }, html, () => {});
    let packed = await pack();
    let version = 'a'.repeat(64);
    let newHost = true;
    const denied = new Set<string>();
    const tickets = new Map<string, { peer: string; token: string; version: string }>();
    const reads = new Map<string, number>();
    const queue = new ViewPackageBlockQueue();
    const allowed = (peer: string, id: string, ticket: string) => {
      const entry = tickets.get(id);
      return !denied.has(peer) && !!entry && entry.peer === peer && entry.token === ticket && entry.version === version;
    };
    host.client.onFrame(frame => {
      if (!frame.src || !frame.id) return;
      const { src, id } = frame;
      if (frame.kind === 'link-open') {
        host.client.sendLinkAccept(src, id, { appVersion: 'fixture', allowlistHash: '', capabilities: newHost ? [cap] : [] });
        return;
      }
      if (frame.kind !== 'invoke') return;
      const input = (frame.payload as { args: [string, Record<string, unknown>] }).args[1];
      const send = (result: unknown) => host.client.sendInvokeResult(src, id, { ok: true, result });
      const fail = (message: string) => host.client.sendInvokeResult(src, id, { ok: false, error: { code: 'IPC_ERROR', message } });
      if (input.op === 'open') {
        if (denied.has(src)) return fail('ACCESS_REVOKED');
        if (input.clientId === 'single') {
          const viewId = randomUUID();
          tickets.set(viewId, { peer: src, token: '', version });
          send({ viewId, html: '<!doctype html><body>Single file</body>', csp: '', prefersBorder: false });
          return;
        }
        if (!newHost || input.viewPackage !== 1) return fail('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
        const viewId = randomUUID();
        const token = randomUUID();
        tickets.set(viewId, { peer: src, token, version });
        send({ viewId, html: '', csp: '', prefersBorder: false,
          viewPackage: { format: 'tar+gzip', ticket: token, entry: packed.entry,
            size: packed.bytes.length, sha256: packed.sha256, installSha256: version } });
      } else if (input.op === 'teardown') {
        tickets.delete(String(input.viewId));
        send({});
      } else if (input.op === 'package-read') {
        const current = () => allowed(src, String(input.viewId), String(input.ticket));
        void queue.enqueue({ peer: src, requestId: id, isCurrent: current,
          isPressured: () => host.client.hasBackgroundTransferPressure(src),
          run: async signal => {
            const offset = Number(input.offset);
            reads.set(src, (reads.get(src) ?? 0) + 1);
            host.client.sendInvokeResult(src, id, { ok: true, result: {
              offset, data: packed.bytes.subarray(offset, offset + blockBytes).toString('base64'),
            } }, { isAuthorized: current, revokedPayload: { ok: false, error: { code: 'IPC_ERROR', message: 'MCP_APP_VIEW_UNAVAILABLE' } } });
            while (!signal.aborted && host.client.hasPendingInvokeResult(src, id)) await sleep(4);
          },
        }).catch(() => fail('MCP_APP_VIEW_UNAVAILABLE'));
      } else if (input.op === 'package-ready') {
        if (!allowed(src, String(input.viewId), String(input.ticket))) return fail('MCP_APP_VIEW_UNAVAILABLE');
        send({ ok: true });
      } else if (input.op === 'poll') {
        if (tickets.get(String(input.viewId))?.version !== version) return fail('MCP_APP_SERVER_CHANGED');
        send([]);
      } else send({});
    });
    setCurrentDbClient({} as never, 'test-account');
    registerMcpAppProtocol();
    host.client.start();
    for (const viewer of viewers) viewer.client.start();
    await eventually(() => [host, ...viewers].every(peer => peer.client.getStatus() === 'online'));

    async function makeViewer(index: number, modern = true) {
      const { client } = viewers[index]!;
      const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
      windows.push(window);
      await window.loadFile(path.join(dir, 'host.html'));
      const caller = 'renderer:' + window.webContents.id;
      let epoch = 0;
      const listeners = new Set<() => void>();
      const close = () => { epoch++; for (const listener of listeners) listener(); };
      const offFrame = client.onFrame(frame => { if (frame.kind === 'link-close') close(); });
      window.on('closed', offFrame);
      const connect = () => client.openLink(hostId, { controllerName: 'Test Viewer', protocolVersion: 1, appVersion: 'fixture' });
      await connect();
      const remote = new RemoteMcpAppViews({
        owner: () => window, closeEpoch: () => epoch,
        viewPackages: modern ? { prepare: async () => client.hasPeerViewPackageSupport(hostId),
          readable: () => client.getStatus() === 'online' && client.hasPeerViewPackageSupport(hostId),
          onClose: (_peer, listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; } } : undefined,
        invoke: async (_peer, session, input, preSend, options) => {
          preSend();
          const result = await client.invoke(hostId, { channel, args: [session, input] }, options?.requestTimeoutMs,
            { ...options, preSend });
          if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
          return result.result;
        },
        openLink: async () => {},
      });
      return {
        window, client, connect,
        readCount: () => reads.get(client.getSelfDeviceId()!) ?? 0,
        open: (clientId = 'card') => remote.control(caller, hostId, 'task', { op: 'open', clientId }) as Promise<{ viewId: string }>,
        close: (viewId: string) => remote.control(caller, hostId, 'task', { op: 'teardown', viewId }),
        async frame(viewId: string, entry = '/__cindy/assets/index.html') {
          const root = window.webContents.mainFrame;
          await root.executeJavaScript(`{const frame=document.createElement('iframe');frame.src=${JSON.stringify('cindy-mcp-app://' + viewId + '/sandbox')};document.body.append(frame)}`);
          return eventually(() => root.framesInSubtree.find(frame => frame.url === 'cindy-mcp-app://' + viewId + '-view' + entry));
        },
      };
    }
    const first = await makeViewer(0);
    const second = await makeViewer(1);
    const url = (id: string) => 'cindy-mcp-app://' + id + '-view/__cindy/assets/data/sample.json';
    const read = (target: string) => `fetch(${JSON.stringify(target)}).then(async r=>r.ok?(await r.json()).value:'denied').catch(()=> 'denied')`;
    const expected = Math.ceil(packed.bytes.length / blockBytes);
    const [one, same, two] = await Promise.all([first.open(), first.open('other-card'), second.open()]);
    assert.equal(first.readCount(), expected);
    assert.equal(second.readCount(), expected);
    const [frame, secondCard] = await Promise.all([first.frame(one.viewId), first.frame(same.viewId)]);
    assert.equal(await frame.executeJavaScript(read(url(one.viewId))), 'first');
    const secondFrame = await second.frame(two.viewId);
    assert.equal(await secondFrame.executeJavaScript(read(url(two.viewId))), 'first');
    assert.equal(await frame.executeJavaScript(read(url(same.viewId))), 'denied');
    assert.equal(await secondCard.executeJavaScript(read(url(one.viewId))), 'denied');
    await frame.executeJavaScript("const child=document.createElement('iframe');child.srcdoc='<p>nested</p>';document.body.append(child);void 0;");
    const nested = await eventually(() => frame.frames.find(item => item.url === 'about:srcdoc'));
    assert.equal(await nested.executeJavaScript(read(url(one.viewId))), 'denied');

    await first.close(one.viewId);
    assert.equal((await net.fetch(url(one.viewId))).status, 404);
    const hot = await first.open();
    assert.equal(first.readCount(), expected);
    const hotFrame = await first.frame(hot.viewId);
    assert.equal(await hotFrame.executeJavaScript(read(url(hot.viewId))), 'first');
    await first.close(hot.viewId);

    const legacy = await makeViewer(1, false);
    for (const [viewer, hostSupportsPackages] of [[first, false], [legacy, true], [legacy, false]] as const) {
      newHost = hostSupportsPackages;
      await viewer.connect();
      await assert.rejects(viewer.open(), /MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY/);
      await assert.rejects(viewer.open(), /MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY/);
      assert.equal(viewer.readCount(), expected);
      const single = await viewer.open('single');
      const singleFrame = await viewer.frame(single.viewId, '/resource');
      assert.equal(await singleFrame.executeJavaScript('document.body.textContent'), 'Single file');
      assert.equal(await singleFrame.executeJavaScript(read(url(two.viewId))), 'denied');
      await viewer.close(single.viewId);
      assert.equal((await net.fetch('cindy-mcp-app://' + single.viewId + '-view/resource')).status, 404);
    }

    newHost = true;
    await first.connect();
    await writeFile(path.join(assets, 'data', 'sample.json'), JSON.stringify({ value: 'second' }));
    packed = await pack();
    version = 'b'.repeat(64);
    await eventually(async () => await secondFrame.executeJavaScript(read(url(two.viewId))) === 'denied');
    const update = await first.open();
    assert.equal(first.readCount(), expected + Math.ceil(packed.bytes.length / blockBytes));
    assert.equal(await (await first.frame(update.viewId)).executeJavaScript(read(url(update.viewId))), 'second');
    await first.close(update.viewId);
    const disconnected = await first.open();
    const disconnectedFrame = await first.frame(disconnected.viewId);
    first.client.stop();
    assert.equal(await disconnectedFrame.executeJavaScript(read(url(disconnected.viewId))), 'denied');
    first.client.start();
    await eventually(() => first.client.getStatus() === 'online');
    await first.connect();
    const revoked = await first.open();
    const revokedFrame = await first.frame(revoked.viewId);
    assert.equal(await revokedFrame.executeJavaScript(read(url(revoked.viewId))), 'second');
    denied.add(first.client.getSelfDeviceId()!);
    host.client.closeLink(first.client.getSelfDeviceId()!, 'revoked');
    await eventually(async () => await revokedFrame.executeJavaScript(read(url(revoked.viewId))) === 'denied');
    assert.equal((await net.fetch(url(revoked.viewId))).status, 404);
    await assert.rejects(first.open(), (error: unknown) => {
      const code = (error as { code?: string } | null)?.code;
      return code === 'ACCESS_REVOKED' || code === 'LINK_NOT_OPEN' || code === 'NOT_CONNECTED';
    });
    console.log(JSON.stringify({ passed: ['cold and hot', 'same-package deduplication', 'two viewing devices',
      'cross-card and cross-frame rejection', 'closed view 404', 'three legacy combinations', 'plugin update', 'disconnect', 'revoke'],
      perViewerColdBlocks: expected, warmBlocks: 0, mode: 'Electron with isolated self-hosted relay' }));
  } finally {
    for (const window of windows) window.destroy();
    for (const viewer of viewers) viewer.close();
    host.close();
  }
}

app.whenReady().then(main).then(() => app.exit(0), error => { console.error(error); app.exit(1); });

import { ensureInvokeLinkReady, invokeWithClosedLinkRecovery } from '../../apps/desktop/src/main/device-link/linkRecovery';
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { createRelayFixture } from "./relayFixture";
import {
  createClient,
  createHost,
  createMobileRecovery,
  invoke,
  SESSION_ID,
  TOPICS,
} from "./clientHarness";
import { DEVICE_LINK_TRANSPORT_ACK_CHANNEL } from "../../packages/device-link/src/transport";
import {
  DeviceLinkError,
  PROTOCOL_VERSION,
} from "../../packages/device-link/src/protocol";
import { createSubscriptionReplayScheduler } from "../../apps/desktop/src/main/device-link/subscriptionReplayScheduler";
import { encodeMessageBodies, versionMessageBody } from '../../apps/desktop/src/main/device-link/sessionMessageReuse';
import { CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1, DeviceLinkClient, RoutedDeviceLinkClient, type InvokePayload } from '../../packages/device-link/src/index';

const until = (check: () => void) =>
  vi.waitFor(check, { timeout: 8_000, interval: 10 });
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const relay = await createRelayFixture();
  cleanups.push(() => relay.close());
  const host = createClient(relay.url, "host", true);
  const controller = createClient(relay.url, "phone");
  cleanups.push(
    () => host.close(),
    () => controller.close(),
  );
  const data = createHost(host.client);
  const recovery = createMobileRecovery(controller.client, "host");
  cleanups.push(data.close, recovery.close);
  host.client.start();
  await until(() => expect(host.client.getStatus()).toBe("online"));
  controller.client.start();
  await until(() =>
    expect(
      recovery.state.completed,
      JSON.stringify({
        statuses: controller.statuses,
        frames: relay.frames.map((frame) => [frame.src, frame.kind, frame.dst]),
      }),
    ).toBeGreaterThan(0),
  );
  await until(() => {
    expect(host.client.getReliableSendQueueDepth("phone")).toBe(0);
    expect(controller.client.getReliableSendQueueDepth("host")).toBe(0);
  });
  return { relay, host, controller, data, recovery };
}

describe("Device Link over real loopback WebSockets (contract fixture)", () => {
  it('serves read-only requests before and after restarting only the Windows host after rollback', async () => {
    const relay = await createRelayFixture();
    cleanups.push(() => relay.close());
    const primary = await createRelayFixture();
    cleanups.push(() => primary.close());
    const target = 'reporting-host';
    const peers = ['win32', 'win32', 'ios'].map((platform, index) => {
      const peer = createClient(relay.url, `controller-${index}`, false, { platform, desktop: platform === 'win32' },
        config => new RoutedDeviceLinkClient({ ...config, getWsUrl: () => primary.url }, undefined, {
          active: () => true, useForPeer: () => true, primaryCapability: 'agent-net-node-v2', options: config,
        }));
      const client = peer.client;
      const recovery = platform === 'ios' ? createMobileRecovery(client, target) : null;
      let online = false;
      const off = client.onPresenceChanged(snap => { if (snap.deviceId === target) online = snap.online; });
      cleanups.push(() => peer.close(), off, () => recovery?.close());
      client.start();
      const open = () => client.openLink(target, { controllerName: 'controller', protocolVersion: 1, appVersion: 'fixture' });
      return { recovery, open, online: () => online, read: () => invokeWithClosedLinkRecovery(async () => {
        await ensureInvokeLinkReady(() => client.needsLinkRecovery(target), open, () => {});
        return invoke(client, target, 'local-db:sessions:list');
      }, open) };
    });
    let enabled = true;
    const makeHost = () => createClient(relay.url, target, true, { platform: 'win32' }, config =>
      new RoutedDeviceLinkClient({ ...config, getToken: () => enabled ? Promise.resolve(null) : config.getToken() },
        undefined, { active: () => enabled, useForPeer: () => false, options: config }));
    let host = makeHost();
    let data = createHost(host.client);
    try {
      host.client.start();
      for (let stage = 0; stage < 3; stage++) {
        await until(() => peers.forEach(peer => expect(peer.online()).toBe(true)));
        for (const [index, peer] of peers.entries()) {
          if (peer.recovery) await until(() => expect(peer.recovery!.state.completed).toBeGreaterThan(stage));
          else if (stage === 0) await peer.open();
          await expect(peer.read(), `stage ${stage}, controller ${index}`).resolves.toEqual([{ id: SESSION_ID, title: 'Fixture' }]);
          expect(host.client.connectionFor(`controller-${index}`).isLinkReady(`controller-${index}`)).toBe(true);
          expect(relay.connections.get(`controller-${index}`)).toBe(1);
        }
        if (stage === 2) break;
        host.client.stop();
        await until(() => peers.forEach(peer => expect(peer.online()).toBe(false)));
        if (stage === 0) enabled = false;
        else { data.close(); host.close(); host = makeHost(); data = createHost(host.client); }
        host.client.start();
      }
    } finally { data.close(); host.close(); }
  });

  it('keeps a coalesced healthy cross-peer burst below bounded relay ingress', async () => {
    const relay = await createRelayFixture();
    cleanups.push(() => relay.close());
    const host = createClient(relay.url, 'burst-host', true, { timing: { transportRetryIntervalMs: 60_000 } });
    const peers = Array.from({ length: 9 }, (_, i) => createClient(relay.url, `p${i}`, true));
    const largeReply = 'x'.repeat(4 * 1024 * 1024 - 1024);
    cleanups.push(() => host.close(), ...peers.map(p => () => p.close()));
    host.client.onFrame(env => {
      if (env.kind === 'link-open') host.client.sendLinkAccept(env.src!, env.id!, { appVersion: 'test', allowlistHash: 'fixture' });
      if (env.kind === 'invoke' && (env.payload as InvokePayload).channel === 'fixture:large') {
        host.client.sendInvokeResult(env.src!, env.id!, { ok: true, result: largeReply });
      }
    });
    const delivered = new Map<string, number>();
    for (const peer of peers) peer.client.onFrame(env => {
      if (env.kind === 'push' && (env.payload as { channel?: string }).channel === 'burst-event') {
        delivered.set(env.dst!, (delivered.get(env.dst!) ?? 0) + 1);
      }
      if (env.kind === 'invoke') peer.client.sendInvokeResult(env.src!, env.id!, { ok: true, result: 'alive' });
    });
    for (const p of [host, ...peers]) p.client.start();
    await until(() => [host, ...peers].forEach(p => expect(p.client.getStatus()).toBe('online')));
    for (const peer of peers) await peer.client.openLink('burst-host', { controllerName: 'test', protocolVersion: 1, appVersion: 'test' });
    await until(() => peers.forEach((_, i) => expect(host.client.isLinkReady(`p${i}`)).toBe(true)));
    const bound = relay.boundInbound('burst-host');
    const socket = host.sockets[0] as unknown as { _socket: { cork(): void; uncork(): void } };
    socket._socket.cork();
    try {
      for (let i = 0; i < 16; i++) for (let p = 0; p < peers.length; p++) {
        if (i % 2) host.client.sendInvokeResult(`p${p}`, `r${p}-${i}`, { ok: true, result: i });
        else host.client.sendPush(`p${p}`, 'burst-event', i);
      }
    } finally { socket._socket.uncork(); }
    await until(() => expect(bound.peak).toBeGreaterThan(0));
    expect(bound.rejected).toBe(0);
    await until(() => {
      expect(bound.peak).toBeGreaterThan(0);
      expect(host.sockets[0].readyState).toBe(1);
      for (let p = 0; p < peers.length; p++) {
        expect(delivered.get(`p${p}`)).toBe(8);
        expect(host.client.getReliableSendQueueDepth(`p${p}`)).toBe(0);
      }
    });
    const data = relay.frames.filter(e => e.src === 'burst-host' && (e.kind === 'invoke-result'
      || (e.kind === 'push' && (e.payload as { channel?: string }).channel !== DEVICE_LINK_TRANSPORT_ACK_CHANNEL)));
    expect(data).toHaveLength(144);
    expect(bound.peak).toBeLessThanOrEqual(128);
    expect(host.sockets).toHaveLength(1);
    for (let p = 0; p < peers.length; p++) {
      await expect(invoke(host.client, `p${p}`, 'fixture:alive')).resolves.toBe('alive');
    }
    const large = await Promise.all(peers.slice(0, 2).map(peer => invoke(peer.client, 'burst-host', 'fixture:large')));
    expect(large.map(result => typeof result === 'string' ? result.length : -1)).toEqual([largeReply.length, largeReply.length]);
    expect(large.every(result => result === largeReply)).toBe(true);
    expect(bound.rejected).toBe(0);
    expect(host.sockets).toHaveLength(1);
  });

  it('reuses a full long list message over real sockets on both desktop and mobile', async () => {
    const relay = await createRelayFixture();
    cleanups.push(() => relay.close());
    const host = createClient(relay.url, 'host', true);
    const phone = createClient(relay.url, 'phone');
    const desktop = createClient(relay.url, 'desktop', false, { desktop: true });
    cleanups.push(() => host.close(), () => phone.close(), () => desktop.close());
    const text = '提前传输的完整聊天内容，打开时直接复用。'.repeat(2000);
    const row = { id: 'm1', clientId: 'm1', sessionId: SESSION_ID, role: 'assistant', content: text,
      createdAt: '2026-10-10T00:00:00.000Z' };
    const page = { version: 1, items: [{ type: 'messages', key: 'm1', messages: [row] }], hasMore: false, nextCursor: null };
    const wireResults: unknown[] = [];
    const received = new Set<string>();
    const subscribed = new Map<string, string[]>();
    host.client.onFrame(env => {
      if (!env.src || !env.id) return;
      if (env.kind === 'link-open') {
        host.client.sendLinkAccept(env.src, env.id, { appVersion: 'test', allowlistHash: 'fixture' });
      } else if (env.kind === 'invoke') {
        const request = env.payload as InvokePayload;
        if (request.channel === 'device-link:subscribe') {
          subscribed.set(env.src, (request.args[0] as { topics: string[] }).topics);
          host.client.sendInvokeResult(env.src, env.id, { ok: true, result: {} });
        } else {
          const result = encodeMessageBodies(request.channel, request.args, page);
          wireResults.push(result);
          host.client.sendInvokeResult(env.src, env.id, { ok: true, result });
        }
      }
    });
    host.client.start(); phone.client.start(); desktop.client.start();
    await until(() => [host, phone, desktop].forEach(peer => expect(peer.client.getStatus()).toBe('online')));
    for (const [id, controller] of [['phone', phone], ['desktop', desktop]] as const) {
      controller.client.onFrame(env => { if (env.kind === 'push') received.add(id); });
      await controller.client.openLink('host', { controllerName: id, protocolVersion: PROTOCOL_VERSION,
        appVersion: 'test', capabilities: [CONTROLLER_CAPABILITY_SESSION_LIST_MESSAGES_V1] });
      await invoke(controller.client, 'host', 'device-link:subscribe', [{ topics: ['sessions'] }]);
      host.client.sendPush(id, 'local-db:messages:created', { sessionId: SESSION_ID, listMessage: true, message: versionMessageBody(row) });
    }
    await until(() => expect(received.size).toBe(2));
    for (const controller of [phone, desktop]) {
      const result = await invoke(controller.client, 'host', 'local-db:messages:view', [SESSION_ID, { lazyDetails: true }]);
      expect(result).toMatchObject(page);
    }
    expect([...subscribed.values()]).toEqual([['sessions'], ['sessions']]);
    for (const result of wireResults) {
      expect(JSON.stringify(result)).not.toContain(text);
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(600);
    }
    process.stdout.write(`Message reuse wire evidence: full=${Buffer.byteLength(JSON.stringify(page))} bytes, phone=${Buffer.byteLength(JSON.stringify(wireResults[0]))} bytes, desktop=${Buffer.byteLength(JSON.stringify(wireResults[1]))} bytes; decoded text exact\n`);
  });

  it("runs the explicit external-relay entry against a provisioned fixture without silently falling back", async () => {
    const relay = await createRelayFixture();
    cleanups.push(() => relay.close());
    const result = await promisify(execFile)(
      process.execPath,
      ["apps/mobile/scripts/device-link-reconnect-smoke.mjs", "--interop"],
      {
        cwd: fileURLToPath(new URL("../../", import.meta.url)),
        timeout: 45_000,
        env: {
          ...process.env,
          CINDY_TEST_RELAY_URL: relay.url,
          CINDY_TEST_HOST_TOKEN: "fixture-external-host",
          CINDY_TEST_CONTROLLER_TOKEN: "fixture-external-phone",
        },
      },
    );
    expect(relay.connections.get("external-host")).toBe(1);
    expect(relay.connections.get("external-phone")).toBeGreaterThan(1);
    expect(result.stdout + result.stderr).not.toContain("fixture-external-");
    expect(result.stdout + result.stderr).not.toContain(relay.url);
  }, 50_000);

  it("automatically reconnects the SAME Mobile client and rehydrates missed data and subscriptions", async () => {
    const { relay, controller, data, recovery } = await setup();
    expect(recovery.state.messages.map((message) => message.id)).toEqual([
      "m1",
    ]);
    const completed = recovery.state.completed;
    data.addMessage("m2");
    data.setPaused(true);
    data.subscriptions.delete("phone");
    relay.disconnect("phone");
    await until(() =>
      expect(recovery.state.completed).toBeGreaterThan(completed),
    );
    expect(controller.sockets.length).toBeGreaterThan(1);
    expect(data.subscriptions.get("phone")).toEqual([...TOPICS]);
    expect(recovery.state.messages.map((message) => message.id)).toEqual([
      "m1",
      "m2",
    ]);
    expect(recovery.state.queuePaused).toBe(true);
    expect(recovery.state.reseeds).toBeGreaterThan(1);
  });

  it("heals a foreground return through the Mobile recovery core without replacing a healthy socket", async () => {
    const { controller, data, recovery } = await setup();
    const completed = recovery.state.completed;
    recovery.background();
    await invoke(controller.client, "host", "device-link:unsubscribe", [
      { topics: TOPICS },
    ]);
    data.addMessage("background-message");
    data.setPaused(true);
    expect(recovery.state.messages).toHaveLength(1);
    recovery.foreground();
    await until(() =>
      expect(recovery.state.completed).toBeGreaterThan(completed),
    );
    expect(recovery.state.messages.map((message) => message.id)).toEqual([
      "m1",
      "background-message",
    ]);
    expect(data.subscriptions.get("phone")).toEqual([...TOPICS]);
    expect(controller.sockets).toHaveLength(1);
  });

  it("detects a half-open path via heartbeat and automatically recovers once traffic returns", async () => {
    const { relay, controller, data, recovery } = await setup();
    const completed = recovery.state.completed;
    relay.dropFrames((frame) => frame.src === "phone");
    data.addMessage("during-blackhole");
    await until(() =>
      expect(
        controller.statuses.filter((status) => status === "connecting").length,
      ).toBeGreaterThan(1),
    );
    relay.dropFrames(() => false);
    await until(() =>
      expect(recovery.state.completed).toBeGreaterThan(completed),
    );
    expect(recovery.state.messages.map((message) => message.id)).toContain(
      "during-blackhole",
    );
  });

  it("recovers small calls on a stalled encrypted path without reopening or executing twice", async () => {
    const { relay, controller, data } = await setup();
    const stalled = vi.fn();
    const desktop = createClient(relay.url, "desktop", false, {
      desktop: true, timing: { requestTimeoutMs: 20_000, transportRetryIntervalMs: 1_000 },
    }, config => new DeviceLinkClient({ ...config, reliablePeerTransport: () => true }));
    cleanups.push(() => desktop.close());
    desktop.client.start();
    await until(() => expect(desktop.client.getStatus()).toBe("online"));
    const socket = desktop.sockets[0]!;
    Object.assign(socket, { pathTo: () => 'direct', directStalled: stalled });
    await desktop.client.openLink("host", {
      controllerName: "Desktop controller", protocolVersion: PROTOCOL_VERSION, appVersion: "0.0.0-test",
    });
    const before = data.executions.size;
    let headRequest: string | undefined;
    const lostAfterStall = new Set<string>();
    relay.dropFrames(frame => {
      if (frame.src !== 'desktop' || frame.kind !== 'invoke') return false;
      headRequest ??= frame.id;
      if (!stalled.mock.calls.length) return true;
      if (frame.id === headRequest || lostAfterStall.has(frame.id!)) return false;
      lostAfterStall.add(frame.id!);
      return true;
    });
    const reads = Promise.allSettled([
      invoke(desktop.client, "host", "device-link:subscribe", [{ topics: ['sessions'] }]),
      invoke(desktop.client, "host", "local-db:sessions:list"),
      invoke(desktop.client, "host", "maker:input:get"),
    ]);
    await until(() => expect(stalled.mock.calls).toEqual([['host']]));
    await expect(invoke(controller.client, "host", "local-db:messages:list", [SESSION_ID])).resolves.toHaveLength(1);
    expect((await reads).map(r => r.status)).toEqual(Array(3).fill('fulfilled'));
    await until(() => expect(desktop.client.getReliableSendQueueDepth('host')).toBe(0));
    expect(stalled).toHaveBeenCalledOnce();
    expect(data.executions.size - before).toBe(4);
    expect([...data.executions.values()].every(n => n === 1)).toBe(true);
    expect(relay.connections.get("desktop")).toBe(1);
    expect(relay.connections.get("host")).toBe(1);
    expect(relay.connections.get("phone")).toBe(1);
  }, 30_000);

  it("keeps another controller and its in-flight request alive when one peer stops ACKing", async () => {
    const { relay, host, data } = await setup();
    const healthy = createClient(relay.url, "desktop", false, { desktop: true });
    cleanups.push(() => healthy.close());
    healthy.client.start();
    await until(() => expect(healthy.client.getStatus()).toBe("online"));
    await healthy.client.openLink("host", {
      controllerName: "Desktop controller",
      protocolVersion: PROTOCOL_VERSION,
      appVersion: "0.0.0-test",
    });
    const held = invoke(healthy.client, "host", "fixture:held").then(
      (result) => ({ result }),
      (error) => ({ error }),
    );
    await until(() => expect(data.hasHeldResult).toBe(true));
    relay.dropFrames(
      (frame) =>
        frame.src === "phone" &&
        frame.kind === "push" &&
        (frame.payload as { channel?: string })?.channel ===
          DEVICE_LINK_TRANSPORT_ACK_CHANNEL,
    );
    host.client.sendPush("phone", "maker:event", {
      sessionId: SESSION_ID,
      text: "unacknowledged",
    });
    await until(() =>
      expect(
        relay.frames.some(
          (frame) =>
            frame.kind === "link-close" &&
            frame.dst === "phone" &&
            (frame.payload as { reason?: string })?.reason ===
              "transport-timeout",
        ),
      ).toBe(true),
    );
    data.releaseResult();
    expect(await held).toEqual({ result: "released" });
    expect(
      await invoke(healthy.client, "host", "local-db:messages:list", [
        SESSION_ID,
      ]),
    ).toHaveLength(1);
    expect(relay.connections.get("host")).toBe(1);
    expect(relay.connections.get("desktop")).toBe(1);
    expect(healthy.statuses.filter((status) => status !== "online")).toEqual([
      "connecting",
    ]);
  });

  it("retires an expired read but retains a live result across a controller socket close", async () => {
    const relay = await createRelayFixture();
    cleanups.push(() => relay.close());
    const host = createClient(relay.url, "host", true);
    const phone = createClient(relay.url, "phone", false, {
      timing: { reconnectBaseMs: 800, reconnectMaxMs: 800 },
    });
    const data = createHost(host.client);
    cleanups.push(() => host.close(), () => phone.close(), data.close);
    host.client.start();
    phone.client.start();
    await Promise.all([host.client.waitUntilOnline(4000), phone.client.waitUntilOnline(4000)]);
    const open = () => phone.client.openLink("host", {
      controllerName: "phone", protocolVersion: PROTOCOL_VERSION, appVersion: "fixture",
    });
    await open();
    const idFor = (channel: string) => data.received.find(frame =>
      frame.kind === "invoke" && (frame.payload as InvokePayload).channel === channel)?.id;
    const held = new Set<string>();
    relay.dropFrames(frame => {
      if (frame.kind !== "invoke-result" || frame.src !== "host" || frame.dst !== "phone") return false;
      if (frame.id === idFor("local-db:messages:list") || frame.id === idFor("maker:input:get")) {
        held.add(frame.id!);
        return true;
      }
      return false;
    });
    const expired = phone.client.invoke("host", { channel: "local-db:messages:list", args: [SESSION_ID] }, 320)
      .then(value => ({ value }), (error: DeviceLinkError) => ({ error: error.code }));
    const live = phone.client.invoke("host", { channel: "maker:input:get", args: [SESSION_ID] }, 8_000)
      .then(value => ({ value }), (error: DeviceLinkError) => ({ error: error.code }));
    await until(() => expect(held.size).toBe(2));
    const expiredId = idFor("local-db:messages:list")!;
    const liveId = idFor("maker:input:get")!;
    const before = { connections: relay.connections.get("host"), depth: host.client.getReliableSendQueueDepth("phone") };
    expect(before.depth).toBe(2);
    let phoneOfflineOnHost = false;
    cleanups.push(host.client.onPresenceChanged(presence => {
      if (presence.deviceId === "phone" && !presence.online) phoneOfflineOnHost = true;
    }));
    const close = once(phone.sockets.at(-1)!, "close");
    relay.disconnect("phone");
    const [closeCode] = await close;
    expect(closeCode).toBe(1006);
    await until(() => expect(phoneOfflineOnHost).toBe(true));
    relay.dropFrames(frame =>
      (relay.connections.get("phone") ?? 0) > 1
      && frame.kind === "invoke-result"
      && frame.src === "host"
      && frame.dst === "phone");
    await until(() => expect(host.client.isLinkReady("phone")).toBe(false));
    const beforeBarrier = relay.frames.length;
    host.client.sendPresence({ busy: false });
    await until(() => expect(relay.frames.slice(beforeBarrier).some(
      frame => frame.src === "host" && frame.kind === "presence-set",
    )).toBe(true));
    const afterClose = relay.frames.length;
    expect(await expired).toEqual({ error: "INVOKE_TIMEOUT" });
    expect(host.client.getReliableSendQueueDepth("phone")).toBeGreaterThan(0);
    await phone.client.waitUntilOnline(4000);
    const startRelink = relay.frames.length;
    expect(relay.frames.slice(afterClose, startRelink).filter(frame =>
      frame.src === "host" && frame.dst === "phone" && frame.kind === "invoke-result")).toHaveLength(0);
    relay.dropFrames(() => false);
    await open();
    const outcome = await live;
    await until(() => expect(host.client.getReliableSendQueueDepth("phone")).toBe(0));
    const results = relay.frames.slice(startRelink).filter(frame => frame.src === "host" && frame.kind === "invoke-result");
    expect(results.map(({ dst, id }) => [dst, id])).toEqual([["phone", liveId]]);
    expect(outcome).toHaveProperty("value.ok", true);
    expect(relay.connections.get("host")).toBe(before.connections);
    expect(relay.connections.get("phone")).toBe(2);
    expect(data.executions.get(expiredId)).toBe(1);
    expect(data.executions.get(liveId)).toBe(1);
  });

  it("replays a lost result without executing the request twice", async () => {
    const { relay, controller, data } = await setup();
    const isRequest = (env: { kind: string; payload?: unknown }) => {
      const payload = env.payload as InvokePayload;
      return env.kind === 'invoke' && payload.channel === 'local-db:messages:list'
        && (payload.args[1] as { testRequest?: string } | undefined)?.testRequest === 'lost-result';
    };
    let dropped = false;
    relay.dropFrames((frame) => {
      if (frame.kind !== "invoke-result" || frame.dst !== "phone" || dropped
        || !data.received.some(env => env.id === frame.id && isRequest(env)))
        return false;
      dropped = true;
      return true;
    });
    expect(
      await invoke(controller.client, "host", "local-db:messages:list", [
        SESSION_ID,
        { testRequest: 'lost-result' },
      ]),
    ).toHaveLength(1);
    expect(dropped).toBe(true);
    const executions = data.received.filter(isRequest);
    expect(executions).toHaveLength(1);
    expect(data.executions.get(executions[0].id!)).toBe(1);
  });

  it("rebuilds link and snapshot when the host client restarts with a new reliable stream", async () => {
    const { relay, host, data, recovery, controller } = await setup();
    const completed = recovery.state.completed;
    let hostOffline = false;
    const off = controller.client.onPresenceChanged((presence) => {
      if (presence.deviceId === "host" && !presence.online) hostOffline = true;
    });
    cleanups.push(off);
    data.close();
    host.close();
    await until(() => expect(hostOffline).toBe(true));
    const replacement = createClient(relay.url, "host", true);
    const replacementData = createHost(replacement.client);
    replacementData.addMessage("after-host-restart");
    cleanups.push(() => replacement.close(), replacementData.close);
    replacement.client.start();
    await until(() =>
      expect(recovery.state.messages.map((message) => message.id)).toEqual([
        "m1",
        "after-host-restart",
      ]),
    );
    expect(recovery.state.completed).toBeGreaterThan(completed);
    expect(replacementData.subscriptions.get("phone")).toEqual([...TOPICS]);
    expect(controller.sockets).toHaveLength(1);
  });

  it("honors relay 1013 cooldown before recovering instead of immediately reopening", async () => {
    const { relay, controller, recovery } = await setup();
    const completed = recovery.state.completed;
    const closedAt = performance.now();
    relay.disconnect("phone", 1013);
    await until(() => expect(controller.client.getStatus()).toBe("connecting"));
    controller.client.connectNow("test-foreground");
    await until(() =>
      expect(recovery.state.completed).toBeGreaterThan(completed),
    );
    expect(controller.socketCreatedAt[1] - closedAt).toBeGreaterThanOrEqual(
      200,
    );
    expect(relay.connections.get("phone")).toBe(2);
  });

  it("retries Desktop subscription replay over the wire after a transient subscribe failure", async () => {
    const { relay, data } = await setup();
    const desktop = createClient(relay.url, "desktop", false, {
      desktop: true,
    });
    cleanups.push(() => desktop.close());
    let calls = 0;
    const scheduler = createSubscriptionReplayScheduler({
      snapshotSubscriptions: () => [{ deviceId: "host", topics: [...TOPICS] }],
      remoteSubscribe: async (id, topics) => {
        calls++;
        const reply = await desktop.client.invoke(id, {
          channel: "device-link:subscribe",
          args: [{ topics }],
        });
        if (!reply.ok)
          throw new DeviceLinkError("INVOKE_TIMEOUT", "injected failure");
      },
      isLinkTornDown: () => false,
      isRelayOnline: () => desktop.client.getStatus() === "online",
      isDeviceUnresponsive: () => false,
      getPresenceAvailability: () => true,
      isPermanentError: () => false,
      log: { debug() {}, warn() {} },
      retryBaseMs: 30,
      retryMaxMs: 100,
    });
    const off = desktop.client.onStatusChange((status) => {
      if (status === "online") scheduler.replay("ws-online");
    });
    cleanups.push(off, () => scheduler.teardown());
    data.failSubscriptionOnce('desktop');
    desktop.client.start();
    await until(() =>
      expect(data.subscriptions.get("desktop")).toEqual([...TOPICS]),
    );
    expect(calls).toBe(2);
  });

  it("replays a Desktop list subscription promptly after closing an unlinked peer that never answered", async () => {
    const relay = await createRelayFixture();
    cleanups.push(() => relay.close());
    const silent = createClient(relay.url, "silent", true);
    const desktop = createClient(relay.url, "desktop", false, { desktop: true });
    cleanups.push(() => silent.close(), () => desktop.close());
    silent.client.onFrame((env) => {
      if (env.kind === "link-open") {
        silent.client.sendLinkAccept(env.src!, env.id!, { appVersion: "test", allowlistHash: "fixture" });
      }
    });
    const subscribesOnWire = () =>
      relay.frames.filter((frame) => frame.src === "desktop" && frame.kind === "invoke").length;
    const scheduler = createSubscriptionReplayScheduler({
      snapshotSubscriptions: () => [{ deviceId: "silent", topics: ["sessions"] }],
      remoteSubscribe: (id, topics) =>
        desktop.client.invoke(id, { channel: "device-link:subscribe", args: [{ topics }] }, 10_000),
      isLinkTornDown: () => false,
      isRelayOnline: () => desktop.client.getStatus() === "online",
      isDeviceUnresponsive: () => false,
      getPresenceAvailability: () => true,
      isPermanentError: () => false,
      log: { debug() {}, warn() {} },
    });
    cleanups.push(() => scheduler.teardown());
    silent.client.start();
    desktop.client.start();
    await until(() => {
      expect(silent.client.getStatus()).toBe("online");
      expect(desktop.client.getStatus()).toBe("online");
    });
    scheduler.replay("ws-online");
    await until(() => expect(subscribesOnWire()).toBe(1));
    scheduler.cancel("silent");
    desktop.client.closeLink("silent", "user");
    await desktop.client.openLink("silent", { controllerName: "desktop", protocolVersion: 1, appVersion: "test" });
    scheduler.replay("link-accept");
    await vi.waitFor(() => expect(subscribesOnWire()).toBe(2), { timeout: 2_000, interval: 10 });
  });
});

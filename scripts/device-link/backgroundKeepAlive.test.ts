import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayFixture } from "./relayFixture";
import { createClient, invoke, SESSION_ID } from "./clientHarness";
import {
  PROTOCOL_VERSION,
  type InvokePayload,
} from "../../packages/device-link/src/protocol";
import * as desktopSubscriptions from "../../apps/desktop/src/main/device-link/subscriptions";
import {
  createBackgroundConnection,
  type BackgroundConnectionDiagnostic,
} from "../../apps/mobile/src/device-link/backgroundConnection";

vi.mock("expo-modules-core", () => ({
  requireOptionalNativeModule: () => null,
}));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  AppRegistry: { registerHeadlessTask: () => {} },
}));

import {
  createBackgroundWorkAdapter,
  type NativeBackgroundWork,
} from "../../apps/mobile/src/notifications/backgroundWork";

const until = (check: () => void) =>
  vi.waitFor(check, { timeout: 8_000, interval: 10 });

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  desktopSubscriptions.clearAll();
});

async function setupWirePair() {
  desktopSubscriptions.clearAll();
  const relay = await createRelayFixture();
  cleanups.push(() => relay.close());
  const host = createClient(relay.url, "host", true);
  const phone = createClient(relay.url, "phone");
  cleanups.push(
    () => host.close(),
    () => phone.close(),
  );

  const offHost = host.client.onFrame((env) => {
    if (!env.src || !env.id) return;
    if (env.kind === "link-open") {
      host.client.sendLinkAccept(env.src, env.id, {
        appVersion: "0.0.0-test",
        allowlistHash: "fixture",
      });
      return;
    }
    if (env.kind !== "invoke") return;
    const { channel, args } = env.payload as InvokePayload;
    if (channel === "device-link:subscribe") {
      const topics = (args[0] as { topics: string[] }).topics;
      desktopSubscriptions.subscribe(env.src, topics);
      host.client.sendInvokeResult(env.src, env.id, { ok: true, result: { ok: true } });
      return;
    }
    if (channel === "device-link:unsubscribe") {
      const topics = (args[0] as { topics: string[] }).topics;
      desktopSubscriptions.unsubscribe(env.src, topics);
      host.client.sendInvokeResult(env.src, env.id, { ok: true, result: { ok: true } });
      return;
    }
    if (channel === "local-db:sessions:list") {
      host.client.sendInvokeResult(env.src, env.id, {
        ok: true,
        result: [{ id: SESSION_ID, title: "Fixture" }],
      });
      return;
    }
    host.client.sendInvokeResult(env.src, env.id, {
      ok: false,
      error: { code: "CHANNEL_NOT_ALLOWED", message: channel },
    });
  });
  cleanups.push(offHost);

  host.client.start();
  await until(() => expect(host.client.getStatus()).toBe("online"));
  phone.client.start();
  await until(() => expect(phone.client.getStatus()).toBe("online"));
  await phone.client.openLink("host", {
    controllerName: "Wire QA iPhone",
    protocolVersion: PROTOCOL_VERSION,
    appVersion: "0.0.0-test",
  });
  await invoke(phone.client, "host", "device-link:subscribe", [
    { topics: ["sessions", `session:${SESSION_ID}`] },
  ]);
  expect(desktopSubscriptions.getControllersForTopic(`session:${SESSION_ID}`)).toEqual(["phone"]);
  expect(desktopSubscriptions.getControllersForTopic("sessions")).toEqual(["phone"]);

  return { relay, host, phone };
}

function createMockIosNative(options?: {
  remainingMs?: number;
  manualBeginGate?: boolean;
}) {
  let nextId = 0;
  const activeTasks = new Set<number>();
  const endedIds: number[] = [];
  const listeners = new Set<(event: { id: number }) => void>();
  const pendingBegins: Array<() => void> = [];
  const begin = vi.fn(async () => ({ id: ++nextId, remainingMs: -1 }));
  const beginExpiring = vi.fn(async (_name?: string) => {
    if (options?.manualBeginGate) {
      await new Promise<void>((resolve) => {
        pendingBegins.push(resolve);
      });
    }
    const id = ++nextId;
    activeTasks.add(id);
    return { id, remainingMs: options?.remainingMs ?? -1 };
  });
  const end = vi.fn(async (id: number) => {
    activeTasks.delete(id);
    endedIds.push(id);
  });
  const addListener = vi.fn(
    (_eventName: "onTaskExpiring", listener: (event: { id: number }) => void) => {
      listeners.add(listener);
      return {
        remove: () => {
          listeners.delete(listener);
        },
      };
    },
  );
  const native: NativeBackgroundWork = {
    begin,
    beginExpiring,
    end,
    addListener,
  };
  return {
    native,
    activeTasks,
    endedIds,
    listeners,
    begin,
    beginExpiring,
    end,
    flushPendingBegins: () => {
      while (pendingBegins.length > 0) {
        pendingBegins.shift()?.();
      }
    },
    emitExpiring: (id: number) => {
      for (const listener of [...listeners]) listener({ id });
    },
  };
}

describe("Short-background keepalive over real loopback WebSockets", () => {
  it("releases session topic immediately so desktop push is not suppressed while WS stays online, skips reconnect on short return, and stops + resets after full expiry", async () => {
    const { phone } = await setupWirePair();
    const iosNative = createMockIosNative();
    const adapter = createBackgroundWorkAdapter({
      platform: "ios",
      native: iosNative.native,
    });
    expect(adapter.supportsExpiringBackgroundWork()).toBe(true);

    let inBackground = false;
    let suspendResets = 0;
    const events: BackgroundConnectionDiagnostic[] = [];
    const lifecycle = createBackgroundConnection({
      isBackground: () => inBackground,
      canKeepAlive: () =>
        phone.client.getStatus() === "online" && adapter.supportsExpiringBackgroundWork(),
      shortKeepAliveMs: 450,
      beginKeepAliveLease: (maxMs, leaseOptions) =>
        adapter.beginExpiringBackgroundWork(maxMs, {
          name: "cindy.connection-keepalive",
          onExpiring: leaseOptions.onExpiring,
        }),
      releaseTopics: () =>
        phone.client.getStatus() === "online"
          ? [
              invoke(phone.client, "host", "device-link:unsubscribe", [
                { topics: [`session:${SESSION_ID}`] },
              ]).then(() => undefined),
            ]
          : [],
      stop: () => phone.client.stop({ retainResultCache: true }),
      connect: () => {
        phone.client.connectAllNow("appstate-active", {
          overrideCongestionCooldown: true,
          keepInFlightAttempt: true,
        });
      },
      graceMs: 80,
      releaseWaitMs: 60,
      suspendMs: 250,
      suspendDriftTickMs: 80,
      suspendDriftThresholdMs: 300,
      report: (event) => {
        events.push(event);
        if (event.phase === "stop" && event.reason === "suspended") {
          suspendResets += 1;
        }
      },
    });
    cleanups.push(() => lifecycle.dispose());

    const initialEpoch = phone.client.getConnectionEpoch();
    inBackground = true;
    lifecycle.background({ allowShortKeepAlive: true });

    await until(() =>
      expect(desktopSubscriptions.getControllersForTopic(`session:${SESSION_ID}`)).toEqual([]),
    );
    // real-wait: allow real loopback WebSocket graceMs (80ms) to elapse while shortKeepAliveMs (450ms) keeps socket open
    await new Promise((resolve) => setTimeout(resolve, 180));
    expect(phone.client.getStatus()).toBe("online");
    expect(desktopSubscriptions.getControllersForTopic("sessions")).toEqual(["phone"]);
    expect(iosNative.activeTasks.size).toBe(1);

    inBackground = false;
    lifecycle.active();
    expect(phone.client.getStatus()).toBe("online");
    expect(phone.client.getConnectionEpoch()).toBe(initialEpoch);
    expect(iosNative.activeTasks.size).toBe(0);
    expect(suspendResets).toBe(0);
    await invoke(phone.client, "host", "device-link:subscribe", [
      { topics: [`session:${SESSION_ID}`] },
    ]);
    expect(desktopSubscriptions.getControllersForTopic(`session:${SESSION_ID}`)).toEqual(["phone"]);

    inBackground = true;
    lifecycle.background({ allowShortKeepAlive: true });
    await until(() => expect(phone.client.getStatus()).toBe("stopped"));
    expect(iosNative.activeTasks.size).toBe(0);
    expect(events.some((e) => e.phase === "stop" && e.reason === "grace")).toBe(true);

    inBackground = false;
    lifecycle.active();
    expect(suspendResets).toBe(1);
    await until(() => expect(phone.client.getStatus()).toBe("online"));
    expect(phone.client.getConnectionEpoch()).toBeGreaterThan(initialEpoch);
  });

  it("falls back cleanly to 2.5s grace contract on old iOS binary and Android without calling native keepalive", async () => {
    for (const scenario of [
      {
        platform: "ios" as const,
        native: {
          begin: vi.fn(async () => ({ id: 1, remainingMs: -1 })),
          end: vi.fn(async () => undefined),
        },
      },
      {
        platform: "android" as const,
        native: {
          begin: vi.fn(async () => ({ id: 2, remainingMs: 20_000 })),
          beginExpiring: vi.fn(async () => ({ id: 3, remainingMs: 20_000 })),
          end: vi.fn(async () => undefined),
          waitUntilEnded: vi.fn(async () => undefined),
          addListener: vi.fn(() => ({ remove: vi.fn() })),
        },
      },
    ]) {
      const { phone } = await setupWirePair();
      const adapter = createBackgroundWorkAdapter({
        platform: scenario.platform,
        native: scenario.native,
      });
      expect(adapter.supportsExpiringBackgroundWork()).toBe(false);

      let inBackground = false;
      const lifecycle = createBackgroundConnection({
        isBackground: () => inBackground,
        canKeepAlive: () =>
          phone.client.getStatus() === "online" && adapter.supportsExpiringBackgroundWork(),
        shortKeepAliveMs: 450,
        beginKeepAliveLease: (maxMs, leaseOptions) =>
          adapter.beginExpiringBackgroundWork(maxMs, {
            name: "cindy.connection-keepalive",
            onExpiring: leaseOptions.onExpiring,
          }),
        releaseTopics: () =>
          phone.client.getStatus() === "online"
            ? [
                invoke(phone.client, "host", "device-link:unsubscribe", [
                  { topics: [`session:${SESSION_ID}`] },
                ]).then(() => undefined),
              ]
            : [],
        stop: () => phone.client.stop({ retainResultCache: true }),
        connect: () => {
          phone.client.connectAllNow("appstate-active", {
            overrideCongestionCooldown: true,
            keepInFlightAttempt: true,
          });
        },
        graceMs: 80,
        releaseWaitMs: 60,
        suspendMs: 500,
      });
      cleanups.push(() => lifecycle.dispose());

      inBackground = true;
      lifecycle.background({ allowShortKeepAlive: true });
      await until(() => expect(phone.client.getStatus()).toBe("stopped"));
      expect(scenario.native.begin).not.toHaveBeenCalled();
      if ("beginExpiring" in scenario.native && scenario.native.beginExpiring) {
        expect(scenario.native.beginExpiring).not.toHaveBeenCalled();
      }

      inBackground = false;
      lifecycle.active();
      await until(() => expect(phone.client.getStatus()).toBe("online"));
    }
  });

  it("releases keepalive immediately on background disconnect and reconnects cleanly on foreground return, and survives 5 rapid switches with zero native task leaks", async () => {
    const { phone } = await setupWirePair();
    const iosNative = createMockIosNative({ manualBeginGate: true });
    const adapter = createBackgroundWorkAdapter({
      platform: "ios",
      native: iosNative.native,
    });

    let inBackground = false;
    const events: BackgroundConnectionDiagnostic[] = [];
    const lifecycle = createBackgroundConnection({
      isBackground: () => inBackground,
      canKeepAlive: () =>
        phone.client.getStatus() === "online" && adapter.supportsExpiringBackgroundWork(),
      shortKeepAliveMs: 500,
      beginKeepAliveLease: (maxMs, leaseOptions) =>
        adapter.beginExpiringBackgroundWork(maxMs, {
          name: "cindy.connection-keepalive",
          onExpiring: leaseOptions.onExpiring,
        }),
      releaseTopics: () => [],
      stop: () => phone.client.stop({ retainResultCache: true }),
      connect: () => {
        phone.client.connectAllNow("appstate-active", {
          overrideCongestionCooldown: true,
          keepInFlightAttempt: true,
        });
      },
      graceMs: 120,
      releaseWaitMs: 60,
      suspendMs: 500,
      report: (event) => events.push(event),
    });
    cleanups.push(() => lifecycle.dispose());

    const epochBeforeFlutter = phone.client.getConnectionEpoch();
    for (let i = 0; i < 5; i += 1) {
      inBackground = true;
      lifecycle.background({ allowShortKeepAlive: true });
      if (i % 2 === 1) {
        iosNative.flushPendingBegins();
        await until(() => expect(iosNative.activeTasks.size).toBe(1));
      }
      inBackground = false;
      lifecycle.active();
      if (i % 2 === 0) {
        iosNative.flushPendingBegins();
      }
      await until(() => {
        expect(iosNative.endedIds.length).toBe(i + 1);
        expect(iosNative.activeTasks.size).toBe(0);
      });
    }
    expect(iosNative.activeTasks.size).toBe(0);
    expect(iosNative.listeners.size).toBe(0);
    expect(phone.client.getStatus()).toBe("online");
    expect(phone.client.getConnectionEpoch()).toBe(epochBeforeFlutter);

    events.length = 0;
    inBackground = true;
    lifecycle.background({ allowShortKeepAlive: true });
    iosNative.flushPendingBegins();
    await until(() => expect(events.some((e) => e.phase === "keepalive-granted")).toBe(true));
    lifecycle.noteConnectionLost();
    expect(phone.client.getStatus()).toBe("stopped");
    expect(iosNative.activeTasks.size).toBe(0);
    expect(events.some((e) => e.phase === "stop" && e.reason === "connection-lost")).toBe(true);

    inBackground = false;
    lifecycle.active();
    await until(() => expect(phone.client.getStatus()).toBe("online"));
    await phone.client.openLink("host", {
      controllerName: "Wire QA iPhone",
      protocolVersion: PROTOCOL_VERSION,
      appVersion: "0.0.0-test",
    });
    const sessions = await invoke(phone.client, "host", "local-db:sessions:list");
    expect(sessions).toEqual([{ id: SESSION_ID, title: "Fixture" }]);
  });

  it("stops immediately and cleans native tasks when iOS fires onTaskExpiring under reduced remainingMs", async () => {
    const { phone } = await setupWirePair();
    const iosNative = createMockIosNative({ remainingMs: 5_000 });
    const adapter = createBackgroundWorkAdapter({
      platform: "ios",
      native: iosNative.native,
    });

    let inBackground = false;
    const events: BackgroundConnectionDiagnostic[] = [];
    const lifecycle = createBackgroundConnection({
      isBackground: () => inBackground,
      canKeepAlive: () =>
        phone.client.getStatus() === "online" && adapter.supportsExpiringBackgroundWork(),
      shortKeepAliveMs: 12_000,
      beginKeepAliveLease: (maxMs, leaseOptions) =>
        adapter.beginExpiringBackgroundWork(maxMs, {
          name: "cindy.connection-keepalive",
          onExpiring: leaseOptions.onExpiring,
        }),
      releaseTopics: () => [],
      stop: () => phone.client.stop({ retainResultCache: true }),
      connect: () => {
        phone.client.connectAllNow("appstate-active", {
          overrideCongestionCooldown: true,
          keepInFlightAttempt: true,
        });
      },
      graceMs: 200,
      releaseWaitMs: 100,
      suspendMs: 10_000,
      report: (event) => events.push(event),
    });
    cleanups.push(() => lifecycle.dispose());

    inBackground = true;
    lifecycle.background({ allowShortKeepAlive: true });
    await until(() =>
      expect(events).toContainEqual(expect.objectContaining({
        phase: "keepalive-granted",
        budgetMs: 1_900,
      })),
    );
    expect(iosNative.activeTasks.size).toBe(1);

    const [activeId] = [...iosNative.activeTasks];
    iosNative.emitExpiring(activeId);
    expect(phone.client.getStatus()).toBe("stopped");
    expect(iosNative.activeTasks.size).toBe(0);
    expect(iosNative.listeners.size).toBe(0);
    expect(events.some((e) => e.phase === "stop" && e.reason === "lease-expiring")).toBe(true);

    inBackground = false;
    lifecycle.active();
    await until(() => expect(phone.client.getStatus()).toBe("online"));
  });
});

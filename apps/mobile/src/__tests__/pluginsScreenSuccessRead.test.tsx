// @vitest-environment jsdom
import { fixture, root, element, row, openDetail, transportSend, marketWire, type MarketWireRequest, marketItem, demoConsent, demoGhost, approveOnPhone, marketPage, settle, openMarket, shownMarket, hostError, attributed, managementSnapshot, INSTALLED_REVISION, reviewConsents } from "./pluginsScreenHarness";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import * as expoCrypto from "expo-crypto";
import PluginsScreen from "@/plugins/PluginsScreen";
import { __retainedForTests, retryPluginCheckReadback, usePluginCheckConclusions, usePluginManagement, usePluginPendingChecks } from "@/plugins/usePluginManagement";
import { PluginPendingChecksSheet } from "@/plugins/PluginPendingChecksSheet";
import { PluginUiEnablePrompt } from "@/plugins/PluginUiEnablePrompt";
import { PluginManagementConfirmation } from "@/plugins/PluginManagementConfirmation";
import { pluginManagementSlotFor, pluginOperationHold } from "@/plugins/pluginManagementSlot";
const provenDemo = () => __retainedForTests.conclusions().some((conclusion) => (conclusion.result === "succeeded" || conclusion.result === "installed")
  && conclusion.readback === "verified");
describe("market read fences and lost-receipt facts", () => {

  const item = marketItem("demo", "Demo");
  describe("shuffled release of in-flight requests", () => {
    const orderings = <T,>(items: T[]): T[][] => items.length <= 1 ? [items]
      : items.flatMap((first, index) => orderings([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [first, ...rest]));
    const opened = () => provenDemo();

    describe("a market install's success: one read of the computer, shown the same everywhere (the page's own controls)", () => {
      const demo = marketItem("demo", "Demo"), notes = marketItem("notes", "Notes");
      const manifestOf = (id: string, name: string) => ({ schemaVersion: 3, id, name, version: "1" });
      const notesGhost = { ...demoGhost, instanceKey: "_root__notes", manifest: manifestOf("notes", "Notes") };
      const byId = (id: string) => element.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null;
      async function click(id: string) {
        const control = byId(id);
        expect(control, `${id} is on screen`).not.toBeNull();
        expect(control!.disabled, `${id} is available`).toBe(false);
        await act(async () => control!.click());
        await settle(14);
      }
      const holds = () => {
        const map = new Map<string, { promise: Promise<boolean>; release: (ok: boolean) => void }>();
        const get = (label: string) => {
          if (!map.has(label)) { let release!: (ok: boolean) => void; const promise = new Promise<boolean>((resolve) => { release = resolve; }); map.set(label, { promise, release }); }
          return map.get(label)!;
        };
        return { wait: (label: string) => get(label).promise, release: (label: string, ok = true) => get(label).release(ok) };
      };
      type World = {
        items: any[];
        installed: Map<string, string>;
        installedReads: number;
        hold: (label: string) => Promise<boolean> | undefined;
        reply?: (snapshot: any) => unknown;
        beginEnds?: (ghostId: string) => string | undefined;
        operation?: (operationId: string) => unknown;
        loseBegin?: boolean; loseAnswer?: boolean;
        answerInstallsNothing?: boolean;
      };
      const fresh = (): World => ({ items: [demo, notes], installed: new Map(), installedReads: 0, hold: () => undefined });
      const timesOut = (label: string) => label.startsWith("installed-") ? Promise.resolve(false) : undefined;
      const timeout = () => new Error("[TIMEOUT] remote invoke timed out");
      const consentFor = (operationId: string, entry: any) => ({ operationId, phase: "confirmation", consent: { requestId: "consent-" + operationId, initiator: "user", origin: "market",
        facts: { kind: "install", ghostId: entry.ghostId, name: entry.name, version: "1", permissions: [] } } });
      function wire(world: World) {
        const requests: MarketWireRequest[] = [];
        const operations = new Map<string, string>();
        fixture.realManagement = true;
        fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => transportSend(options, async () => {
          if (channel.endsWith(":manifest")) return { protocolVersion: 1, collections: [{ id: "plugins", actions: [{ id: "management:snapshot", label: "Manage" }] }] };
          const envelope = args?.[0] ?? {};
          const request = { device, actionId: envelope.actionId, input: envelope.input, resourceRef: envelope.resourceRef };
          requests.push(request);
          const result = await (async () => {
            switch (request.actionId) {
              case "management:snapshot": {
                if (request.input?.read === "capabilities") return { catalogPaging: true };
                if (request.input?.read === "catalog") return marketPage(world.items.filter((entry) => !world.installed.has(entry.ghostId)));
                if (!world.installed.size) return managementSnapshot(false);
                const snapshot = { ...managementSnapshot(false),
                  ghosts: [demoGhost, notesGhost].filter((ghost) => world.installed.has(ghost.manifest.id)),
                  market: { ...managementSnapshot(false).market, items: world.items.filter((entry) => world.installed.has(entry.ghostId))
                    .map((entry) => ({ ...entry, namespace: null, installState: "installed", ...attributed(true, world.installed.get(entry.ghostId)) })) } };
                const reply = world.reply ? world.reply(snapshot) : snapshot;
                if ((await world.hold(`installed-${++world.installedReads}`)) === false) throw timeout();
                return reply;
              }
              case "management:market-detail": {
                const entry = world.items.find((candidate) => candidate.pluginId === request.input.pluginId)!;
                return { ...entry, installState: world.installed.has(entry.ghostId) ? "installed" : "not-installed", manifest: manifestOf(entry.ghostId, entry.name) };
              }
              case "management:begin": {
                const entry = world.items.find((candidate) => candidate.pluginId === request.input.pluginId)!;
                operations.set(request.input.operationId, entry.ghostId);
                if ((await world.hold(`begin:${entry.ghostId}`)) === false) throw timeout();
                if (world.loseBegin) throw timeout();
                const ends = world.beginEnds?.(entry.ghostId);
                if (ends) return { operationId: request.input.operationId, phase: ends, ...(ends === "failed" ? { errorCode: "PLUGIN_INSTALL_CHANGED" } : {}) };
                return consentFor(request.input.operationId, entry);
              }
              case "management:operation": {
                if (world.operation) return world.operation(request.input.operationId);
                const entry = world.items.find((candidate) => candidate.ghostId === operations.get(request.input.operationId))!;
                return consentFor(request.input.operationId, entry);
              }
              case "management:cancel": return { operationId: request.input.operationId, phase: "cancelled" };
              case "management:answer":
                if (request.input.confirmed === false) return { operationId: request.input.operationId, phase: "cancelled" };
                if (!world.answerInstallsNothing) world.installed.set(operations.get(request.input.operationId)!, request.input.operationId);
                if (world.loseAnswer) throw timeout();
                if ((await world.hold("answer")) === false) throw timeout();
                return { operationId: request.input.operationId, phase: "succeeded" };
              default: throw new Error("unexpected " + request.actionId);
            }
          })();
          return { effects: [], result };
        }));
        return requests;
      }
      const writes = (requests: MarketWireRequest[]) => requests
        .filter((request) => ["management:begin", "management:answer", "management:cancel", "management:operation"].includes(request.actionId!))
        .map((request) => request.actionId!.replace("management:", "") + ":" + request.input?.operationId);
      const ONCE = ["begin:screen-operation", "answer:screen-operation"];
      const lightReads = (requests: MarketWireRequest[]) => requests.filter((request) => request.actionId === "management:snapshot" && request.input?.read === "installed").length;
      const openedIds = () => fixture.read.mock.calls.map((call: any[]) => `${call[1]?.deviceId}:${call[2]?.id}`);
      const openedDemo = () => openedIds().includes("mac:_root__demo");
      const prompts = () => fixture.alert.mock.calls.map((call) => call[1]);
      const UNREAD = "plugins.checks.result.succeededUnread";
      const told = () => __retainedForTests.conclusions().map((item: any) => ({ readback: item.readback, told: !!item.told }));
      const unreadLine = () => __retainedForTests.conclusions().map((item) => item.readback).join() === "failed";
      const banner = () => byId("plugins.slotHolder")?.textContent ?? "";
      const sheet = () => byId("plugins.checks")?.textContent ?? "";
      async function installAndAllow(pluginId = demo.pluginId) {
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${pluginId}`);
        await reviewConsents();
        await click("plugins.management.allow");
        await settle(14);
      }
      async function rerender() { await act(async () => root.render(createElement(PluginsScreen))); await settle(20); }
      async function leavePage() { await act(async () => root.render(createElement("div"))); await settle(6); }
      const changeNotification = async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        try {
          await act(async () => { fixture.resourceListeners.forEach((listener) => listener("mac", { collectionId: "plugins" })); });
          await act(async () => { await vi.advanceTimersByTimeAsync(600); });
        } finally { vi.useRealTimers(); }
        await settle(14);
      };
      const appState = async (next: string) => { await act(async () => { fixture.appStateListeners.forEach((listener) => listener(next)); }); await settle(14); };
      async function installUnread(world: World) {
        world.hold = timesOut;
        await installAndAllow();
        expect({ prompts: prompts(), opened: openedIds(), sheet: unreadLine() }).toEqual({ prompts: [], opened: [], sheet: true });
        expect(banner()).toContain("plugins.checks.waitingOne");
        world.hold = () => undefined;
      }

      it("only the success's own read decides: other reads (the page's, two plugin-change refreshes) answering first settle nothing, and never \"could not read\"", async () => {
        const hold = holds();
        const world = { ...fresh(), hold: (label: string) => label.startsWith("installed-") ? hold.wait(label) : undefined };
        const requests = wire(world);
        await installAndAllow();
        expect(world.installedReads).toBe(2);
        await changeNotification();
        await changeNotification();
        for (let read = 2; read <= world.installedReads; read++) hold.release(`installed-${read}`);
        await settle(30);
        expect({ opened: openedDemo(), prompts: prompts() }).toEqual({ opened: false, prompts: [] });
        world.hold = () => undefined;
        for (let read = 1; read <= world.installedReads; read++) hold.release(`installed-${read}`);
        await settle(20);
        expect({ proven: provenDemo(), opened: openedIds(), prompts: prompts(), banner: banner(), writes: writes(requests) })
          .toEqual({ proven: true, opened: [], prompts: [], banner: expect.stringContaining("plugins.checks.settledOne"), writes: ONCE });
      });
      it("Allow's reply arrives while the app is in the background: the reads answer, the proven install is listed, nothing says \"could not read\"", async () => {
        const hold = holds();
        const world = { ...fresh(), hold: (label: string) => label === "answer" ? hold.wait(label) : undefined };
        const requests = wire(world);
        await installAndAllow();
        await appState("background");
        hold.release("answer");
        await settle(30);
        await appState("active");
        await settle(20);
        expect({ proven: provenDemo(), opened: openedIds(), prompts: prompts(), banner: banner(), writes: writes(requests) })
          .toEqual({ proven: true, opened: [], prompts: [], banner: expect.stringContaining("plugins.checks.settledOne"), writes: ONCE });
      });
      it("the computer goes offline while the success's read is out and comes back before that read times out: the read ends at once, is read again on return, once, and the proven install is listed", async () => {
        const hold = holds();
        const world = { ...fresh(), hold: (label: string) => label.startsWith("installed-") ? hold.wait(label) : undefined };
        const requests = wire(world);
        await installAndAllow();
        const before = lightReads(requests);
        fixture.online = false; await rerender();
        expect(told()).toEqual([{ readback: "failed", told: false }]);
        world.hold = () => undefined;
        fixture.online = true; await rerender();
        hold.release("installed-1", false); hold.release("installed-2", false);
        await settle(30);
        expect({ readAgain: lightReads(requests) > before, proven: provenDemo(), opened: openedIds(), prompts: prompts(), writes: writes(requests) })
          .toEqual({ readAgain: true, proven: true, opened: [], prompts: [], writes: ONCE });
        const settled = world.installedReads;
        await settle(30);
        expect(world.installedReads).toBe(settled);
      });
      it("could not be read; the computer comes back while another screen is in front: read again on returning to the page, listed, seen in the list", async () => {
        const world = fresh();
        const requests = wire(world);
        await installUnread(world);
        fixture.online = false; await rerender();
        fixture.focused = false; await rerender();
        const before = lightReads(requests);
        fixture.online = true; await rerender();
        expect({ reads: lightReads(requests) - before, opened: openedDemo() }).toEqual({ reads: 0, opened: false });
        fixture.focused = true; await rerender();
        expect({ readAgain: lightReads(requests) > before, opened: openedDemo(), banner: banner() })
          .toEqual({ readAgain: true, opened: false, banner: expect.stringContaining("plugins.checks.settledOne") });
        await click("plugins.slotHolder.show");
        await click("plugins.checks.showInstalled");
        expect({ opened: openedDemo(), banner: banner(), writes: writes(requests) }).toEqual({ opened: false, banner: "", writes: ONCE });
      });
      it("could not be read; offline; the whole page is left and reopened; back online: read again, listed, and seen in the list", async () => {
        const world = fresh();
        const requests = wire(world);
        await installUnread(world);
        fixture.online = false; await rerender();
        await leavePage();
        await rerender();
        expect(banner()).toContain("plugins.checks.waitingOne");
        fixture.online = true; await rerender();
        expect({ opened: openedDemo(), banner: banner() }).toEqual({ opened: false, banner: expect.stringContaining("plugins.checks.settledOne") });
        await click("plugins.slotHolder.show");
        await click("plugins.checks.showInstalled");
        expect({ opened: openedDemo(), banner: banner(), writes: writes(requests) }).toEqual({ opened: false, banner: "", writes: ONCE });
      });
      it("could not be read; read again by itself to an older computer's facts (③): listed until seen, with the sentence and \"Go to Installed\"", async () => {
        const world: World = { ...fresh(), reply: (snapshot) => ({ ...snapshot, market: { ...snapshot.market,
          items: snapshot.market.items.map(({ installedOperationId: _id, installedOperationAttribution: _by, ...entry }: any) => entry) } }) };
        wire(world);
        await installUnread(world);
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        expect({ opened: openedDemo(), banner: banner() }).toEqual({ opened: false, banner: expect.stringContaining("plugins.checks.settledOne") });
        await click("plugins.slotHolder.show");
        expect(sheet()).toContain("plugins.checks.result.legacyHost");
        await click("plugins.checks.showInstalled");
        expect({ sheet: byId("plugins.checks"), segment: fixture.props.get("segment").value, banner: banner() }).toEqual({ sheet: null, segment: "installed", banner: "" });
      });
      it.each([
        ["says its server catalog is unavailable", { unavailableReason: "fetch failed" }],
        ["says its organization catalog had an access error", { organizationAccessError: "forbidden" }],
      ] as const)("the instance is there but the response has no installed record of it and %s: nothing is concluded (never \"not on the computer now\"), and it can be read again", async (_name, marker) => {
        const world: World = { ...fresh(), reply: (snapshot) => ({ ...snapshot, market: { ...snapshot.market, items: [], ...marker } }) };
        const requests = wire(world);
        await installAndAllow();
        expect({ prompts: prompts(), opened: openedIds(), told: told(), banner: banner() })
          .toEqual({ prompts: [], opened: [], told: [{ readback: "failed", told: false }], banner: expect.stringContaining("plugins.checks.waitingOne") });
        world.reply = undefined;
        await click("plugins.slotHolder.show");
        expect(sheet()).toContain(UNREAD);
        await click("plugins.checks.readAgain");
        expect({ proven: provenDemo(), installed: !!byId("plugins.checks.showInstalled"), opened: openedDemo(), writes: writes(requests) })
          .toEqual({ proven: true, installed: true, opened: false, writes: ONCE });
      });
      it.each([["a complete response", {}], ["a response where only an unrelated custom market could not be read", { unavailableCustomSourceNames: ["Team"] }]] as const)(
        "the instance is there and %s has no item of it: done, cannot be confirmed as this install (②), nothing to read again, with Go to Installed", async (_name, marker) => {
        const world: World = { ...fresh(), reply: (snapshot) => ({ ...snapshot, market: { ...snapshot.market, items: [], ...marker } }) };
        const requests = wire(world);
        await installAndAllow();
        expect({ prompts: prompts(), opened: openedIds(), told: told() }).toEqual({ prompts: [], opened: [], told: [{ readback: "unconfirmed", told: false }] });
        await click("plugins.slotHolder.show");
        expect({ text: sheet().includes("plugins.checks.result.unconfirmed"), readAgain: byId("plugins.checks.readAgain"), installed: !!byId("plugins.checks.showInstalled") })
          .toEqual({ text: true, readAgain: null, installed: true });
        expect(writes(requests)).toEqual(ONCE);
      });
      it("the market item read before the install has no namespace (the computer fills it in once installed): the instance is proven", async () => {
        const { namespace: _omitted, ...summary } = demo;
        const world: World = { ...fresh(), items: [summary, notes] };
        const requests = wire(world);
        await installAndAllow();
        expect({ proven: provenDemo(), opened: openedIds(), prompts: prompts(), writes: writes(requests) }).toEqual({ proven: true, opened: [], prompts: [], writes: ONCE });
      });
      it("could not be read and its computer left the account's list: says why it cannot be read, and can be let go", async () => {
        const world = fresh();
        const requests = wire(world);
        await installUnread(world);
        fixture.removedDevices.add("mac");
        await rerender();
        await click("plugins.slotHolder.show");
        expect({ readAgain: byId("plugins.checks.readAgain")?.disabled, why: sheet().includes("plugins.checks.unlisted") }).toEqual({ readAgain: true, why: true });
        await click("plugins.checks.stop");
        expect(sheet()).toContain("plugins.checks.result.untracked");
        await click("plugins.checks.close");
        expect({ banner: banner(), writes: writes(requests) }).toEqual({ banner: "", writes: ONCE });
      });
      it("\"Go to Installed\" with a search typed shows the record's computer's installed list, not the search results", async () => {
        const world = fresh();
        wire(world);
        await installUnread(world);
        world.reply = (snapshot) => ({ ...snapshot, market: { ...snapshot.market,
          items: snapshot.market.items.map(({ installedOperationId: _id, installedOperationAttribution: _by, ...entry }: any) => entry) } });
        fixture.platform = "ios";
        await rerender();
        await act(async () => fixture.props.get("stack").headerSearchBarOptions.onChangeText({ nativeEvent: { text: "notes" } }));
        await settle(14);
        await click("plugins.slotHolder.show");
        await click("plugins.checks.readAgain");
        expect(sheet()).toContain("plugins.checks.result.legacyHost");
        await click("plugins.checks.showInstalled");
        await settle(6);
        const directory = fixture.props.get("directory");
        expect({ deviceId: directory.deviceId, segment: directory.segment, query: directory.query }).toEqual({ deviceId: "mac", segment: "installed", query: "" });
      });
      it("a second install after the first could not be read; the first is read again from the list: the second is untouched", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-000${++n}` as any);
        try {
          const world = fresh();
          const requests = wire(world);
          world.hold = timesOut;
          await installAndAllow(demo.pluginId);
          expect(told()).toEqual([{ readback: "failed", told: false }]);
          world.hold = () => undefined;
          await click(`plugins.market.install.${notes.pluginId}`);
          const first = ["begin:operation-0001", "answer:operation-0001", "begin:operation-0002"];
          expect(writes(requests)).toEqual(first);
          await click("plugins.slotHolder.show");
          await click("plugins.checks.readAgain");
          expect({ proven: provenDemo(), writes: writes(requests) }).toEqual({ proven: true, writes: first });
          await click("plugins.checks.close");
          await reviewConsents();
          const allows = [...element.querySelectorAll('[data-testid="plugins.management.allow"]')] as HTMLButtonElement[];
          expect(allows.at(-1)!.disabled).toBe(false);
          await act(async () => allows.at(-1)!.click());
          await settle(20);
          expect(writes(requests)).toEqual([...first, "answer:operation-0002"]);
          expect({ opened: openedIds(), banner: banner() }).toEqual({ opened: [], banner: expect.stringContaining("plugins.checks.settledOne") });
          await click("plugins.slotHolder.show");
          await click("plugins.checks.close");
          expect(byId("plugins.slotHolder")).toBeNull();
        } finally { spy.mockRestore(); }
      });
      it("a pending check ends succeeded but its read fails: the market row does not offer Install while the list says it is done", async () => {
        const state = { operation: (): unknown => ({ operationId: "screen-operation", phase: "running" }), installed: false, unreadable: false };
        const requests = marketWire((request) => {
          switch (request.actionId) {
            case "management:snapshot":
              if (request.input?.read === "capabilities") return { catalogPaging: true };
              if (state.unreadable) throw hostError("TIMEOUT");
              if (request.input?.read === "catalog") return marketPage(state.installed ? [] : [demo]);
              return managementSnapshot(state.installed, { ...demo, installState: state.installed ? "installed" : "not-installed", ...attributed(state.installed, "screen-operation") });
            case "management:market-detail": return { ...demo, installState: state.installed ? "installed" : "not-installed", manifest: manifestOf("demo", "Demo") };
            case "management:begin": throw timeout();
            case "management:operation": return state.operation();
            default: throw new Error("unexpected " + request.actionId);
          }
        });
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        state.operation = () => { throw hostError("INVALID_RESPONSE"); };
        await click(`plugins.market.install.${demo.pluginId}`);
        await click("plugins.slotHolder.show");
        state.operation = () => ({ operationId: "screen-operation", phase: "succeeded" });
        state.installed = true;
        state.unreadable = true;
        await click("plugins.checks.verify");
        expect(sheet()).toContain(UNREAD);
        await click("plugins.checks.close");
        await settle(20);
        const button = byId(`plugins.market.install.${demo.pluginId}`);
        expect({ banner: banner(), rowButton: button ? { text: button.textContent, disabled: button.disabled } : null,
          begins: requests.filter((request) => request.actionId === "management:begin").length })
          .toEqual({ banner: expect.stringContaining("plugins.checks.waitingOne"), rowButton: null, begins: 1 });
      });

      it("proven while the account's computers are not listed yet (the page was just reopened): not marked as shown, still listed once they are", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label.startsWith("installed-") ? hold.wait(label) : undefined };
        wire(world);
        await installAndAllow();
        await leavePage();
        fixture.removedDevices.add("mac");
        await rerender();
        world.hold = () => undefined;
        hold.release("installed-1"); hold.release("installed-2");
        await settle(20);
        fixture.removedDevices.delete("mac");
        await rerender();
        expect({ opened: openedDemo(), told: told(), banner: banner() })
          .toEqual({ opened: false, told: [{ readback: "verified", told: false }], banner: expect.stringContaining("plugins.checks.settledOne") });
      });
      it("the list is open while the install ends: the page does not move behind it; the line says it is done, with Go to Installed", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label.startsWith("installed-") ? hold.wait(label) : undefined };
        const requests = wire(world);
        await installAndAllow();
        await click("plugins.slotHolder.show");
        expect(sheet()).toContain("plugins.checks.result.readingBack");
        world.hold = () => undefined;
        hold.release("installed-1"); hold.release("installed-2");
        await settle(20);
        expect({ opened: openedIds(), told: told(), sheet: sheet().includes("plugins.checks.result.succeeded"), prompts: prompts() })
          .toEqual({ opened: [], told: [{ readback: "verified", told: false }], sheet: true, prompts: [] });
        await click("plugins.checks.showInstalled");
        expect({ opened: openedIds(), told: told(), writes: writes(requests) }).toEqual({ opened: [], told: [{ readback: "verified", told: true }], writes: ONCE });
      });
      it("the page never moves by itself for a result: read again and proven while another install's consent is up, it stays listed, and the consent is answered untouched", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-000${++n}` as any);
        try {
          const world = fresh();
          const requests = wire(world);
          world.hold = timesOut;
          await installAndAllow(demo.pluginId);
          expect(told()).toEqual([{ readback: "failed", told: false }]);
          world.hold = () => undefined;
          await click(`plugins.market.install.${notes.pluginId}`);
          await appState("background");
          await appState("active");
          const first = () => __retainedForTests.conclusions().find((item: any) => item.operationId === "operation-0001") as any;
          expect({ readback: first().readback, told: !!first().told, opened: openedDemo() }).toEqual({ readback: "verified", told: false, opened: false });
          const begun = ["begin:operation-0001", "answer:operation-0001", "begin:operation-0002"];
          expect(writes(requests).filter((write) => !write.startsWith("operation:"))).toEqual(begun);
          const rejects = [...element.querySelectorAll('[data-testid="plugins.management.reject"]')] as HTMLButtonElement[];
          await act(async () => rejects.at(-1)!.click());
          await settle(30);
          expect(writes(requests).filter((write) => !write.startsWith("operation:"))).toEqual([...begun, "answer:operation-0002"]);
          expect({ opened: openedDemo(), told: !!first().told, banner: banner() }).toEqual({ opened: false, told: false, banner: expect.stringContaining("plugins.checks.settledOne") });
        } finally { spy.mockRestore(); }
      });
      it("the page is opened again with a success not read yet and the person types a search: it is read again, and the page stays where it is", async () => {
        const hold = holds();
        const world = fresh();
        wire(world);
        await installUnread(world);
        await leavePage();
        world.hold = (label: string) => label.startsWith("installed-") ? hold.wait("again") : undefined;
        fixture.platform = "ios";
        await rerender();
        await act(async () => fixture.props.get("stack").headerSearchBarOptions.onChangeText({ nativeEvent: { text: "dem" } }));
        await settle(14);
        world.hold = () => undefined;
        hold.release("again");
        await settle(30);
        expect({ opened: openedDemo(), told: told(), query: fixture.props.get("directory").query }).toEqual({ opened: false, told: [{ readback: "verified", told: false }], query: "dem" });
      });
      it("read again on reconnect; the page is left and reopened while that read is out; it times out: read again once more", async () => {
        const hold = holds();
        const world = fresh();
        const requests = wire(world);
        await installUnread(world);
        world.hold = (label: string) => label.startsWith("installed-") ? hold.wait("again") : undefined;
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        expect(told()).toEqual([{ readback: "pending", told: false }]);
        await leavePage();
        fixture.removedDevices.add("mac");
        await rerender();
        fixture.removedDevices.delete("mac");
        await rerender();
        world.hold = () => undefined;
        const before = lightReads(requests);
        hold.release("again", false);
        await settle(30);
        expect({ readAgain: lightReads(requests) - before, told: told() }).toEqual({ readAgain: 1, told: [{ readback: "verified", told: false }] });
      });
      it("a success not read yet stays listed while 20 other operations end (the cap of kept results)", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-${String(++n).padStart(4, "0")}` as any);
        try {
          const world = fresh();
          wire(world);
          world.hold = timesOut;
          await installAndAllow(demo.pluginId);
          expect(banner()).toContain("plugins.checks.waitingOne");
          world.hold = () => undefined;
          world.beginEnds = (ghostId) => ghostId === "notes" ? "failed" : undefined;
          for (let round = 0; round < 20; round++) await click(`plugins.market.install.${notes.pluginId}`);
          const kept = () => __retainedForTests.conclusions().map((item: any) => item.operationId);
          expect({ firstKept: kept().includes("operation-0001"), kept: kept().length, banner: banner() })
            .toEqual({ firstKept: true, kept: 21, banner: expect.stringContaining("plugins.checks.waitingOne") });
          await click(`plugins.market.install.${notes.pluginId}`);
          expect({ kept: kept().length, listedKept: kept().includes("operation-0001"), oldestFailure: kept().includes("operation-0002"), newest: kept().includes("operation-0022") })
            .toEqual({ kept: 21, listedKept: true, oldestFailure: false, newest: true });
        } finally { spy.mockRestore(); }
      });
      it("a second page instance that is not in front does not make a failed read loop", async () => {
        const world = fresh();
        const requests = wire(world);
        await installUnread(world);
        const base = world.installedReads;
        world.hold = (label: string) => !label.startsWith("installed-") ? undefined
          : world.installedReads - base > 12 ? new Promise<boolean>(() => {}) : Promise.resolve(false);
        const before = lightReads(requests);
        const second = createRoot(document.createElement("div"));
        const Behind = () => { usePluginPendingChecks(() => true, false, ["mac"]); return null; };
        await act(async () => second.render(createElement(Behind)));
        await settle(30);
        await rerender();
        await settle(40);
        const reads = lightReads(requests) - before;
        await act(async () => second.unmount());
        expect(reads).toBe(0);
      });
      it("two installs proven while the page was away: the notice says they have results, not that they are unfinished", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-000${++n}` as any);
        try {
          const hold = holds();
          const world: World = { ...fresh(), hold: (label: string) => label.startsWith("installed-") ? hold.wait("first") : undefined };
          wire(world);
          await installAndAllow(demo.pluginId);
          await leavePage();
          world.hold = () => undefined;
          hold.release("first");
          await settle(20);
          await rerender();
          await act(async () => fixture.props.get("segment").onChange("market"));
          await settle(14);
          await click(`plugins.market.install.${notes.pluginId}`);
          world.hold = (label: string) => label.startsWith("installed-") ? hold.wait("second") : undefined;
          await reviewConsents();
          const allows = [...element.querySelectorAll('[data-testid="plugins.management.allow"]')] as HTMLButtonElement[];
          await act(async () => allows.at(-1)!.click());
          await settle(14);
          await leavePage();
          world.hold = () => undefined;
          hold.release("second");
          await settle(20);
          await rerender();
          expect(told()).toEqual([{ readback: "verified", told: false }, { readback: "verified", told: false }]);
          expect(fixture.props.get("plugins.slotHolder").title).toBe("plugins.checks.settledMany");
        } finally { spy.mockRestore(); }
      });
      it("receipt gone and the computer cannot read the plugin's market now: the list says so, \"Check result\" stays usable and settles it once readable", async () => {
        const state = { complete: false };
        const requests = marketWire((request) => {
          const began = requests.some((entry) => entry.actionId === "management:begin");
          switch (request.actionId) {
            case "management:snapshot":
              if (request.input?.read === "capabilities") return { catalogPaging: true };
              if (request.input?.read === "catalog") return marketPage([demo]);
              if (!began) return managementSnapshot(false);
              return state.complete ? managementSnapshot(true, { ...demo, installState: "installed", ...attributed(true, "screen-operation") })
                : { ...managementSnapshot(true), market: { ...managementSnapshot(false).market, items: [], unavailableReason: "fetch failed" } };
            case "management:market-detail": return { ...demo, installState: "not-installed", manifest: manifestOf("demo", "Demo") };
            case "management:begin": throw timeout();
            case "management:operation": throw hostError("NOT_FOUND");
            default: throw new Error("unexpected " + request.actionId);
          }
        });
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        await settle(20);
        const lookups = () => requests.filter((request) => request.actionId === "management:operation").length;
        if (!lookups()) await click(`plugins.market.install.${demo.pluginId}`);
        await settle(20);
        await click("plugins.slotHolder.show");
        expect(sheet()).toContain("plugins.checks.status.recordMissing");
        const quiet = requests.length;
        await settle(40);
        expect(requests.length).toBe(quiet);
        state.complete = true;
        await click("plugins.checks.verify");
        await settle(20);
        expect(__retainedForTests.conclusions()).toEqual([expect.objectContaining({ result: "installed", readback: "verified" })]);
        expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
        const begun = requests.find((request) => request.actionId === "management:begin")!.input?.operationId;
        expect([...new Set(requests.filter((request) => request.actionId === "management:operation").map((request) => request.input?.operationId))]).toEqual([begun]);
      });
      it.each([["a complete response", {}], ["a response where only an unrelated custom market could not be read", { unavailableCustomSourceNames: ["Team"] }]] as const)(
        "receipt gone and %s has no item of the plugin: settled as not confirmed, only the original operation looked up, begin once", async (_name, marker) => {
        const requests = marketWire((request) => {
          const began = requests.some((entry) => entry.actionId === "management:begin");
          switch (request.actionId) {
            case "management:snapshot":
              if (request.input?.read === "capabilities") return { catalogPaging: true };
              if (request.input?.read === "catalog") return marketPage([demo]);
              if (!began) return managementSnapshot(false);
              return { ...managementSnapshot(true), market: { ...managementSnapshot(false).market, items: [], ...marker } };
            case "management:market-detail": return { ...demo, installState: "not-installed", manifest: manifestOf("demo", "Demo") };
            case "management:begin": throw timeout();
            case "management:operation": throw hostError("NOT_FOUND");
            default: throw new Error("unexpected " + request.actionId);
          }
        });
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        await settle(20);
        const lookups = () => requests.filter((request) => request.actionId === "management:operation");
        if (!lookups().length) await click(`plugins.market.install.${demo.pluginId}`);
        await settle(20);
        expect(__retainedForTests.conclusions()).toEqual([expect.objectContaining({ result: "mismatch", readback: "none" })]);
        expect(__retainedForTests.checks()).toEqual([]);
        const begun = requests.find((request) => request.actionId === "management:begin")!.input?.operationId;
        expect({ begun: typeof begun, looked: [...new Set(lookups().map((request) => request.input?.operationId))] }).toEqual({ begun: "string", looked: [begun] });
        expect(requests.filter((request) => request.actionId === "management:begin")).toHaveLength(1);
      });
      const sheetLines = () => [...element.querySelectorAll('[data-testid^="plugins.checks.item."]')].map((line) => line.textContent ?? "");
      async function handedOver(world: World) {
        world.loseBegin = true;
        world.operation = () => { throw hostError("INVALID_RESPONSE"); };
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        await click(`plugins.market.install.${demo.pluginId}`);
        expect(banner()).toContain("plugins.checks.waitingOne");
      }
      it("\"Check result\" on the row led nowhere; a later lookup by the page itself (back in the foreground) proves the install: listed, the page does not move", async () => {
        const world = fresh();
        const requests = wire(world);
        await handedOver(world);
        world.installed.set("demo", "screen-operation");
        world.operation = (id) => ({ operationId: id, phase: "succeeded" });
        await appState("background");
        await appState("active");
        await settle(30);
        expect({ opened: openedDemo(), told: told(), banner: banner(), writes: writes(requests).filter((write) => !write.startsWith("operation:")) })
          .toEqual({ opened: false, told: [{ readback: "verified", told: false }], banner: expect.stringContaining("plugins.checks.settledOne"), writes: ["begin:screen-operation"] });
      });
      it("\"Check result\" on a row that had ended proves the install: listed and seen in the list, the page does not move for it", async () => {
        const world = fresh();
        wire(world);
        await handedOver(world);
        world.installed.set("demo", "screen-operation");
        world.operation = (id) => ({ operationId: id, phase: "succeeded" });
        await click(`plugins.market.install.${demo.pluginId}`);
        await settle(20);
        expect({ opened: openedDemo(), told: told(), banner: banner() })
          .toEqual({ opened: false, told: [{ readback: "verified", told: false }], banner: expect.stringContaining("plugins.checks.settledOne") });
        await click("plugins.slotHolder.show");
        await click("plugins.checks.close");
        expect({ opened: openedDemo(), banner: banner() }).toEqual({ opened: false, banner: "" });
      });
      it("Allow's reply lost; the list's \"Check result\" finds succeeded while the row still waits: the list presents it, the page does not move behind it", async () => {
        const world = fresh();
        world.loseAnswer = true;
        const requests = wire(world);
        await installAndAllow();
        world.operation = (id) => ({ operationId: id, phase: "succeeded" });
        await click("plugins.slotHolder.show");
        await click("plugins.checks.verify");
        await settle(20);
        expect({ sheetOpen: !!byId("plugins.checks"), opened: openedIds(), installed: !!byId("plugins.checks.showInstalled"), writes: writes(requests).filter((write) => !write.startsWith("operation:")) })
          .toEqual({ sheetOpen: true, opened: [], installed: true, writes: ONCE });
      });
      it("the result is read while another screen is in front: nothing is opened or marked as shown; listed on return", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "answer" ? hold.wait(label) : undefined };
        wire(world);
        await installAndAllow();
        fixture.focused = false; await rerender();
        hold.release("answer");
        await settle(30);
        expect({ opened: openedIds(), told: told() }).toEqual({ opened: [], told: [{ readback: "verified", told: false }] });
        fixture.focused = true; await rerender();
        expect({ opened: openedIds(), banner: banner() }).toEqual({ opened: [], banner: expect.stringContaining("plugins.checks.settledOne") });
      });
      it.each([
        ["Allow's reply arrives in the background; back in front while the success's read is out", async (release: () => void) => { await appState("background"); release(); await settle(30); await appState("active"); }],
        ["the page is left before Allow's reply; reopened while the success's read is out", async (release: () => void) => { await leavePage(); release(); await settle(30); await rerender(); }],
      ] as const)("%s; the read times out: read again by itself, once", async (_name, away) => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "answer" || label.startsWith("installed-") ? hold.wait(label) : undefined };
        const requests = wire(world);
        await installAndAllow();
        await away(() => hold.release("answer"));
        await settle(20);
        world.hold = () => undefined;
        const before = lightReads(requests);
        for (let read = 1; read <= world.installedReads; read++) hold.release(`installed-${read}`, false);
        await settle(40);
        expect({ readAgain: lightReads(requests) > before, readback: told().map((item) => item.readback) }).toEqual({ readAgain: true, readback: ["verified"] });
        const settled = lightReads(requests);
        await settle(30);
        expect(lightReads(requests)).toBe(settled);
      });
      it("two finished installs, one not read yet and one with a result: the notice says they need a look, not that they are unfinished", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-000${++n}` as any);
        try {
          const hold = holds();
          const world = fresh();
          wire(world);
          world.hold = timesOut;
          await installAndAllow(demo.pluginId);
          world.hold = (label: string) => label.startsWith("installed-") && world.installed.has("notes") ? hold.wait("second") : undefined;
          await click(`plugins.market.install.${notes.pluginId}`);
          await reviewConsents();
          const allows = [...element.querySelectorAll('[data-testid="plugins.management.allow"]')] as HTMLButtonElement[];
          await act(async () => allows.at(-1)!.click());
          await settle(14);
          await leavePage();
          world.hold = () => undefined;
          hold.release("second");
          await settle(20);
          world.hold = timesOut;
          await rerender();
          expect(told().map((item) => item.readback).sort()).toEqual(["failed", "verified"]);
          expect(fixture.props.get("plugins.slotHolder").title).toBe("plugins.checks.attentionMany");
        } finally { spy.mockRestore(); }
      });
      it("the list opened while an install is still getting ready: once it has begun there is one line for it, not a second one saying it ended", async () => {
        const hold = holds();
        const world = fresh();
        wire(world);
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        const original = fixture.wire.getMockImplementation()!;
        fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => {
          if (args?.[0]?.actionId === "management:market-detail") await hold.wait("detail");
          return original(device, channel, args, options);
        });
        await click(`plugins.market.install.${demo.pluginId}`);
        await click("plugins.slotHolder.show");
        expect(sheetLines()).toEqual([expect.stringContaining("plugins.checks.status.preparing")]);
        hold.release("detail");
        await settle(20);
        expect(sheetLines()).toEqual([expect.stringContaining("plugins.checks.status.confirmation")]);
      });

      it("a success whose read is still out can be let go from the list (\"Stop tracking\"); its late read brings nothing back", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label.startsWith("installed-") ? hold.wait(label) : undefined };
        const requests = wire(world);
        await installAndAllow();
        await click("plugins.slotHolder.show");
        expect(sheet()).toContain("plugins.checks.result.readingBack");
        await click("plugins.checks.stop");
        expect(sheet()).toContain("plugins.checks.result.untracked");
        await click("plugins.checks.close");
        world.hold = () => undefined;
        for (let read = 1; read <= world.installedReads; read++) hold.release(`installed-${read}`);
        await settle(20);
        expect({ banner: banner(), opened: openedIds(), prompts: prompts(), writes: writes(requests) }).toEqual({ banner: "", opened: [], prompts: [], writes: ONCE });
      });
      it("the computer is not connected while the list shows a success not read yet: \"Read again\" is unavailable and the line says what connecting is for", async () => {
        const world = fresh();
        wire(world);
        await installUnread(world);
        fixture.online = false; await rerender();
        await click("plugins.slotHolder.show");
        expect({ disabled: byId("plugins.checks.readAgain")?.disabled, says: sheet().includes("plugins.checks.status.offline") }).toEqual({ disabled: true, says: true });
      });
      it("installed from the market detail: the detail stays, is read again and no longer offers Install; the result is listed and seen in the list", async () => {
        const world = fresh();
        const requests = wire(world);
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.row.${demo.pluginId}`);
        await click("plugins.market.detailInstall");
        await reviewConsents();
        await click("plugins.management.allow");
        await settle(20);
        const detail = () => byId("plugins.market.detail")?.textContent ?? "";
        expect({ install: !!byId("plugins.market.detailInstall"), installed: detail().includes("plugins.market.alreadyInstalled"), opened: openedIds(), prompts: prompts() })
          .toEqual({ install: false, installed: true, opened: [], prompts: [] });
        expect(banner()).toContain("plugins.checks.settledOne");
        await click("plugins.slotHolder.show");
        await click("plugins.checks.close");
        expect({ opened: openedIds(), banner: banner(), writes: writes(requests) }).toEqual({ opened: [], banner: "", writes: ONCE });
      });

      it.each([["times out", false], ["is still out", true]] as const)(
        "installed from the market detail; the detail's read after the install %s: the detail does not offer Install for a plugin the top of the page says is done", async (_name, slow) => {
          const world = fresh();
          const requests = wire(world);
          fixture.platform = "android";
          fixture.realConfirmation = true;
          await act(async () => root.render(createElement(PluginsScreen)));
          await act(async () => fixture.props.get("segment").onChange("market"));
          await settle(14);
          await click(`plugins.market.row.${demo.pluginId}`);
          const original = fixture.wire.getMockImplementation()!;
          fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) =>
            args?.[0]?.actionId === "management:market-detail" && world.installed.has("demo")
              ? transportSend(options, async () => { if (slow) await new Promise(() => {}); throw timeout(); }) : original(device, channel, args, options));
          await click("plugins.market.detailInstall");
          await reviewConsents();
          await click("plugins.management.allow");
          await settle(30);
          expect({ banner: banner(), told: told(), writes: writes(requests), install: !!byId("plugins.market.detailInstall"),
            installed: (byId("plugins.market.detail")?.textContent ?? "").includes("plugins.market.alreadyInstalled") })
            .toEqual({ banner: expect.stringContaining("plugins.checks.settledOne"), told: [{ readback: "verified", told: false }], writes: ONCE, install: false, installed: true });
        });
      it("an install's instance detail is on screen; another install's consent comes up over it; the first is read again and proven: not counted as seen under the consent", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-000${++n}` as any);
        try {
          const world = fresh();
          wire(world);
          await installUnread(world);
          const installed = { key: JSON.stringify(["mac", "plugins", "plugin", "_root__demo"]), host: { deviceId: "mac", deviceName: "Mac" },
            item: { ref: { collectionId: "plugins", kind: "plugin", id: "_root__demo" }, revision: INSTALLED_REVISION, display: { title: "Demo" }, actions: [{ id: "disable", label: "Enabled" }] } };
          fixture.read.mockImplementation(async (_invoke: any, _host: any, ref: any) => ({ ...installed.item, ref, blocks: [] }));
          fixture.extraRows = [installed];
          fixture.platform = "ios";
          fixture.width = 900;
          await rerender();
          await act(async () => fixture.props.get("directory").onDetail(installed));
          await settle(14);
          await act(async () => fixture.props.get("directory").onSegmentChange("market"));
          await settle(14);
          await act(async () => shownMarket().install(shownMarket().items.find((item: any) => item.pluginId === notes.pluginId)));
          await settle(20);
          expect({ consent: !!byId("plugins.management.allow"), told: told() }).toEqual({ consent: true, told: [{ readback: "failed", told: false }] });
          await appState("background");
          await appState("active");
          await settle(30);
          const first = () => __retainedForTests.conclusions().find((item: any) => item.operationId === "operation-0001") as any;
          expect({ readback: first().readback, told: !!first().told, consent: !!byId("plugins.management.allow") }).toEqual({ readback: "verified", told: false, consent: true });
        } finally { spy.mockRestore(); }
      });
      it("the result arrives while another screen is in front; back on the page while its read is out; that read has the instance without its record: read again, and proven", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "answer" || label === "installed-1" ? hold.wait(label) : undefined };
        wire(world);
        await installAndAllow();
        fixture.focused = false; await rerender();
        world.reply = (snapshot) => ({ ...snapshot, market: { ...snapshot.market, items: [], unavailableReason: "fetch failed" } });
        hold.release("answer");
        await settle(30);
        expect(told()).toEqual([{ readback: "pending", told: false }]);
        world.reply = undefined;
        fixture.focused = true; await rerender();
        hold.release("installed-1");
        await settle(30);
        expect({ told: told(), banner: banner() }).toEqual({ told: [{ readback: "verified", told: false }], banner: expect.stringContaining("plugins.checks.settledOne") });
      });
      it("Allow is still on its way when the receipt is found gone and the computer has no instance; Allow then times out: settled from those facts without another press", async () => {
        const hold = holds();
        const world: World = { ...fresh(), answerInstallsNothing: true, hold: (label: string) => label === "answer" ? hold.wait(label) : undefined,
          operation: () => { throw new Error("[NOT_FOUND] no such operation"); } };
        const requests = wire(world);
        await installAndAllow();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        hold.release("answer", false);
        await settle(40);
        expect({ checks: __retainedForTests.checks().length, results: __retainedForTests.conclusions().map((item: any) => item.result),
          begins: requests.filter((request) => request.actionId === "management:begin").length })
          .toEqual({ checks: 0, results: ["notInstalled"], begins: 1 });
      });

      it("control: begin times out, then the receipt is found gone and the computer has no instance: settled without a press", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "begin:demo" ? hold.wait(label) : undefined,
          operation: () => { throw new Error("[NOT_FOUND] no such operation"); } };
        const requests = wire(world);
        fixture.platform = "android"; fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        hold.release("begin:demo", false);
        await settle(20);
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(40);
        expect({ checks: __retainedForTests.checks().length, results: __retainedForTests.conclusions().map((item: any) => item.result),
          begins: requests.filter((request) => request.actionId === "management:begin").length }).toEqual({ checks: 0, results: ["notInstalled"], begins: 1 });
      });
      it.each([
        ["the computer has no instance", false, "notInstalled"],
        ["the computer installed it without asking and its facts prove it (V2.10 ①)", true, "installed"],
      ] as const)("begin is still on its way when the receipt is found gone and %s; begin then times out: settled from those facts without another press", async (_name, installedMeanwhile, result) => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "begin:demo" ? hold.wait(label) : undefined,
          operation: () => { throw new Error("[NOT_FOUND] no such operation"); } };
        const requests = wire(world);
        fixture.platform = "android"; fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        expect(writes(requests)).toEqual(["begin:screen-operation"]);
        if (installedMeanwhile) world.installed.set("demo", "screen-operation");
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        expect(writes(requests)).toEqual(["begin:screen-operation", "operation:screen-operation"]);
        hold.release("begin:demo", false);
        await settle(40);
        expect({ checks: __retainedForTests.checks().length, results: __retainedForTests.conclusions().map((item: any) => item.result),
          begins: requests.filter((request) => request.actionId === "management:begin").length }).toEqual({ checks: 0, results: [result], begins: 1 });
      });
      it.each([["control: ", 3], ["", 20]] as const)("%s%i results wait to be looked at; an install fails while the page is away; a read of another result lands: the failure is said on its row on return", async (_control, listed) => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-${String(++n).padStart(4, "0")}` as any);
        try {
          const many = Array.from({ length: listed + 1 }, (_, index) => marketItem(`p${index}`, `P${index}`));
          const failing = many[listed];
          const hold = holds();
          let armed = false, heldFrom = -1;
          const world: World = { ...fresh(), items: many, beginEnds: (ghostId) => ghostId === failing.ghostId ? "failed" : undefined,
            hold: (label: string) => {
              if (label === "answer" && armed) { heldFrom = world.installedReads; return undefined; }
              const read = label.startsWith("installed-") ? Number(label.slice(10)) : 0;
              return heldFrom >= 0 && (read === heldFrom + 1 || read === heldFrom + 2) ? hold.wait("last-read")
                : label === `begin:${failing.ghostId}` ? hold.wait("failing-begin") : undefined;
            } };
          wire(world);
          fixture.platform = "android"; fixture.realConfirmation = true;
          await act(async () => root.render(createElement(PluginsScreen)));
          await act(async () => fixture.props.get("segment").onChange("market"));
          await settle(14);
          for (let index = 0; index < listed; index++) {
            if (index === listed - 1) armed = true;
            await click(`plugins.market.install.${many[index].pluginId}`);
            await reviewConsents();
            await click("plugins.management.allow");
          }
          const waiting = () => __retainedForTests.conclusions().filter((item: any) => item.result === "succeeded" && !item.told).length;
          expect({ waiting: waiting(), lastStillRead: __retainedForTests.conclusions().at(-1)?.readback }).toEqual({ waiting: listed, lastStillRead: "pending" });
          await click(`plugins.market.install.${failing.pluginId}`);
          await leavePage();
          hold.release("failing-begin");
          await settle(30);
          expect(__retainedForTests.conclusions().map((item: any) => item.result).filter((result: string) => result === "failed")).toEqual(["failed"]);
          hold.release("last-read");
          await settle(30);
          await rerender();
          await act(async () => fixture.props.get("segment").onChange("market"));
          await settle(20);
          expect({ kept: __retainedForTests.conclusions().some((item: any) => item.result === "failed"), row: byId(`plugins.market.install.${failing.pluginId}`)?.textContent })
            .toEqual({ kept: true, row: "plugins.retry" });
        } finally { spy.mockRestore(); }
      });

      const stateOfChecks = () => ({ checks: __retainedForTests.checks().map((check: any) => check.state.outcome),
        results: __retainedForTests.conclusions().map((item: any) => item.result) });
      async function installFromMarketRow() {
        fixture.platform = "android"; fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
      }
      it("begin is still on its way when its lookup says NOT_FOUND; begin then arrives and is answered (a consent): the operation is still followed, and the consent is shown", async () => {
        const hold = holds();
        let arrived = false;
        const world: World = { ...fresh(), hold: (label: string) => label === "begin:demo" ? hold.wait(label) : undefined,
          operation: (operationId: string) => { if (!arrived) throw new Error("[NOT_FOUND] no such operation"); return consentFor(operationId, demo); } };
        const requests = wire(world);
        await installFromMarketRow();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        expect(writes(requests)).toEqual(["begin:screen-operation", "operation:screen-operation"]);
        expect(stateOfChecks()).toEqual({ checks: ["unknown"], results: [] });
        arrived = true;
        hold.release("begin:demo", true);
        await settle(40);
        expect({ ...stateOfChecks(), consentOnScreen: !!byId("plugins.management.allow") }).toEqual({ checks: ["confirmation"], results: [], consentOnScreen: true });
      });
      it("begin is still on its way when its lookup says NOT_FOUND; begin then arrives and is answered \"succeeded\": the result is the success", async () => {
        const hold = holds();
        const world: World = { ...fresh(), operation: () => { throw new Error("[NOT_FOUND] no such operation"); } };
        const requests = wire(world);
        const original = fixture.wire.getMockImplementation()!;
        fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => {
          const request = args?.[0];
          if (request?.actionId !== "management:begin") return original(device, channel, args, options);
          return transportSend(options, async () => {
            requests.push({ device, actionId: request.actionId, input: request.input });
            await hold.wait("begin");
            world.installed.set("demo", request.input.operationId);
            return { effects: [], result: { operationId: request.input.operationId, phase: "succeeded" } };
          });
        });
        await installFromMarketRow();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        hold.release("begin");
        await settle(40);
        expect(__retainedForTests.conclusions().map((item: any) => [item.result, item.readback]))
          .toEqual([["succeeded", "verified"]]);
      });
      it("begin is still queued when its lookup says NOT_FOUND; it is then refused before the write (known not sent): a plain failure", async () => {
        let dequeue!: () => void;
        const queued = new Promise<void>((resolve) => { dequeue = resolve; });
        const world: World = { ...fresh(), operation: () => { throw new Error("[NOT_FOUND] no such operation"); } };
        const requests = wire(world);
        const original = fixture.wire.getMockImplementation()!;
        fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => {
          if (args?.[0]?.actionId === "management:begin") { options?.preSend?.(); await queued; }
          return original(device, channel, args, options);
        });
        await installFromMarketRow();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        expect(writes(requests)).toEqual(["operation:screen-operation"]);
        await act(async () => { dequeue(); });
        await settle(40);
        expect({ written: writes(requests), results: __retainedForTests.conclusions().map((item: any) => item.result) })
          .toEqual({ written: ["operation:screen-operation"], results: ["failed"] });
      });
      it("begin's reply (running) is still out; the page is left; a lookup after a reconnect finds the consent; the late reply then arrives: \"Stop tracking\" is available", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "begin:demo" ? hold.wait(label) : undefined, beginEnds: () => "running" };
        const requests = wire(world);
        await installFromMarketRow();
        await leavePage();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        expect(writes(requests)).toEqual(["begin:screen-operation", "operation:screen-operation"]);
        expect(stateOfChecks()).toEqual({ checks: ["confirmation"], results: [] });
        await click("plugins.slotHolder.show");
        expect(byId("plugins.checks.stop")?.disabled).toBe(true);
        hold.release("begin:demo", true);
        await settle(40);
        const check: any = __retainedForTests.checks()[0];
        expect({ idle: check.controller.idle(), canStop: check.canStop, stopDisabled: byId("plugins.checks.stop")?.disabled })
          .toEqual({ idle: true, canStop: true, stopDisabled: false });
      });
      it("begin's reply (running) is still out; a lookup showed the consent; a later lookup says NOT_FOUND, no instance; begin's reply then arrives: settled from those facts, not left hanging", async () => {
        const hold = holds();
        let lookups = 0;
        const world: World = { ...fresh(), hold: (label: string) => label === "begin:demo" ? hold.wait(label) : undefined, beginEnds: () => "running",
          operation: (operationId: string) => { if (++lookups === 1) return consentFor(operationId, demo); throw new Error("[NOT_FOUND] no such operation"); } };
        wire(world);
        await installFromMarketRow();
        await leavePage();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        expect(stateOfChecks()).toEqual({ checks: ["unknown"], results: [] });
        hold.release("begin:demo", true);
        await settle(60);
        expect({ left: __retainedForTests.checks().length, results: __retainedForTests.conclusions().map((item: any) => item.result) })
          .toEqual({ left: 0, results: ["notInstalled"] });
      });
      it("begin is on its way; receipt gone; the facts have the instance without its record; begin then times out: \"Stop tracking\" becomes available", async () => {
        const hold = holds();
        const world: World = { ...fresh(), hold: (label: string) => label === "begin:demo" ? hold.wait(label) : undefined,
          operation: () => { throw new Error("[NOT_FOUND] no such operation"); },
          reply: (snapshot: any) => ({ ...snapshot, market: { ...snapshot.market, items: [], unavailableReason: "fetch failed" } }) };
        wire(world);
        await installFromMarketRow();
        world.installed.set("demo", "someone-else");
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(20);
        expect(__retainedForTests.checks().map((check: any) => [check.recordMissing, check.canStop, check.controller.idle()])).toEqual([[true, false, false]]);
        hold.release("begin:demo", false);
        await settle(40);
        const check: any = __retainedForTests.checks()[0];
        expect({ idle: check.controller.idle(), canStop: check.canStop }).toEqual({ idle: true, canStop: true });
      });
      it("an uninstall's begin is on its way; receipt gone (only \"Stop tracking\" is offered); begin then times out: \"Stop tracking\" can be pressed", async () => {
        let releaseBegin!: (ok: boolean) => void;
        const beginHeld = new Promise<boolean>((resolve) => { releaseBegin = resolve; });
        fixture.realManagement = true;
        fixture.wire.mockImplementation(async (_device: string, channel: string, args?: any[], options?: any) => transportSend(options, async () => {
          if (channel.endsWith(":manifest")) return { protocolVersion: 1, collections: [{ id: "plugins", actions: [{ id: "management:snapshot", label: "Manage" }] }] };
          const request = args?.[0] ?? {};
          if (request.actionId === "management:snapshot") return { effects: [], result: managementSnapshot(true) };
          if (request.actionId === "management:begin") { if (!(await beginHeld)) throw timeout(); return { effects: [], result: { operationId: request.input.operationId, phase: "running" } }; }
          if (request.actionId === "management:operation") throw new Error("[NOT_FOUND] no such operation");
          throw new Error("unexpected " + request.actionId);
        }));
        let management: any;
        function Probe({ online }: { online: boolean }) {
          management = usePluginManagement("mac", online, true, "probe");
          const checks = usePluginPendingChecks(() => online, true, ["mac"]);
          const conclusions = usePluginCheckConclusions();
          return createElement(PluginPendingChecksSheet, { visible: true, conclusions, isOnline: () => online, listed: () => true,
            lines: checks.map((check) => ({ key: check.operationId, entry: check.entry, who: check.who, check })),
            onDecide: () => false, onClose: () => {}, onShowInstalled: () => {} });
        }
        const render = async (online: boolean) => { await act(async () => root.render(createElement(Probe, { online }))); await settle(20); };
        await render(true);
        const slot = pluginManagementSlotFor();
        const token = slot.tryAcquire("uninstall", { name: "Demo", deviceId: "mac", deviceName: "Mac", instanceKey: demoGhost.instanceKey, ghostId: "demo" })!;
        await act(async () => { void management.controller.uninstall(demoGhost as any, pluginOperationHold(slot, token)); });
        await settle(20);
        await render(false);
        await render(true);
        expect({ status: (byId("plugins.checks")?.textContent ?? "").includes("plugins.checks.status.unprovable.uninstall.present"),
          verify: !!byId("plugins.checks.verify"), stopDisabled: byId("plugins.checks.stop")?.disabled }).toEqual({ status: true, verify: false, stopDisabled: true });
        await act(async () => { releaseBegin(false); });
        await settle(40);
        expect({ idle: management.controller.idle(), stopDisabled: byId("plugins.checks.stop")?.disabled }).toEqual({ idle: true, stopDisabled: false });
      });
      async function consentFromViewAndDecide(world: World) {
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        await click(`plugins.market.install.${demo.pluginId}`);
        world.operation = undefined;
        await click("plugins.slotHolder.show");
        await click("plugins.checks.verify");
        expect(sheet()).toContain("plugins.checks.status.awaitingYou");
        await click("plugins.checks.decide");
        expect(!!byId("plugins.management.allow")).toBe(true);
      }
      it.each([
        ["the computer drops and comes back", async () => { fixture.online = false; await rerender(); fixture.online = true; await rerender(); }],
        ["the app goes to the background and comes back", async () => { await appState("background"); await appState("active"); }],
      ] as const)("a consent opened with \"View and decide\" is on screen; %s: nothing is written for it; found again, it waits in the list for \"View and decide\"", async (_name, happens) => {
        const world: World = { ...fresh(), loseBegin: true, operation: () => { throw hostError("INVALID_RESPONSE"); } };
        const requests = wire(world);
        await consentFromViewAndDecide(world);
        const before = writes(requests).length;
        const written = () => writes(requests).slice(before).filter((write) => !write.startsWith("operation"));
        await happens();
        await settle(40);
        expect({ written: written(), consent: !!byId("plugins.management.allow"), waits: __retainedForTests.checks().map((check: any) => [check.state.outcome, check.awaitingYou]) })
          .toEqual({ written: [], consent: false, waits: [["confirmation", true]] });
        if (!byId("plugins.checks")) await click("plugins.slotHolder.show");
        await click("plugins.checks.decide");
        await reviewConsents();
        await click("plugins.management.allow");
        expect(written()).toEqual(["answer:screen-operation"]);
      });
      it("control: the market row's own consent is on screen; the computer drops and comes back: nothing is written, the consent is shown again", async () => {
        const world = fresh();
        const requests = wire(world);
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        expect(!!byId("plugins.management.allow")).toBe(true);
        const before = writes(requests).length;
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(40);
        expect({ written: writes(requests).slice(before).filter((write) => !write.startsWith("operation")), consent: !!byId("plugins.management.allow") }).toEqual({ written: [], consent: true });
      });
      it.each([
        ["the list's \"Check result\"", async () => { await click("plugins.slotHolder.show"); await click("plugins.checks.verify"); }],
        ["the computer drops and comes back", async () => { fixture.online = false; await rerender(); fixture.online = true; await rerender(); }],
      ] as const)("the market row's own consent is on screen; the app goes to the background and back, and the lookup on return is a protocol error (lookups stop, the row ends); then %s finds the consent again: nothing is written for it", async (_name, found) => {
        const world: World = fresh();
        const requests = wire(world);
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        expect(!!byId("plugins.management.allow")).toBe(true);
        world.operation = () => { throw hostError("INVALID_RESPONSE"); };
        await appState("background"); await appState("active");
        await settle(40);
        expect({ consent: !!byId("plugins.management.allow"), checks: __retainedForTests.checks().map((check: any) => [check.state.outcome, check.waiting]), banner: banner() })
          .toEqual({ consent: false, checks: [["unknown", true]], banner: expect.stringContaining("plugins.checks.waitingOne") });
        world.operation = undefined;
        const before = writes(requests).length;
        await found();
        await settle(40);
        expect({ written: writes(requests).slice(before).filter((write) => !write.startsWith("operation")), waits: __retainedForTests.checks().map((check: any) => [check.state.outcome, check.awaitingYou]) })
          .toEqual({ written: [], waits: [["confirmation", true]] });
      });
      it("two computers; Demo's consent on Mac is open from \"View and decide\"; Mac drops; the person opens Notes' consent on PC with \"View and decide\"; Mac comes back: nothing is written for Demo's consent", async () => {
        let n = 0;
        const spy = vi.spyOn(expoCrypto, "randomUUID").mockImplementation(() => `operation-000${++n}` as any);
        try {
          const world: World = { ...fresh(), loseBegin: true, operation: () => { throw hostError("INVALID_RESPONSE"); } };
          const requests = wire(world);
          fixture.platform = "android";
          fixture.realConfirmation = true;
          fixture.extraDevices = [{ deviceId: "pc", name: "PC", platform: "win32", remoteControlEnabled: true }];
          await act(async () => root.render(createElement(PluginsScreen)));
          await act(async () => fixture.props.get("segment").onChange("market"));
          await settle(14);
          await click(`plugins.market.install.${demo.pluginId}`);
          await click(`plugins.market.install.${demo.pluginId}`);
          await click("plugins.market.computer");
          await click("plugins.market.computer.pc");
          await click(`plugins.market.install.${notes.pluginId}`);
          await click(`plugins.market.install.${notes.pluginId}`);
          expect(__retainedForTests.checks().map((check: any) => [check.operationId, check.who.deviceId, check.waiting]))
            .toEqual([["operation-0001", "mac", true], ["operation-0002", "pc", true]]);
          world.operation = undefined;
          const inLine = (operationId: string, id: string) => element.querySelector(`[data-testid="plugins.checks.item.${operationId}"] [data-testid="${id}"]`) as HTMLButtonElement;
          const press = async (operationId: string, id: string) => { expect(inLine(operationId, id), `${id} of ${operationId}`).not.toBeNull(); expect(inLine(operationId, id).disabled).toBe(false);
            await act(async () => inLine(operationId, id).click()); await settle(20); };
          await click("plugins.slotHolder.show");
          await press("operation-0001", "plugins.checks.verify");
          await press("operation-0002", "plugins.checks.verify");
          await press("operation-0001", "plugins.checks.decide");
          fixture.offlineDevices.add("mac"); await rerender();
          if (!byId("plugins.checks")) await click("plugins.slotHolder.show");
          await press("operation-0002", "plugins.checks.decide");
          const before = writes(requests).length;
          fixture.offlineDevices.delete("mac"); await rerender();
          await settle(40);
          expect(writes(requests).slice(before).filter((write) => !write.startsWith("operation"))).toEqual([]);
        } finally { spy.mockRestore(); }
      });
      it("a consent opened with \"View and decide\" is on screen; Allow is pressed and its reply is lost; a later lookup finds a new consent (another request id): it waits for \"View and decide\", it is not put on screen by itself", async () => {
        const world: World = { ...fresh(), loseBegin: true, operation: () => { throw hostError("INVALID_RESPONSE"); } };
        const requests = wire(world);
        await consentFromViewAndDecide(world);
        world.loseAnswer = true; world.answerInstallsNothing = true;
        world.operation = (operationId: string) => ({ ...consentFor(operationId, demo), consent: { ...consentFor(operationId, demo).consent, requestId: "consent-2" } });
        const before = writes(requests).length;
        await reviewConsents();
        await click("plugins.management.allow");
        expect(__retainedForTests.checks().map((check: any) => check.state.outcome)).toEqual(["unknown"]);
        fixture.online = false; await rerender(); fixture.online = true; await rerender();
        await settle(40);
        const check: any = __retainedForTests.checks()[0];
        expect({ request: check.state.receipt?.consent?.requestId, written: writes(requests).slice(before).filter((write) => !write.startsWith("operation")),
          onScreenByItself: !!byId("plugins.management.allow"), waitsForViewAndDecide: check.controller.consentUnseen() })
          .toEqual({ request: "consent-2", written: ["answer:screen-operation"], onScreenByItself: false, waitsForViewAndDecide: true });
      });
      it("the market row's own consent was on screen; background and back, lookups stop (the row ends); the list's \"Check result\" finds the consent again: the row says it waits for the person, as the list does", async () => {
        const world: World = fresh();
        wire(world);
        fixture.platform = "android";
        fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${demo.pluginId}`);
        world.operation = () => { throw hostError("INVALID_RESPONSE"); };
        await appState("background"); await appState("active");
        await settle(40);
        world.operation = undefined;
        await click("plugins.slotHolder.show"); await click("plugins.checks.verify");
        await settle(40);
        const rowText = [...element.querySelectorAll("span")].map((span) => span.textContent).filter((text) => /^plugins\.market\.(waiting|installing|resultUnknownDetail)$/.test(text ?? ""));
        expect({ list: sheet().includes("plugins.checks.status.awaitingYou"), rowText }).toEqual({ list: true, rowText: ["plugins.market.waiting"] });
      });
      it.each([
        ["the row's own attempt", false],
        ["a pending check, through the list's \"Check result\"", true],
      ] as const)("%s sees the operation failed; the computer then restarts (receipt gone) and its record names this phone's operation: still failed, never opened", async (_name, viaCheck) => {
        const world: World = { ...fresh(), ...(viaCheck ? { loseAnswer: true } : {}) };
        const requests = wire(world);
        const original = fixture.wire.getMockImplementation()!;
        fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => {
          const reply: any = await original(device, channel, args, options);
          if (args?.[0]?.actionId === "management:answer" || (args?.[0]?.actionId === "management:operation" && world.installed.size))
            return { ...reply, result: { operationId: args![0].input.operationId, phase: "failed", errorCode: "PLUGIN_INSTALL_CHANGED" } };
          return reply;
        });
        await installAndAllow();
        if (viaCheck) {
          await click("plugins.slotHolder.show");
          await click("plugins.checks.verify");
        }
        await settle(30);
        expect(__retainedForTests.conclusions().map((item: any) => [item.result, item.readback])).toEqual([["failed", "none"]]);
        expect(world.installed.get("demo")).toBe("screen-operation");
        world.operation = () => { throw new Error("[NOT_FOUND] no such operation"); };
        const reads = lightReads(requests);
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(30);
        if (!byId("plugins.checks")) await click("plugins.slotHolder.show").catch(() => undefined);
        expect({ results: __retainedForTests.conclusions().map((item: any) => [item.result, item.readback]), checks: __retainedForTests.checks().length,
          readAfter: lightReads(requests) - reads, installed: !!byId("plugins.checks.showInstalled"), opened: openedIds(),
          lookups: writes(requests).filter((write) => write.startsWith("operation")).length >= (viaCheck ? 1 : 0) })
          .toEqual({ results: [["failed", "none"]], checks: 0, readAfter: 0, installed: false, opened: [], lookups: true });
      });
      it("Notes' consent is on screen; the page is left; the computer answers the cancel with its withdrawn consent, then cancelled: not a malformed reply, lookups go on, the install ends cancelled", async () => {
        const world = fresh();
        const requests = wire(world);
        let lookups = 0;
        const original = fixture.wire.getMockImplementation()!;
        fixture.wire.mockImplementation(async (device: string, channel: string, args?: any[], options?: any) => {
          const id = args?.[0]?.actionId;
          if (id === "management:cancel" || id === "management:operation") {
            return transportSend(options, async () => {
              requests.push({ device, actionId: id, input: args![0].input });
              const operationId = args![0].input.operationId;
              if (id === "management:operation") lookups += 1;
              const withdrawn = id === "management:cancel";
              return { effects: [], result: withdrawn ? { operationId, phase: "confirmation" } : { operationId, phase: "cancelled" } };
            });
          }
          return original(device, channel, args, options);
        });
        fixture.platform = "android"; fixture.realConfirmation = true;
        await act(async () => root.render(createElement(PluginsScreen)));
        await act(async () => fixture.props.get("segment").onChange("market"));
        await settle(14);
        await click(`plugins.market.install.${notes.pluginId}`);
        expect(!!byId("plugins.management.allow")).toBe(true);
        await leavePage();
        await settle(30);
        expect(writes(requests).filter((write) => write.startsWith("cancel"))).toHaveLength(1);
        expect(__retainedForTests.checks().map((check: any) => [check.state.errorCode ?? null, check.waiting])).toEqual([[null, false]]);
        await rerender();
        fixture.online = false; await rerender();
        fixture.online = true; await rerender();
        await settle(40);
        expect({ checks: __retainedForTests.checks().length, results: __retainedForTests.conclusions().map((item: any) => item.result),
          cancels: writes(requests).filter((write) => write.startsWith("cancel")).length }).toEqual({ checks: 0, results: ["cancelled"], cancels: 1 });
      });
    });

  });
});

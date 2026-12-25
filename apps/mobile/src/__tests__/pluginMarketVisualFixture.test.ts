import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-crypto", () => ({ randomUUID: () => "visual-operation" }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, Platform: { OS: "ios" } }));
vi.mock("@/auth/AuthContext", () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock("@/device-link/DeviceLinkContext", () => ({ useDeviceLink: () => ({}) }));
vi.mock("@/device-link/revokedDevicesStore", () => ({ useRevokedDevices: () => null }));
const driver = vi.hoisted(() => ({ raceLookups: false }));
vi.mock("@/plugins/usePluginManagement", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/plugins/usePluginManagement")>();
  return { ...actual, __adoptPendingCheckForVisualMock: (...args: Parameters<typeof actual.__adoptPendingCheckForVisualMock>) => {
    actual.__adoptPendingCheckForVisualMock(...args);
    if (!driver.raceLookups) return;
    const controller = args[0];
    let again = true;
    controller.subscribe(() => {
      const state = controller.getState();
      if (again && state.outcome === "unknown" && !state.busy) { again = false; void controller.reconcile(); }
    });
  } };
});
import { PLUGIN_MARKET_VISUAL_SCENARIOS, pluginMarketVisualDemoIds, pluginMarketVisualManagement, resetPluginMarketVisualComputer,
  setPluginMarketVisualScenario } from "@/debug/pluginMarketVisualFixture";
import { isPluginMarketSourceIdentity, parsePluginManagementDetail, parsePluginManagementReceipt, parsePluginManagementSnapshot } from "@/plugins/pluginManagementTypes";
import { parsePluginMarketPage } from "@/plugins/pluginMarketCatalog";
import { declaredPluginConsent, pluginConsentAllowance } from "@/plugins/pluginConsentAllowance";
import { seedPluginChecksForVisualMock } from "@/debug/pluginChecksVisualFixture";
import { __retainedForTests } from "@/plugins/usePluginManagement";
import { __testing as slotTesting } from "@/plugins/pluginManagementSlot";

const PLUGIN = "demo-market/demo-uncertain-sync";
const INSTANCE = "_root__demo-uncertain-sync";
const begin = (operationId: string) => () => pluginMarketVisualManagement("management:begin",
  { operationId, kind: "install", pluginId: PLUGIN, expectedReleaseId: "demo-uncertain-sync@1.4.2" });
const lookup = (operationId: string) => pluginMarketVisualManagement("management:operation", { operationId }) as { result: { phase: string } };
const snapshot = () => pluginMarketVisualManagement("management:snapshot", { read: "installed" });
afterEach(() => { setPluginMarketVisualScenario("normal", true); });

describe("mock market pending-check scenarios", () => {
  it("secondConsent: the first Allow is followed by a second consent of the same operation; the second Allow goes on", () => {
    expect(setPluginMarketVisualScenario("secondConsent", true)).toBe(true);
    const operationId = "op-second";
    pluginMarketVisualManagement("management:begin", { operationId, kind: "install",
      pluginId: "demo-market/demo-vault-bridge", expectedReleaseId: "demo-vault-bridge@1.4.2" });
    const consent = () => {
      for (let i = 0; i < 4; i++) {
        const receipt = (pluginMarketVisualManagement("management:operation", { operationId }) as { result: any }).result;
        if (receipt.phase === "confirmation") return receipt.consent;
      }
      return undefined;
    };
    const answer = (requestId: string) => pluginMarketVisualManagement("management:answer", { operationId, requestId, confirmed: true });
    const first = consent()!;
    answer(first.requestId);
    const second = consent()!;
    expect({ requestId: second.requestId, first: first.initiator, second: second.initiator })
      .toEqual({ requestId: `${first.requestId}-2`, first: "user", second: "agent" });
    answer(second.requestId);
    let phase = "";
    for (let i = 0; i < 6 && phase !== "succeeded"; i++) phase = lookup(operationId).result.phase;
    expect(phase).toBe("succeeded");
  });
  it("readbackFailed: the two installed reads after an install commits fail, then the plugin is read", () => {
    expect(setPluginMarketVisualScenario("readbackFailed", true)).toBe(true);
    const operationId = "op-readback";
    pluginMarketVisualManagement("management:begin", { operationId, kind: "install",
      pluginId: "demo-market/demo-agenda", expectedReleaseId: "demo-agenda@1.4.2" });
    expect(snapshot).not.toThrow();
    const consent = (lookup(operationId).result as { consent?: { requestId: string } }).consent;
    pluginMarketVisualManagement("management:answer", { operationId, requestId: consent!.requestId, confirmed: true });
    let phase = "";
    for (let poll = 0; poll < 10 && phase !== "succeeded"; poll++) phase = lookup(operationId).result.phase;
    expect(phase).toBe("succeeded");
    for (let read = 0; read < 2; read++) expect(snapshot).toThrow(/TIMEOUT/);
    const read = snapshot() as { result: { ghosts: Array<{ manifest: { id: string } }> } };
    expect(read.result.ghosts.map((ghost) => ghost.manifest.id)).toContain("demo-agenda");
  });
  it.each([["lateConsent", "confirmation"], ["lateResult", "succeeded"], ["unreadResult", "succeeded"]] as const)(
    "%s: begin's reply lost, a protocol error first, then %s", (scenario, phase) => {
      expect(setPluginMarketVisualScenario(scenario, true)).toBe(true);
      const operationId = `op-${scenario}`;
      expect(begin(operationId)).toThrow(/TIMEOUT/);
      expect(() => lookup(operationId)).toThrow(/INVALID_RESPONSE/);
      expect(lookup(operationId).result.phase).toBe(phase);
      if (scenario === "unreadResult") {
        expect(snapshot).toThrow(/TIMEOUT/);
        expect(snapshot).not.toThrow();
      } else expect(snapshot).not.toThrow();
      if (phase === "succeeded") {
        pluginMarketVisualManagement("management:begin", { operationId: `rm-${scenario}`, kind: "uninstall" }, INSTANCE);
        expect(lookup(`rm-${scenario}`).result.phase).toBe("succeeded");
      }
    });
});

describe("pending-check states from cindy://plugins?checks=<state>", () => {
  const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
  afterEach(() => { __retainedForTests.clear(); slotTesting.reset(); });
  it.each([
    ["running", (checks: any[]) => expect(checks.map((c) => [c.state.outcome, c.waiting])).toEqual([["running", false]])],
    ["waiting", (checks: any[]) => expect(checks.map((c) => c.waiting)).toEqual([true])],
    ["offline", (checks: any[]) => expect(checks.map((c) => c.who.deviceId)).toEqual(["cindy-visual-mock-away"])],
    ["many", (checks: any[]) => expect(checks).toHaveLength(2)],
  ] as const)("%s", async (state, assert) => {
    const after = await seedPluginChecksForVisualMock(state);
    await flush();
    expect(after).toBeTypeOf("function");
    assert(__retainedForTests.checks());
  });
  it.each([
    ["awaitingYou", () => expect(__retainedForTests.checks().map((c) => c.awaitingYou)).toEqual([true])],
    ["succeeded", () => expect(__retainedForTests.conclusions().map((c) => [c.result, c.readback])).toEqual([["succeeded", "verified"]])],
    ["unread", () => expect(__retainedForTests.conclusions().map((c) => [c.result, c.readback])).toEqual([["succeeded", "failed"]])],
    ["failed", () => expect(__retainedForTests.conclusions().map((c) => c.result)).toEqual(["failed"])],
    ["untracked", () => expect(__retainedForTests.checks()).toEqual([])],
  ] as const)("%s, after the list opened", async (state, assert) => {
    const after = await seedPluginChecksForVisualMock(state);
    await flush();
    expect(__retainedForTests.checks()).toHaveLength(1);
    after!();
    await flush();
    assert();
    if (state === "succeeded" || state === "unread") {
      pluginMarketVisualManagement("management:begin", { operationId: `rm-${state}`, kind: "uninstall" }, "_root__demo-agenda");
      lookup(`rm-${state}`);
    }
  });
});

describe("more pending-check states from cindy://plugins?checks=<state>", () => {
  const flush = async () => { for (let i = 0; i < 80; i++) await Promise.resolve(); };
  afterEach(() => { __retainedForTests.clear(); slotTesting.reset(); resetPluginMarketVisualComputer(); });
  const ended = () => __retainedForTests.conclusions().map((c) => [c.entry, c.result, c.readback]);
  it.each([
    ["readingBack", () => expect(ended()).toEqual([["market-install", "succeeded", "pending"]])],
    ["changed", () => expect(ended()).toEqual([["market-install", "succeeded", "unconfirmed"]])],
    ["uninstalled", () => expect(ended()).toEqual([["uninstall", "succeeded", "none"]])],
    ["updateGone", () => expect(ended()).toEqual([["update", "installed", "verified"]])],
    ["updateGoneUnattributed", () => expect(ended()).toEqual([["update", "mismatch", "none"]])],
    ["unprovableUninstall", () => expect(__retainedForTests.checks().map((c) => [c.entry, c.unprovable])).toEqual([["uninstall", { present: true }]])],
    ["reinstalled", () => expect(ended()).toEqual([["market-install", "succeeded", "unconfirmed"]])],
    ["legacyHost", () => expect(ended()).toEqual([["market-install", "succeeded", "legacy"]])],
    ["goneSince", () => expect(ended()).toEqual([["market-install", "succeeded", "gone"]])],
    ["catalogAhead", () => expect(ended()).toEqual([["market-install", "succeeded", "verified"]])],
    ["recordMissing", () => expect({ ended: ended(), checks: __retainedForTests.checks().map((c) => [c.entry, c.recordMissing]) }).toEqual({ ended: [], checks: [["market-install", true]] })],
  ] as const)("%s, after the list opened", async (state, assert) => {
    const after = await seedPluginChecksForVisualMock(state);
    await flush();
    expect(__retainedForTests.checks()).toHaveLength(1);
    after!();
    await flush();
    assert();
  });
  it.each(["recordMissing", "legacyHost"] as const)("a market scenario after checks=%s answers as a current computer that can read its market", async (seed) => {
    const after = await seedPluginChecksForVisualMock(seed);
    await flush();
    after!();
    await flush();
    expect(setPluginMarketVisualScenario("normal", true)).toBe(true);
    const read = pluginMarketVisualManagement("management:snapshot", { read: "installed" }) as
      { result: { market: { unavailableReason: string | null; items: Array<{ sourceType: string; ghostId: string; installState: string; installedOperationAttribution?: string }> } } };
    const installed = read.result.market.items.find((item) => item.ghostId === "demo-agenda");
    expect({ unavailableReason: read.result.market.unavailableReason, serverRecords: read.result.market.items.some((item) => item.sourceType === "server"),
      installed: installed && [installed.installState, installed.installedOperationAttribution] })
      .toEqual({ unavailableReason: null, serverRecords: true, installed: ["installed", "self"] });
  });
  it.each([["control: ", "normal"], ["", "readbackFailed"], ["", "unreadResult"], ["", "hold"]] as const)(
    "%smarket=%s, then checks=succeeded: done, with its instance read", async (_control, scenario) => {
      expect(setPluginMarketVisualScenario(scenario, true)).toBe(true);
      const after = await seedPluginChecksForVisualMock("succeeded");
      await flush();
      after!();
      await flush();
      expect({ ended: __retainedForTests.conclusions().map((c) => [c.result, c.readback]), checks: __retainedForTests.checks().length })
        .toEqual({ ended: [["succeeded", "verified"]], checks: 0 });
    });
  it.each([
    ["results", [["market-install", "succeeded", "verified"], ["market-install", "succeeded", "verified"]], 0],
    ["attention", [["market-install", "succeeded", "verified"]], 1],
  ] as const)("%s: two records, after the list opened", async (state, concluded, waiting) => {
    const after = await seedPluginChecksForVisualMock(state);
    await flush();
    expect(__retainedForTests.checks()).toHaveLength(2);
    after!();
    await flush();
    expect({ ended: ended(), waiting: __retainedForTests.checks().length }).toEqual({ ended: concluded, waiting });
  });
  it.each([false, true])("decideBlocked: the consent waits for this phone while another operation holds the computer (immediate lookups: %s)", async (race) => {
    driver.raceLookups = race;
    try { await seedPluginChecksForVisualMock("decideBlocked"); } finally { driver.raceLookups = false; }
    await flush();
    const checks = __retainedForTests.checks();
    expect(checks.map((c) => [c.who.name, c.awaitingYou])).toEqual([["Demo Agenda", true], ["Demo Device Simulator", false]]);
    expect(checks[0]!.decide()).toBe(false);
  });
});

describe("the mock computer speaks the protocol in every market scenario", () => {
  const ok = (value: unknown) => (value as { result: unknown }).result;
  it.each(PLUGIN_MARKET_VISUAL_SCENARIOS)("%s", (name) => {
    setPluginMarketVisualScenario(name, true);
    const read = (input: Record<string, unknown>) => {
      try { return ok(pluginMarketVisualManagement("management:snapshot", input)); }
      catch (error) {
        expect(["readFailed", "unreadResult", "outdated"]).toContain(name);
        return name === "outdated" ? undefined : ok(pluginMarketVisualManagement("management:snapshot", input));
      }
    };
    const page = read({ read: "catalog", query: { scope: "all", limit: 100 } });
    if (page !== undefined) {
      const parsed = parsePluginMarketPage(page);
      for (const item of parsed.items) if (item.sourceIdentity !== undefined) expect(isPluginMarketSourceIdentity(item.sourceIdentity), item.pluginId).toBe(true);
      for (const item of parsed.items.filter((entry) => entry.sourceType !== "server" && !entry.sourceIdentity)) expect(item.name).toMatch(/Legacy/);
    }
    const snapshot = parsePluginManagementSnapshot(read({ read: "installed" }) ?? read({}));
    for (const pluginId of pluginMarketVisualDemoIds()) {
      let value: unknown;
      try { value = ok(pluginMarketVisualManagement("management:market-detail", { pluginId })); }
      catch { expect(["updateReadFailed", "detailReadFailed"]).toContain(name); continue; }
      const detail = parsePluginManagementDetail(value);
      expect(detail.pluginId).toBe(pluginId);
      if (detail.sourceType !== "server" && !/Legacy/.test(detail.name)) expect(isPluginMarketSourceIdentity(detail.sourceIdentity), pluginId).toBe(true);
      if (detail.installedSourceId !== undefined) expect(detail.installedSourceId, pluginId).toMatch(/^[A-Za-z0-9_-]{22}$/);
      const installedNow = detail.installState === "installed" || detail.installState === "update-available";
      expect(detail.installedOperationAttribution, pluginId).toBe(installedNow ? detail.installedOperationId ? "self" : "unattributed" : undefined);
      if (!installedNow) expect(detail.installedOperationId, pluginId).toBeUndefined();
    }
    for (const item of snapshot.market.items) {
      const installed = snapshot.ghosts.find((ghost) => ghost.manifest.id === item.ghostId);
      if (installed ? item.installState !== "update-available" : item.installState !== "not-installed") continue;
      if (installed && name === "updateSourceChanged") continue;
      let detail;
      try { detail = parsePluginManagementDetail(ok(pluginMarketVisualManagement("management:market-detail", { pluginId: item.pluginId }))); }
      catch { continue; }
      const operationId = `protocol-${name}-${item.ghostId}`;
      try {
        pluginMarketVisualManagement("management:begin", { operationId, kind: "install", pluginId: item.pluginId,
          expectedReleaseId: detail.releaseId }, installed?.instanceKey);
      } catch { }
      for (let i = 0; i < 4; i++) {
        let receipt;
        try { receipt = parsePluginManagementReceipt(ok(pluginMarketVisualManagement("management:operation", { operationId })), operationId); }
        catch { continue; }
        if (receipt.consent) {
          const allowance = pluginConsentAllowance({ kind: installed ? "update" : "install", deviceId: "mock", pluginId: detail.pluginId,
            ghostId: detail.ghostId, version: detail.version, releaseId: detail.releaseId, sourceType: detail.sourceType,
            source: detail.sourceIdentity ?? null }, declaredPluginConsent(receipt.consent, "mock"));
          expect(allowance.allow, `${item.pluginId}: ${JSON.stringify(allowance)}`).toBe(!/Legacy/.test(detail.name) || detail.sourceType === "server");
          pluginMarketVisualManagement("management:answer", { operationId, requestId: receipt.consent.requestId, confirmed: false });
          break;
        }
        if (["succeeded", "failed", "cancelled"].includes(receipt.phase)) break;
      }
    }
  });
});

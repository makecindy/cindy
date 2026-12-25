import { createPluginManagementClient, type PluginManagementInvoke } from "@/plugins/pluginManagementClient";
import { createPluginManagementController } from "@/plugins/pluginManagementController";
import { pluginManagementSlotFor, pluginOperationHold } from "@/plugins/pluginManagementSlot";
import { __adoptPendingCheckForVisualMock } from "@/plugins/usePluginManagement";
import { REMOTE_RESOURCE_INVOKE_CHANNEL, REMOTE_RESOURCE_MANIFEST_CHANNEL } from "@cindy/device-link";
import { pluginMarketVisualHoldsInstalledReads, pluginMarketVisualManagement, resetPluginMarketVisualComputer,
  rescriptVisualCheckOperation, scriptVisualCheckOperation, withPluginManagementManifest, type VisualCheckBehavior } from "@/debug/pluginMarketVisualFixture";
import type { PluginSlotEntry } from "@/plugins/pluginManagementSlot";

export type VisualCheckState = "running" | "waiting" | "offline" | "awaitingYou" | "succeeded" | "unread" | "failed" | "untracked" | "many"
  | "readingBack" | "changed" | "uninstalled" | "decideBlocked" | "unprovableUninstall" | "updateGone"
  | "reinstalled" | "goneSince" | "catalogAhead" | "legacyHost" | "recordMissing" | "results" | "attention" | "updateGoneUnattributed";
export const VISUAL_CHECK_STATES: VisualCheckState[] = ["running", "waiting", "offline", "awaitingYou", "succeeded", "unread", "failed", "untracked", "many",
  "readingBack", "changed", "uninstalled", "decideBlocked", "unprovableUninstall", "updateGone", "reinstalled", "goneSince", "catalogAhead", "legacyHost",
  "recordMissing", "results", "attention", "updateGoneUnattributed"];
const AWAY_DEVICE = { deviceId: "cindy-visual-mock-away", deviceName: "CINDY Away Mock Mac" };
const MAC = { deviceId: "cindy-visual-mock-mac", deviceName: "CINDY Mock Mac" };
let seeded = 0;
const invoke: PluginManagementInvoke = async (_deviceId, channel, args = [], options) => {
  options?.preSend?.();
  options?.onRequestWritten?.();
  if (channel === REMOTE_RESOURCE_MANIFEST_CHANNEL) return withPluginManagementManifest({ collections: [] }) as never;
  const request = args[0] as { actionId?: string; input?: Record<string, unknown>; resourceRef?: { id?: string } } | undefined;
  if (request?.actionId === "management:snapshot" && request.input?.read === "installed" && pluginMarketVisualHoldsInstalledReads())
    return new Promise<never>(() => {});
  const value = channel === REMOTE_RESOURCE_INVOKE_CHANNEL
    ? pluginMarketVisualManagement(request?.actionId, request?.input, request?.resourceRef?.id) : undefined;
  if (value === undefined) throw new Error("[UNSUPPORTED] visual mock");
  return value as never;
};
async function seedOne(plugin: { id: string; name: string }, behavior: VisualCheckBehavior, target = MAC,
  entry: Extract<PluginSlotEntry, "market-install" | "update" | "uninstall"> = "market-install") {
  const n = ++seeded;
  const operationId = `visual-check-${n}`;
  scriptVisualCheckOperation(operationId, behavior);
  const client = createPluginManagementClient({ invoke, deviceId: target.deviceId });
  const controller = createPluginManagementController(client, { snapshotRead: "installed", createOperationId: () => operationId });
  await controller.refresh();
  const detail = await client.detail(`demo-market/${plugin.id}`);
  const instance = entry === "market-install" ? undefined : controller.getState().snapshot?.ghosts.find((ghost) => ghost.manifest.id === plugin.id);
  if (entry !== "market-install" && !instance) return undefined;
  const slot = pluginManagementSlotFor();
  const token = slot.tryAcquire(entry, { name: plugin.name, deviceId: target.deviceId, deviceName: target.deviceName,
    pluginId: detail.pluginId, ghostId: detail.ghostId, ...(instance ? { instanceKey: instance.instanceKey } : {}) });
  if (!token) return undefined;
  const hold = pluginOperationHold(slot, token);
  const started = entry === "uninstall" ? controller.uninstall(instance!, hold) : controller.install(detail, instance, hold);
  __adoptPendingCheckForVisualMock(controller, invoke, `visual-check:${n}`);
  await started;
  if (behavior !== "running") await controller.reconcile();
  return controller;
}
const AGENDA = { id: "demo-agenda", name: "Demo Agenda" };
const SIMULATOR = { id: "demo-device-simulator", name: "Demo Device Simulator" };
const READING = { id: "demo-reading-list", name: "Demo Reading List" };
const WEATHER = { id: "demo-weather-board", name: "Demo Weather Board" };
export async function seedPluginChecksForVisualMock(state: string): Promise<(() => void) | undefined> {
  if (!VISUAL_CHECK_STATES.includes(state as VisualCheckState)) return undefined;
  resetPluginMarketVisualComputer();
  const one = (behavior: VisualCheckBehavior, target = MAC) => seedOne(AGENDA, behavior, target);
  switch (state as VisualCheckState) {
    case "uninstalled": { const c = await seedOne(WEATHER, "succeeded", MAC, "uninstall"); return () => { void c?.reconcile(); }; }
    case "unprovableUninstall": { const c = await seedOne(WEATHER, "gone", MAC, "uninstall"); return () => { void c?.reconcile(); }; }
    case "updateGone": { const c = await seedOne(READING, "gone", MAC, "update"); return () => { void c?.reconcile(); }; }
    case "updateGoneUnattributed": { const c = await seedOne(READING, "goneUnattributed", MAC, "update"); return () => { void c?.reconcile(); }; }
    case "decideBlocked": {
      const c = await one("waiting");
      await seedOne(SIMULATOR, "running");
      const operationId = c?.getState().operationId;
      if (operationId) rescriptVisualCheckOperation(operationId, "consent");
      await c?.reconcile();
      return () => {};
    }
    case "running": await one("running"); return () => {};
    case "waiting": await one("waiting"); return () => {};
    case "offline": await one("running", AWAY_DEVICE); return () => {};
    case "many": await one("waiting"); await seedOne(SIMULATOR, "running"); return () => {};
    case "recordMissing": { const c = await one("goneUnread"); return () => { void c?.reconcile(); }; }
    case "results": { const a = await one("succeeded"); const b = await seedOne(SIMULATOR, "succeeded"); return () => { void a?.reconcile(); void b?.reconcile(); }; }
    case "attention": { const a = await one("succeeded"); await seedOne(SIMULATOR, "waiting"); return () => { void a?.reconcile(); }; }
    case "untracked": { const c = await one("waiting"); return () => { c?.untrack(); }; }
    default: {
      const behavior: Record<string, VisualCheckBehavior> = { awaitingYou: "consent", succeeded: "succeeded", unread: "unread", failed: "failed",
        readingBack: "readingBack", changed: "changed", reinstalled: "reinstalled", goneSince: "uninstalledAfter", catalogAhead: "catalogAhead",
        legacyHost: "legacyHost" };
      const c = await one(behavior[state]);
      return () => { void c?.reconcile(); };
    }
  }
}

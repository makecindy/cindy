import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { usePluginPromptReads } from './PluginPromptReadsContext';
import { AppState } from "react-native";
import { useAuth } from "@/auth/AuthContext";
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from "@/auth/authOwnerGeneration";
import { startFocusedTopicSubscription } from "@/device-link/focusedTopicSubscription";
import { useDeviceLinkPeerConnection } from "@/device-link/deviceLinkStateStore";
import { useDeviceLinkActions } from "@/device-link/useDeviceLinkActions";
import { createPluginManagementClient, type PluginManagementInvoke } from "./pluginManagementClient";
import {
  createPluginManagementController,
  nextDetachedStep,
  type PluginManagementController,
  type PluginManagementState,
} from "./pluginManagementController";
import { pluginMarketIncomplete, pluginOperationOpens } from "./pluginOperationOpens";
import { pluginSlotOwnerKey, samePluginSlotHolder, setPluginPendingCheckSource, type PluginSlotEntry, type PluginSlotHolder } from "./pluginManagementSlot";
import type { ManagedMarketDetail } from "./pluginManagementTypes";

interface ManagementEntry {
  controller: PluginManagementController;
  listener?: (value: PluginManagementState) => void;
  owner: ReturnType<typeof getMobileAuthOwner>;
  ownerKey: string;
  invoke: PluginManagementInvoke;
  dead: boolean;
  stopWatching?: () => void;
  settling?: unknown;
  review?: () => void;
  lastCheck?: ReturnType<PluginManagementController["pendingCheck"]>;
  concluded?: string;
  snapshotRead?: "installed";
  viewers: number;
}
const retained = new Map<string, ManagementEntry>();
const entries = new Set<ManagementEntry>();

export interface PluginCheckConclusion {
  operationId: string;
  entry: PluginSlotEntry;
  who: PluginSlotHolder;
  result: "succeeded" | "failed" | "cancelled" | "installed" | "notInstalled" | "mismatch" | "legacy";
  errorCode?: string | null;
  readback: "pending" | "verified" | "gone" | "unconfirmed" | "legacy" | "failed" | "none";
  shown?: boolean;
  told?: boolean;
}
export function pluginConclusionSettled(conclusion: Pick<PluginCheckConclusion, "readback" | "result">): boolean {
  return unconfirmedResult(conclusion)
    || conclusion.readback === "verified" || conclusion.readback === "gone" || conclusion.readback === "unconfirmed" || conclusion.readback === "legacy";
}
const unconfirmedResult = (conclusion: Pick<PluginCheckConclusion, "result">) =>
  conclusion.result === "notInstalled" || conclusion.result === "mismatch" || conclusion.result === "legacy";
export function pluginConclusionListed(conclusion: PluginCheckConclusion): boolean {
  if (conclusion.told) return false;
  return unconfirmedResult(conclusion) || (conclusion.readback !== "none" && (conclusion.result === "succeeded" || conclusion.result === "installed"));
}
const CONCLUSIONS_KEPT = 20;
let conclusions: Array<PluginCheckConclusion & { ownerKey: string; seq: number }> = [];
let conclusionSeq = 0;

export interface PluginPendingCheck {
  operationId: string;
  entry: PluginSlotEntry;
  who: PluginSlotHolder;
  detail?: ManagedMarketDetail;
  waiting: boolean;
  state: PluginManagementState;
  shown: boolean;
  awaitingYou: boolean;
  unprovable?: { present: boolean; pagesApproved?: boolean };
  recordMissing?: boolean;
  verify(): Promise<void>;
  decide(): boolean;
  view(): () => void;
  controller: PluginManagementController;
  stop(): boolean;
  canStop: boolean;
}

let version = 0;
const checkListeners = new Set<() => void>();
const notifyChecks = () => { version += 1; checkListeners.forEach((listener) => listener()); };
let cached: { version: number; ownerKey: string; list: PluginPendingCheck[] } | undefined;
function pendingChecksOf(ownerKey: string): PluginPendingCheck[] {
  if (cached && cached.version === version && cached.ownerKey === ownerKey) return cached.list;
  const list: PluginPendingCheck[] = [];
  for (const entry of entries) {
    if (entry.dead || entry.ownerKey !== ownerKey) continue;
    const check = entry.controller.pendingCheck();
    if (!check) continue;
    const controller = entry.controller;
    const gone = AFTER_RECEIPT_GONE[check.entry] === "unprovable" ? controller.currentMissingReceiptFacts() : null;
    const now = gone && check.who.instanceKey ? gone.ghosts.find((ghost) => ghost.instanceKey === check.who.instanceKey) : undefined;
    const facts = AFTER_RECEIPT_GONE[check.entry] === "facts" ? controller.currentMissingReceiptFacts() : null;
    const recordMissing = !!facts && (() => { const opens = pluginOperationOpens(check, { ghosts: facts.ghosts, market: facts.market.items, incomplete: pluginMarketIncomplete(facts.market, check.detail) });
      return !opens.open && opens.reason === "unread"; })();
    list.push({ ...check, state: controller.getState(), shown: !!entry.listener, controller,
      ...(gone ? { unprovable: { present: !!now, ...(check.entry === "page-approval" && now ? { pagesApproved: now.uiCapabilityApproved === true } : {}) } } : {}),
      ...(recordMissing ? { recordMissing } : {}),
      get awaitingYou() { return controller.consentUnseen(); },
      canStop: controller.idle(),
      verify: async () => { entry.settling = undefined; await controller.reconcile(); },
      decide: () => controller.ensureHold(),
      view: () => {
        entry.viewers += 1;
        notifyChecks();
        let done = false;
        return () => { if (done) return; done = true; entry.viewers -= 1; notifyChecks(); entry.review?.(); };
      },
      stop: () => controller.untrack() });
  }
  cached = { version, ownerKey, list };
  return list;
}
setPluginPendingCheckSource({
  blocks: (ownerKey, who, self) => pendingChecksOf(ownerKey).some((check) => check.operationId !== self && samePluginSlotHolder(check.who, who)),
  subscribe: (listener) => { checkListeners.add(listener); return () => { checkListeners.delete(listener); }; },
  version: () => version,
});

function conclude(entry: { ownerKey: string }, conclusion: PluginCheckConclusion) {
  const next = [...conclusions.filter((item) => item.operationId !== conclusion.operationId),
    { ...conclusion, ownerKey: entry.ownerKey, seq: ++conclusionSeq }];
  let extra = next.filter((item) => !pluginConclusionListed(item)).length - CONCLUSIONS_KEPT;
  conclusions = extra <= 0 ? next : next.filter((item) => pluginConclusionListed(item) || extra-- <= 0);
  for (const operationId of [...readbacks.keys()]) if (!conclusions.some((item) => item.operationId === operationId)) readbacks.delete(operationId);
  notifyChecks();
}
type Finished = NonNullable<ManagementEntry["lastCheck"]>;
interface Readback { owner: ReturnType<typeof getMobileAuthOwner>; ownerKey: string; invoke: PluginManagementInvoke; snapshotRead?: "installed"; check: Finished; reads: number }
const readbacks = new Map<string, Readback>();
const reachable = new Map<string, { by: Set<symbol>; edges: number }>();
const reachableNow = (deviceId: string) => (reachable.get(deviceId)?.by.size ?? 0) > 0;
async function readBack(operationId: string): Promise<void> {
  const job = readbacks.get(operationId);
  const before = conclusions.find((item) => item.operationId === operationId);
  if (!job || !before) return;
  const read = ++job.reads;
  const deviceId = job.check.who.deviceId;
  const issued = { reachable: reachableNow(deviceId), edges: reachable.get(deviceId)?.edges ?? 0 };
  const current = () => isMobileAuthOwnerCurrent(job.owner) && readbacks.get(operationId) === job && job.reads === read;
  const latest = () => conclusions.find((item) => item.operationId === operationId) ?? before;
  conclude(job, { ...before, readback: "pending" });
  let opens: ReturnType<typeof pluginOperationOpens> | undefined;
  try {
    const snapshot = await createPluginManagementClient({ invoke: job.invoke, deviceId, isCurrent: current })
      .snapshot(job.snapshotRead);
    if (!current()) return;
    opens = pluginOperationOpens(job.check, { ghosts: snapshot.ghosts, market: snapshot.market.items, incomplete: pluginMarketIncomplete(snapshot.market, job.check.detail) });
  } catch {
    if (!current()) return;
  }
  const answer = !opens ? undefined : opens.open ? "verified" : opens.reason === "unread" ? undefined : opens.reason;
  if (answer) {
    conclude(job, { ...latest(), readback: answer });
    readbacks.delete(operationId);
    return;
  }
  if (reachableNow(deviceId) && (!issued.reachable || (reachable.get(deviceId)?.edges ?? 0) !== issued.edges)) { void readBack(operationId); return; }
  conclude(job, { ...latest(), readback: "failed" });
}
function startReadback(entry: ManagementEntry, check: Finished) {
  readbacks.set(check.operationId, { owner: entry.owner, ownerKey: entry.ownerKey, invoke: entry.invoke, snapshotRead: entry.snapshotRead, check, reads: 0 });
  void readBack(check.operationId);
}
function setReadbackAvailable(reporter: symbol, deviceId: string, up: boolean) {
  let entry = reachable.get(deviceId);
  if (!entry) { entry = { by: new Set(), edges: 0 }; reachable.set(deviceId, entry); }
  if (entry.by.has(reporter) === up) return;
  if (!up) { entry.by.delete(reporter); return; }
  entry.by.add(reporter);
  if (entry.by.size !== 1) return;
  entry.edges += 1;
  for (const [operationId, job] of [...readbacks]) {
    if (job.check.who.deviceId !== deviceId || !isMobileAuthOwnerCurrent(job.owner)) continue;
    if (conclusions.find((item) => item.operationId === operationId)?.readback === "failed") void readBack(operationId);
  }
}
const computerOnline = new Map<string, boolean>();
function noteComputerOnline(deviceId: string, online: boolean) {
  const before = computerOnline.get(deviceId);
  computerOnline.set(deviceId, online);
  if (online || before !== true) return;
  for (const [operationId, job] of [...readbacks]) {
    if (job.check.who.deviceId !== deviceId) continue;
    const conclusion = conclusions.find((item) => item.operationId === operationId);
    if (conclusion?.readback !== "pending") continue;
    job.reads += 1;
    conclude(job, { ...conclusion, readback: "failed" });
  }
}
function clearReadbackAvailability(reporter: symbol) { for (const entry of reachable.values()) entry.by.delete(reporter); }
export function retryPluginCheckReadback(operationId: string): void {
  if (readbacks.has(operationId)) void readBack(operationId);
}
function markTold(operationId: string, change: Partial<PluginCheckConclusion> = {}) {
  readbacks.delete(operationId);
  conclusions = conclusions.map((item) => item.operationId === operationId ? { ...item, ...change, told: true } : item);
  notifyChecks();
}
export function tellPluginConclusion(operationId: string): boolean {
  const conclusion = conclusions.find((item) => item.operationId === operationId);
  if (!conclusion) return false;
  if (conclusion.told) return true;
  if (!pluginConclusionSettled(conclusion)) return false;
  markTold(operationId);
  return true;
}
export function stopPluginConclusion(operationId: string) {
  const conclusion = conclusions.find((item) => item.operationId === operationId);
  if (!conclusion || conclusion.told || pluginConclusionSettled(conclusion)) return;
  markTold(operationId, { readback: "failed" });
}
type AfterReceiptGone = "facts" | "unprovable" | "never-recorded";
export const AFTER_RECEIPT_GONE: Record<PluginSlotEntry, AfterReceiptGone> = {
  "market-install": "facts", update: "facts", uninstall: "unprovable", "page-approval": "unprovable",
  enable: "never-recorded", "task-settings": "never-recorded",
};
function settleFromFacts(entry: ManagementEntry, facts: NonNullable<PluginManagementState["missingReceiptFacts"]>) {
  const check = entry.controller.pendingCheck(), item = check?.detail;
  if (!check || AFTER_RECEIPT_GONE[check.entry] !== "facts" || !item || entry.settling === facts) return;
  entry.settling = facts;
  const controller = entry.controller;
  const valid = () => !entry.dead && isMobileAuthOwnerCurrent(entry.owner) && controller.currentMissingReceiptFacts() === facts
    && controller.getState().operationId === check.operationId;
  const settle = (result: "installed" | "notInstalled" | "mismatch" | "legacy") => {
    if (!valid()) return;
    if (!controller.untrack()) { if (entry.settling === facts) entry.settling = undefined; return; }
    conclude(entry, { operationId: check.operationId, entry: check.entry, who: check.who, result,
      readback: result === "installed" ? "verified" : "none" });
  };
  const opens = pluginOperationOpens(check, { ghosts: facts.ghosts, market: facts.market.items, incomplete: pluginMarketIncomplete(facts.market, check.detail) });
  if (opens.open) { settle("installed"); return; }
  if (opens.reason === "unread") return;
  settle(opens.reason === "legacy" ? "legacy" : opens.reason === "gone" ? "notInstalled" : "mismatch");
}
function watch(entry: ManagementEntry) {
  const check = entry.controller.pendingCheck();
  const state = entry.controller.getState();
  if (check && AFTER_RECEIPT_GONE[check.entry] === "facts" && state.outcome === "unknown" && !state.busy && state.missingReceiptFacts)
    void settleFromFacts(entry, state.missingReceiptFacts);
  const kept = entry.lastCheck;
  if (check) entry.lastCheck = check;
  else entry.lastCheck = undefined;
  const finished = check ? null : entry.controller.finishedOperation();
  const last = kept && state.operationId === kept.operationId ? kept : finished ? { ...finished, waiting: false } : undefined;
  if (!check && last && state.operationId === last.operationId && entry.concluded !== last.operationId
    && ["succeeded", "failed", "cancelled"].includes(state.outcome)) {
    entry.concluded = last.operationId;
    const succeeded = state.outcome === "succeeded", opens = succeeded && last.entry !== "uninstall" && last.entry !== "enable" && last.entry !== "task-settings";
    conclude(entry, { operationId: last.operationId, entry: last.entry, who: last.who,
      result: state.outcome as "succeeded" | "failed" | "cancelled", errorCode: state.errorCode, shown: !!entry.listener,
      readback: opens ? "pending" : "none" });
    if (opens) startReadback(entry, last);
  }
  notifyChecks();
}
function letGo(scope: string, entry: ManagementEntry) {
  if (retained.get(scope) === entry) retained.delete(scope);
  entry.stopWatching?.();
  entry.stopWatching = undefined;
  entry.dead = true;
  entries.delete(entry);
  entry.controller.dispose();
  notifyChecks();
}
function retain(scope: string, entry: ManagementEntry) {
  const previous = retained.get(scope);
  if (previous && previous !== entry) letGo(scope, previous);
  retained.set(scope, entry);
  const review = () => {
    if (entry.listener || entry.viewers > 0 || entry.dead) return;
    if (!isMobileAuthOwnerCurrent(entry.owner)) { letGo(scope, entry); return; }
    const step = nextDetachedStep(entry.controller);
    if (step === "letGo") letGo(scope, entry);
    else if (step === "cancel") void entry.controller.cancel();
    else if (step === "keep") entry.controller.consentOffScreen();
  };
  entry.stopWatching = entry.controller.subscribe(review);
  entry.review = review;
  notifyChecks();
  review();
}
export function __adoptPendingCheckForVisualMock(controller: PluginManagementController, invoke: PluginManagementInvoke, scope: string) {
  const owner = getMobileAuthOwner();
  const entry = { controller, owner, ownerKey: pluginSlotOwnerKey(owner), invoke, snapshotRead: "installed", dead: false, viewers: 0 } as ManagementEntry;
  entries.add(entry);
  controller.subscribe(() => watch(entry));
  watch(entry);
  retain(scope, entry);
}
export const __retainedForTests = {
  size: () => retained.size,
  checks: () => pendingChecksOf(pluginSlotOwnerKey(getMobileAuthOwner())),
  conclusions: () => conclusions.filter((item) => item.ownerKey === pluginSlotOwnerKey(getMobileAuthOwner())),
  clear: () => { for (const [scope, entry] of [...retained]) letGo(scope, entry); conclusions = []; readbacks.clear(); reachable.clear(); computerOnline.clear(); notifyChecks(); },
};

export function usePluginPendingChecks(isOnline?: (deviceId: string) => boolean, active = true, deviceIds: readonly string[] = []): PluginPendingCheck[] {
  const ownerKey = pluginSlotOwnerKey(getMobileAuthOwner());
  const subscribe = (listener: () => void) => { checkListeners.add(listener); return () => { checkListeners.delete(listener); }; };
  const checks = useSyncExternalStore(subscribe, () => pendingChecksOf(ownerKey), () => pendingChecksOf(ownerKey));
  const [foreground, setForeground] = useState(AppState.currentState === "active");
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => setForeground(next === "active"));
    return () => subscription.remove();
  }, []);
  const driven = isOnline ? checks.filter((check) => !check.shown).map((check) => [check.operationId, check.who.deviceId,
    active && foreground && isOnline(check.who.deviceId)] as const) : [];
  const drivenKey = JSON.stringify(driven);
  useEffect(() => {
    for (const [operationId, , online] of driven) {
      for (const entry of entries) {
        if (!entry.dead && !entry.listener && entry.ownerKey === ownerKey && entry.controller.pendingCheck()?.operationId === operationId)
          entry.controller.setOnline(online);
      }
    }
  }, [drivenKey, ownerKey]);
  const reporter = useRef<symbol | undefined>(undefined);
  reporter.current ??= Symbol("plugins page");
  const reported = useRef(new Set<string>());
  useEffect(() => {
    if (!isOnline) return;
    for (const deviceId of reported.current) if (!deviceIds.includes(deviceId)) { reported.current.delete(deviceId); setReadbackAvailable(reporter.current!, deviceId, false); }
    for (const deviceId of deviceIds) {
      const online = isOnline(deviceId);
      reported.current.add(deviceId);
      noteComputerOnline(deviceId, online);
      setReadbackAvailable(reporter.current!, deviceId, active && foreground && online);
    }
  });
  useEffect(() => isOnline ? () => clearReadbackAvailability(reporter.current!) : undefined, [!!isOnline]);
  return checks;
}

export function usePluginCheckConclusions(): PluginCheckConclusion[] {
  const ownerKey = pluginSlotOwnerKey(getMobileAuthOwner());
  const subscribe = (listener: () => void) => { checkListeners.add(listener); return () => { checkListeners.delete(listener); }; };
  const all = useSyncExternalStore(subscribe, () => conclusions, () => conclusions);
  const ref = useRef<{ all: typeof conclusions; mine: PluginCheckConclusion[] } | undefined>(undefined);
  if (ref.current?.all !== all) ref.current = { all, mine: all.filter((item) => item.ownerKey === ownerKey) };
  return ref.current.mine;
}

export function usePluginManagement(
  deviceId: string | undefined,
  online: boolean,
  visible: boolean,
  selectionKey?: string,
  chatPrompt = false,
  snapshotRead?: "installed",
) {
  const sharedReads = usePluginPromptReads();
  const displayReads = chatPrompt ? sharedReads : null;
  const { invoke, onRemoteResourceChanged, subscribe, unsubscribe } = useDeviceLinkActions();
  const { connectionEpoch } = useDeviceLinkPeerConnection();
  const { accountGeneration } = useAuth();
  const [state, setState] = useState<PluginManagementState | null>(null);
  const [controller, setController] =
    useState<PluginManagementController | null>(null);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const scope = JSON.stringify([deviceId, accountGeneration, selectionKey]);
  const liveScope = useRef(scope);
  liveScope.current = scope;
  const [publishedScope, setPublishedScope] = useState(scope);
  const attached = useRef<PluginManagementController | null>(null);
  const availability = useRef(online && visible && foreground);
  availability.current = online && visible && foreground;
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) =>
      setForeground(next === "active"),
    );
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    setState(null);
    setPublishedScope(scope);
    if (!deviceId) {
      setController(null);
      return;
    }
    const owner = getMobileAuthOwner();
    const kept = retained.get(scope);
    let entry: ManagementEntry;
    if (kept && !kept.dead && isMobileAuthOwnerCurrent(kept.owner)) {
      retained.delete(scope);
      kept.stopWatching?.();
      kept.stopWatching = undefined;
      entry = kept;
    } else {
      if (kept) letGo(scope, kept);
      const created = { owner, ownerKey: pluginSlotOwnerKey(owner), invoke, snapshotRead, dead: false, viewers: 0 } as ManagementEntry;
      const client = createPluginManagementClient({
        invoke,
        deviceId,
        isCurrent: () => !created.dead && isMobileAuthOwnerCurrent(owner),
      });
      created.controller = createPluginManagementController(client, {
        online: availability.current,
        snapshotRead,
        readDisplay: displayReads ? () => displayReads.read(deviceId) : undefined,
        onChange: (value) => {
          if (value.operationId) displayReads?.invalidate(deviceId);
          created.listener?.(value);
          watch(created);
        },
      });
      entries.add(created);
      entry = created;
    }
    entry.listener = (value) => { if (liveScope.current === scope) setState(value); };
    notifyChecks();
    const next = entry.controller;
    attached.current = next;
    setController(next);
    setState(next.getState());
    if (!kept || kept !== entry) void next.refresh();
    else next.setOnline(availability.current);
    return () => {
      entry.listener = undefined;
      if (attached.current === next) attached.current = null;
      notifyChecks();
      if (!entry.dead && isMobileAuthOwnerCurrent(entry.owner) && next.hasOpenOperation()) retain(scope, entry);
      else letGo(scope, entry);
    };
  }, [deviceId, accountGeneration, invoke, selectionKey, displayReads, snapshotRead]);
  useEffect(() => {
    if (controller && attached.current === controller) controller.setOnline(availability.current);
  }, [controller, online, visible, foreground]);
  useEffect(() => {
    if (!deviceId || !controller || !online || !visible || !foreground) return;
    const release = displayReads?.retain(deviceId);
    if (displayReads) void controller.refresh();
    const stop = startFocusedTopicSubscription({ deviceId, owner: `plugin-management:${scope}`,
      topic: 'sessions', subscribe, unsubscribe });
    const off = onRemoteResourceChanged((source, payload) => {
      if (source === deviceId && payload.collectionId === 'plugins') {
        displayReads?.invalidate(deviceId, payload);
        void controller.refresh();
      }
    });
    return () => { release?.(); off(); stop(); };
  }, [deviceId, controller, online, visible, foreground, onRemoteResourceChanged, subscribe, unsubscribe, connectionEpoch, scope, displayReads]);
  return publishedScope === scope
    ? { state, controller }
    : { state: null, controller: null };
}

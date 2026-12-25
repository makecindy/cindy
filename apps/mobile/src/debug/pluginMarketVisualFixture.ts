import { PLUGIN_COLLECTION, type RemoteCollectionItem } from "@cindy/device-link";
import type { ManagedMarketItem, ManagedPlugin } from "@/plugins/pluginManagementTypes";

export type PluginMarketVisualScenario =
  | "normal" | "outdated" | "unavailable" | "organization" | "customPartial" | "empty" | "readFailed"
  | "twoComputers" | "offline" | "hold" | "lateConsent" | "lateResult" | "unreadResult"
  | "updateReleaseChanged" | "updateSourceChanged" | "updateReadFailed" | "detailReadFailed" | "readbackFailed" | "secondConsent";
const SCENARIOS: PluginMarketVisualScenario[] = ["normal", "outdated", "unavailable", "organization", "customPartial", "empty",
  "readFailed", "twoComputers", "offline", "hold", "lateConsent", "lateResult", "unreadResult",
  "updateReleaseChanged", "updateSourceChanged", "updateReadFailed", "detailReadFailed", "readbackFailed", "secondConsent"];
export type VisualCheckBehavior = "running" | "waiting" | "consent" | "succeeded" | "unread" | "failed" | "readingBack" | "changed" | "gone"
  | "goneUnread" | "goneUnattributed" | "reinstalled" | "uninstalledAfter" | "catalogAhead" | "legacyHost";
const scripted = new Map<string, { behavior: VisualCheckBehavior; lookups: number }>();
export function scriptVisualCheckOperation(operationId: string, behavior: VisualCheckBehavior) {
  scripted.set(operationId, { behavior, lookups: 0 });
}
export function rescriptVisualCheckOperation(operationId: string, behavior: VisualCheckBehavior) {
  const script = scripted.get(operationId);
  if (script) script.behavior = behavior;
}
const PENDING_CHECK_SCENARIOS: PluginMarketVisualScenario[] = ["lateConsent", "lateResult", "unreadResult"];
let failInstalledRead = false, failInstalledReadOnCommit = false;
let failReadsAfterCommit = 0;
export const PLUGIN_MARKET_VISUAL_SECOND_DEVICE_ID = "cindy-visual-mock-second-mac";
export function pluginMarketVisualDeviceScenario(): "twoComputers" | "offline" | null {
  return scenario === "twoComputers" || scenario === "offline" ? scenario : null;
}
let scenario: PluginMarketVisualScenario = "normal";
let failedReads = 0;
const failedDetailReads = new Set<string>();

export const PLUGIN_MARKET_VISUAL_SCENARIOS: readonly string[] = SCENARIOS;
export function pluginMarketVisualDemoIds(): string[] { return DEMOS.map((demo) => marketItem(demo).pluginId); }
export function setPluginMarketVisualScenario(value: unknown, enabled: boolean): boolean {
  if (!enabled || typeof value !== "string" || !SCENARIOS.includes(value as PluginMarketVisualScenario)) return false;
  catalogUnreadable = false;
  legacyHost = false;
  if (scenario === value) return true;
  scenario = value as PluginMarketVisualScenario;
  failedReads = 0;
  failedDetailReads.clear();
  failReadsAfterCommit = 0;
  return true;
}

interface DemoPlugin {
  ghostId: string;
  name: string;
  description: string;
  author: string | null;
  publisher: "official" | "personal" | "organization" | "custom";
  tools: string[];
  outcome?: "downloadFailed" | "uncertain";
  conflict?: boolean;
  permissions?: DemoPermission[];
  installedVersion?: string;
  update?: { added: DemoPermission[]; removed: DemoPermission[]; unchangedCount: number };
  legacySource?: true;
  sourceMoved?: true;
  market?: "long" | "folder";
}
type DemoPermission = { key: string; kind: string; labelKey: string; labelArgs?: Record<string, string>; detailKey?: string; detail?: string };
const nodeExecute = (labelKey: "nodeRuntime" | "nodeMcp" = "nodeRuntime"): DemoPermission =>
  ({ key: "node:execute", kind: "node", labelKey, detailKey: "nodeRuntimeDetail" });
const network = (host: string): DemoPermission => ({ key: `network:${host}`, kind: "network", labelKey: "networkHost", labelArgs: { host } });
const notify: DemoPermission = { key: "notify", kind: "notify", labelKey: "notify", detailKey: "notifyDetail" };
const badge: DemoPermission = { key: "badge", kind: "notify", labelKey: "badge", detailKey: "badgeDetail" };
const fsWrite: DemoPermission = { key: "fs", kind: "fs", labelKey: "fsWrite", detailKey: "fsWriteDetail" };
const nodeSecret: DemoPermission = { key: "node:secret:api-token:node/worker.cjs:sync", kind: "node", labelKey: "nodeSecret",
  labelArgs: { name: "Demo API token" }, detailKey: "nodeSecretDetail", detail: "sync" };
const agentUserAction: DemoPermission = { key: "agent:user-action", kind: "agent", labelKey: "agentUserAction", detailKey: "agentUserActionDetail" };
const agentBackground: DemoPermission = { key: "agent:background", kind: "agent", labelKey: "agentBackground", detailKey: "agentBackgroundDetail" };
const agentErrand: DemoPermission = { key: "agent:errand", kind: "agent", labelKey: "agentErrand", detailKey: "agentErrandDetail" };
const nodeResident: DemoPermission = { key: "node:resident", kind: "node", labelKey: "nodeResident", detailKey: "nodeResidentDetail" };
const vaultMethods = Array.from({ length: 16 }, (_, index) => `vault_call_${String(index + 1).padStart(2, "0")}`);
const vaultBindings: DemoPermission[] = ["Primary", "Backup", "Audit", "Archive"].map((name) => ({
  key: `node:secret:${name.toLowerCase()}:node/worker.cjs:${vaultMethods.join(",")}`, kind: "node", labelKey: "nodeSecret",
  labelArgs: { name: `Demo ${name} token` }, detailKey: "nodeSecretDetail", detail: vaultMethods.join("\n"),
}));
const RELEASE = "1.4.2";
const DEMOS: DemoPlugin[] = [
  { ghostId: "demo-device-simulator", name: "Demo Device Simulator", publisher: "official", author: "Cindy",
    description: "Open a phone simulator in a task, take screenshots, tap and type into the app you are building.",
    tools: ["demo_boot_device", "demo_screenshot", "demo_tap", "demo_type_text", "demo_install_app"],
    permissions: [nodeExecute("nodeMcp"), { key: "panel:tab:Demo Device Simulator", kind: "panel", labelKey: "panelTab",
      labelArgs: { title: "Demo Device Simulator" } }, network("simulator.example.com")] },
  { ghostId: "demo-agenda", name: "Demo Agenda", publisher: "official", author: "Cindy",
    description: "View, create and adjust events across several calendar accounts.", tools: ["demo_list_events", "demo_create_event"],
    permissions: [network("calendar.example.com"), notify] },
  { ghostId: "demo-image-studio", name: "Demo Image Studio", publisher: "official", author: "Cindy",
    description: "Generate and edit images in a conversation and keep the results in the library.", tools: ["demo_generate_image"] },
  { ghostId: "demo-glossary", name: "Demo Glossary Translate", publisher: "official", author: "Cindy", outcome: "downloadFailed",
    description: "Translate documents with a glossary so names stay consistent. Installing it shows a download failure.",
    tools: ["demo_translate"] },
  { ghostId: "demo-uncertain-sync", name: "Demo Uncertain Sync", publisher: "official", author: "Cindy", outcome: "uncertain",
    description: "The install reply is lost on purpose; use Check result to confirm what happened.", tools: ["demo_sync"] },
  { ghostId: "demo-shift-calendar", name: "Demo Shift Calendar", publisher: "personal", author: "community-author",
    description: "Build a shift rota and sync it to a calendar.", tools: ["demo_build_rota"],
    permissions: [network("rota.example.com"), notify] },
  { ghostId: "demo-team-sheets", name: "Demo Team Sheets", publisher: "organization", author: "Demo Org",
    description: "Read and write the team's shared tables.", tools: ["demo_read_table", "demo_write_table"] },
  { ghostId: "demo-notes", name: "Demo Notes", publisher: "custom", author: null, conflict: true,
    description: "A same-ID plugin is already installed on this computer, so it cannot be installed here.", tools: [] },
  { ghostId: "demo-repo-tools", name: "Demo Repo Tools", publisher: "custom", author: null,
    description: "Run repository checks with a bundled Node program. Installs from the custom Git market.",
    tools: ["demo_run_checks"], permissions: [nodeExecute(), network("api.github.com"), fsWrite] },
  { ghostId: "demo-weather-board", name: "Demo Weather Board", publisher: "official", author: "Cindy",
    description: "Show forecasts for saved places. Its update adds a bundled Node program.", tools: ["demo_forecast"],
    permissions: [nodeExecute(), network("weather.example.com"), notify], installedVersion: "1.3.0",
    update: { added: [nodeExecute(), notify], removed: [badge], unchangedCount: 1 } },
  { ghostId: "demo-secret-sync", name: "Demo Secret Sync", publisher: "official", author: "Cindy",
    description: "Sync notes with a service. Its update hands a saved API token to the bundled Node program.", tools: ["demo_sync_notes"],
    permissions: [nodeExecute(), nodeSecret, network("sync.example.com")], installedVersion: "1.3.0",
    update: { added: [nodeSecret], removed: [], unchangedCount: 2 } },
  { ghostId: "demo-vault-bridge", name: "Demo Vault Bridge", publisher: "official", author: "Cindy",
    description: "Bridge several saved tokens into a bundled Node program. Shows every high-risk class and the largest permission list.",
    tools: ["demo_vault_sync"],
    permissions: [nodeResident, ...vaultBindings, nodeExecute(), agentBackground, agentErrand, network("vault.example.com")] },
  { ghostId: "demo-vault-upgrade", name: "Demo Vault Upgrade", publisher: "official", author: "Cindy",
    description: "Installed at an older version. Its update adds every high-risk class and the largest permission list.",
    tools: ["demo_vault_upgrade"],
    permissions: [nodeResident, ...vaultBindings, nodeExecute(), agentBackground, agentErrand, network("vault.example.com")],
    installedVersion: "1.3.0",
    update: { added: [nodeResident, ...vaultBindings, nodeExecute(), agentBackground, agentErrand], removed: [], unchangedCount: 1 } },
  { ghostId: "demo-auto-agent", name: "Demo Auto Agent", publisher: "official", author: "Cindy",
    description: "Start Agent work in the background and hand errands to an Agent.", tools: ["demo_start_errand"],
    permissions: [agentErrand, agentBackground, agentUserAction, notify] },
  { ghostId: "demo-long-repo-tools", name: "Demo Long Repository Tools", publisher: "custom",
    author: "Cindy Demo Publisher With A Rather Long Name", market: "long",
    description: "From a custom market whose repository name is long. Asks for every high-risk class.", tools: ["demo_long_tools"],
    permissions: [nodeResident, ...vaultBindings, nodeExecute(), agentBackground, agentErrand, network("long.example.com")] },
  { ghostId: "demo-folder-tools", name: "Demo Folder Tools", publisher: "custom", author: null, market: "folder",
    description: "From a marketplace in a local folder on the computer.", tools: ["demo_folder_tools"],
    permissions: [nodeExecute(), network("folder.example.com")] },
  { ghostId: "demo-moved-source", name: "Demo Moved Source", publisher: "custom", author: null, sourceMoved: true,
    description: "Installed from another repository than the market now points to. Its update says the source changed.",
    tools: ["demo_moved"], permissions: [nodeExecute(), agentBackground, network("moved.example.com")], installedVersion: "1.3.0",
    update: { added: [], removed: [], unchangedCount: 1 } },
  { ghostId: "demo-moved-folder", name: "Demo Moved Folder", publisher: "custom", author: null, market: "folder", sourceMoved: true,
    description: "Installed from another folder than the market now points to. Its update says the source changed.",
    tools: ["demo_moved_folder"], permissions: [nodeExecute(), network("folder.example.com")], installedVersion: "1.3.0",
    update: { added: [], removed: [], unchangedCount: 1 } },
  { ghostId: "demo-moved-long-repo", name: "Demo Moved Long Repository", publisher: "custom", author: null, market: "long", sourceMoved: true,
    description: "Installed from another repository than this long-named market. Its update asks for every high-risk class.",
    tools: ["demo_moved_long"], permissions: [nodeResident, ...vaultBindings, nodeExecute(), agentBackground, agentErrand, network("long.example.com")],
    installedVersion: "1.3.0", update: { added: [], removed: [], unchangedCount: 1 } },
  { ghostId: "demo-legacy-tools", name: "Demo Legacy Tools", publisher: "custom", author: null, legacySource: true,
    description: "From a custom market on an older computer version that does not name its repository.",
    tools: ["demo_legacy_check"], permissions: [nodeExecute(), network("legacy.example.com")] },
  { ghostId: "demo-legacy-sync", name: "Demo Legacy Sync", publisher: "custom", author: null, legacySource: true,
    description: "Installed from a custom market on an older computer version. Its update adds notifications.",
    tools: ["demo_legacy_sync"], permissions: [network("legacy.example.com"), notify], installedVersion: "1.3.0",
    update: { added: [notify], removed: [], unchangedCount: 1 } },
  { ghostId: "demo-reading-list", name: "Demo Reading List", publisher: "official", author: "Cindy",
    description: "Save articles to read later. Its update only adds notifications.", tools: ["demo_save_article"],
    permissions: [network("reader.example.com"), notify], installedVersion: "1.3.0",
    update: { added: [notify], removed: [], unchangedCount: 1 } },
  ...Array.from({ length: 26 }, (_, index): DemoPlugin => ({
    ghostId: `demo-extension-${index + 1}`, name: `Demo Extension ${index + 1}`, publisher: index % 3 ? "personal" : "official",
    author: index % 3 ? "community-author" : "Cindy", description: "A filler entry that exercises paging and long lists.", tools: ["demo_tool"],
  })),
];
const CUSTOM_MARKET = "Demo Git Market";
const CUSTOM_MARKET_SOURCE = { kind: "git" as const, repository: "github.com/demo-org/demo-git-market", sourceId: "DemoGitMarketSource001" };
const OFFLINE_MARKET = "Demo Offline Market";
const LEGACY_MARKET = "Demo Legacy Market";
const LONG_MARKET = "Demo Long Repository Market";
const FOLDER_MARKET = "Demo Folder Market";
const LONG_MARKET_SOURCE = { kind: "git" as const, ref: "release/2026-11",
  repository: "github.com/demo-organization-with-a-long-name/demo-plugin-marketplace-with-a-very-long-repository-name",
  sourceId: "DemoLongMarketSource01" };
const FOLDER_MARKET_SOURCE = { kind: "local" as const, sourceId: "DemoFolderMarketSrc001" };
const marketName = (demo: DemoPlugin) => demo.legacySource ? LEGACY_MARKET
  : demo.market === "long" ? LONG_MARKET : demo.market === "folder" ? FOLDER_MARKET : CUSTOM_MARKET;
const marketSource = (demo: DemoPlugin) => demo.market === "long" ? LONG_MARKET_SOURCE
  : demo.market === "folder" ? FOLDER_MARKET_SOURCE : CUSTOM_MARKET_SOURCE;
const CUSTOM_SOURCE_NAMES = [CUSTOM_MARKET, LEGACY_MARKET, LONG_MARKET, FOLDER_MARKET];
const installed = new Map<string, { demo: DemoPlugin; enabled: boolean; version: string; operationId?: string }>();
let holdInstalledReads = false;
let legacyHost = false;
let catalogUnreadable = false;
const catalogAhead = new Set<string>();
const NEXT_RELEASE = "1.5.0";
export function pluginMarketVisualHoldsInstalledReads(): boolean { return holdInstalledReads; }
export function resetPluginMarketVisualComputer() {
  scenario = "normal"; failedReads = 0; failedDetailReads.clear();
  installed.clear(); operations.clear(); scripted.clear(); catalogAhead.clear(); holdInstalledReads = false; legacyHost = false; catalogUnreadable = false; failInstalledRead = false;
  failInstalledReadOnCommit = false; failReadsAfterCommit = 0; seedInstalled();
}
const operations = new Map<string, { kind: "install" | "update" | "uninstall"; ghostId: string; answered: boolean; polls: number; done?: "succeeded" | "failed" | "cancelled"; second?: boolean }>();
const instanceKey = (ghostId: string) => `_root__${ghostId}`;
const seedInstalled = () => {
  for (const demo of DEMOS) if (demo.installedVersion && !installed.has(instanceKey(demo.ghostId)))
    installed.set(instanceKey(demo.ghostId), { demo, enabled: true, version: demo.installedVersion });
};
seedInstalled();
const failure = (code: string) => new Error(`[${code}] Demo plugin management request`);

const catalogVersion = (demo: DemoPlugin) => catalogAhead.has(demo.ghostId) ? NEXT_RELEASE : RELEASE;
function marketItem(demo: DemoPlugin): ManagedMarketItem {
  const server = demo.publisher !== "custom";
  const entry = installed.get(instanceKey(demo.ghostId));
  return {
    pluginId: `demo-market/${demo.ghostId}`, ghostId: demo.ghostId, namespace: null, name: demo.name,
    description: demo.description, author: demo.author,
    ...(server && demo.publisher !== "organization" ? { publisherKind: demo.publisher === "official" ? "official" as const : "personal" as const } : {}),
    scope: demo.publisher === "organization" ? "organization" : "public",
    organizationId: demo.publisher === "organization" ? "demo-org" : null, defaultInstall: false,
    releaseId: `${demo.ghostId}@${catalogVersion(demo)}`, version: catalogVersion(demo), publishedAt: "2026-11-01T00:00:00.000Z", icon: null,
    installState: demo.conflict ? "conflict" : !entry ? "not-installed" : entry.version === catalogVersion(demo) ? "installed" : "update-available",
    enabled: entry?.enabled ?? null,
    sourceType: server ? "server" : demo.market === "folder" ? "local-market" : "git-market", sourceMarketName: server ? null : marketName(demo),
    ...(server || demo.legacySource ? {} : { sourceIdentity: marketSource(demo) }),
    ...(entry && !server && !demo.legacySource
      ? { installedSourceId: demo.sourceMoved ? "DemoOldMarketSource001" : marketSource(demo).sourceId } : {}),
    ...(entry && entry.version !== RELEASE ? { updateRequiresConsent: true as const } : {}),
    ...(entry && !demo.conflict && !legacyHost ? entry.operationId
      ? { installedOperationId: entry.operationId, installedOperationAttribution: "self" as const }
      : { installedOperationAttribution: "unattributed" as const } : {}),
  };
}
const manifest = (demo: DemoPlugin, version = RELEASE) => ({
  schemaVersion: 3, id: demo.ghostId, name: demo.name, version, description: demo.description,
  ...(demo.author ? { author: demo.author } : {}),
  tools: demo.tools.map((name) => ({ name, description: "Example capability" })),
});
const demoFor = (pluginId: unknown) => DEMOS.find((demo) => `demo-market/${demo.ghostId}` === pluginId);

function catalog(query: Record<string, unknown> = {}) {
  if (scenario === "readFailed" && failedReads++ < 1) throw failure("TIMEOUT");
  const text = typeof query.query === "string" ? query.query.trim().toLocaleLowerCase() : "";
  const scope = typeof query.scope === "string" ? query.scope : "all";
  const visible = DEMOS.map(marketItem).filter((item) => item.installState !== "installed" && item.installState !== "update-available"
    && (scenario !== "organization" || item.scope !== "organization")
    && `${item.name} ${item.description} ${item.ghostId}`.toLocaleLowerCase().includes(text));
  const matches = scenario === "empty" || scenario === "unavailable" ? [] : visible;
  const inScope = matches.filter((item) => scope === "all" ? true : scope === "custom" ? item.sourceType !== "server"
    : item.sourceType === "server" && item.scope === scope);
  const offset = typeof query.cursor === "string" ? Number(query.cursor) : 0;
  const limit = typeof query.limit === "number" ? query.limit : 20;
  const page = inScope.slice(offset, offset + limit);
  const server = matches.filter((item) => item.sourceType === "server");
  const counts = {
    public: server.filter((item) => item.scope === "public").length,
    organization: server.filter((item) => item.scope === "organization").length, personal: 0,
    custom: matches.length - server.length,
    official: server.filter((item) => item.publisherKind === "official").length,
    community: server.filter((item) => item.publisherKind === "personal").length,
  };
  return {
    items: page,
    unavailableReason: scenario === "unavailable" ? "MARKET_UNAVAILABLE" : null,
    customSourceNames: scenario === "customPartial" ? [...CUSTOM_SOURCE_NAMES, OFFLINE_MARKET] : CUSTOM_SOURCE_NAMES,
    unavailableCustomSourceNames: scenario === "customPartial" ? [OFFLINE_MARKET] : [],
    organizationAccessError: scenario === "organization" ? "PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE" : null,
    nextCursor: offset + page.length < inScope.length ? String(offset + page.length) : null,
    counts: query.counts === true ? { ...counts, all: counts.public + counts.organization + counts.custom } : null,
  };
}
function ghost(key: string, entry: { demo: DemoPlugin; enabled: boolean; version: string }): ManagedPlugin {
  return { instanceKey: key, namespace: null, manifest: manifest(entry.demo, entry.version) as ManagedPlugin["manifest"], enabled: entry.enabled,
    approval: { state: "approved", revision: "12345678-1234-4123-8123-123456789abc" } };
}
function snapshot() {
  return { version: 1, ghosts: [...installed].map(([key, entry]) => ghost(key, entry)),
    market: { items: DEMOS.filter((demo) => !catalogUnreadable || demo.publisher === "custom").map(marketItem),
      unavailableReason: catalogUnreadable ? "Demo plugin market unreachable" : null, customSourceNames: CUSTOM_SOURCE_NAMES,
      unavailableCustomSourceNames: [] } };
}
function receipt(operationId: string) {
  const op = operations.get(operationId);
  if (!op) throw failure("NOT_FOUND");
  op.polls += 1;
  const demo = DEMOS.find((item) => item.ghostId === op.ghostId)!;
  const script = scripted.get(operationId);
  if (script && !op.done) {
    script.lookups += 1;
    if (script.behavior === "running") return { operationId, phase: "running" };
    if (script.behavior === "waiting" || script.lookups === 1) throw failure("INVALID_RESPONSE");
    if (script.behavior === "gone" || script.behavior === "goneUnread" || script.behavior === "goneUnattributed") {
      if (script.behavior === "goneUnread") catalogUnreadable = true;
      if (op.kind !== "uninstall") installed.set(instanceKey(demo.ghostId), { demo, enabled: true, version: RELEASE,
        ...(script.behavior === "goneUnattributed" ? {} : { operationId }) });
      operations.delete(operationId);
      throw failure("NOT_FOUND");
    }
    if (script.behavior === "failed") op.done = "failed";
    else if (script.behavior === "consent" && !op.answered) op.answered = false;
    else { op.polls = 3; op.answered = true; if (script.behavior === "unread") failInstalledReadOnCommit = true; }
  }
  if (op.done) return { operationId, phase: op.done, ...(op.done === "failed" ? { errorCode: "GHOST_DOWNLOAD_FAILED" } : {}) };
  const pendingCheck = op.kind === "install" && demo.outcome === "uncertain" && PENDING_CHECK_SCENARIOS.includes(scenario);
  if (pendingCheck && op.polls === 1) throw failure("INVALID_RESPONSE");
  if (op.kind === "uninstall") { installed.delete(instanceKey(op.ghostId)); op.done = "succeeded"; return { operationId, phase: "succeeded" }; }
  if (demo.outcome === "downloadFailed") { op.done = "failed"; return receipt(operationId); }
  const entry = installed.get(instanceKey(demo.ghostId));
  if (!op.answered) return { operationId, phase: "confirmation", consent: {
    requestId: `demo-consent-${operationId}${op.second ? "-2" : ""}`, initiator: op.second ? "agent" : "user", origin: demo.publisher === "custom" ? "custom-market" : "market",
    ...(demo.publisher === "custom" ? { originLabel: marketName(demo), ...(demo.legacySource ? {} : { originSource: marketSource(demo) }) } : {}),
    ...(demo.sourceMoved && op.kind === "update" ? { originSourceChanged: true as const } : {}),
    ...(demo.publisher === "personal" ? { communityMarket: true } : {}),
    trust: demo.publisher === "official" ? "cindy-official" : demo.publisher === "custom" ? "unverified" : "reviewed",
    installationSource: demo.publisher === "custom" ? { kind: "third-party" }
      : demo.publisher === "organization" ? { kind: "organization", namespace: "demo-org" }
        : { kind: demo.publisher === "official" ? "official" : "market" },
    facts: op.kind === "update" && entry && demo.update && !demo.sourceMoved
      ? { kind: "update", ghostId: demo.ghostId, name: demo.name, version: RELEASE, previousVersion: entry.version,
        added: demo.update.added, removed: demo.update.removed, unchangedCount: demo.update.unchangedCount,
        builtinOauthClientChanged: false }
      : { kind: "install", ghostId: demo.ghostId, name: demo.name, version: RELEASE, permissions: demo.permissions ?? [] } } };
  if ((op.polls < 3 && !pendingCheck) || scenario === "hold")
    return { operationId, phase: "running" };
  installed.set(instanceKey(demo.ghostId), { demo, enabled: entry?.enabled ?? true, version: RELEASE, operationId });
  if (scenario === "unreadResult" || failInstalledReadOnCommit) { failInstalledRead = true; failInstalledReadOnCommit = false; }
  if (scenario === "readbackFailed") failReadsAfterCommit = 2;
  if (script?.behavior === "readingBack") holdInstalledReads = true;
  if (script?.behavior === "changed") installed.set(instanceKey(demo.ghostId), { demo, enabled: true, version: "0.9.0" });
  if (script?.behavior === "reinstalled") installed.set(instanceKey(demo.ghostId), { demo, enabled: true, version: RELEASE });
  if (script?.behavior === "uninstalledAfter") installed.delete(instanceKey(demo.ghostId));
  if (script?.behavior === "catalogAhead") catalogAhead.add(demo.ghostId);
  if (script?.behavior === "legacyHost") legacyHost = true;
  op.done = "succeeded";
  return { operationId, phase: "succeeded" };
}

export function pluginMarketVisualManagement(actionId: string | undefined, input: Record<string, unknown> = {}, resourceId?: string): unknown {
  const result = (value: unknown) => ({ effects: [], result: value });
  switch (actionId) {
    case "management:snapshot":
      if (scenario === "outdated" && input.read !== undefined) throw failure("INVALID_PARAMS");
      if (input.read === "capabilities") return result({ catalogPaging: true });
      if (input.read === "catalog") return result(catalog(input.query as Record<string, unknown>));
      if (input.read === "recommendations") return result([]);
      if (failInstalledRead) { failInstalledRead = false; throw failure("TIMEOUT"); }
      if (failReadsAfterCommit > 0) { failReadsAfterCommit -= 1; throw failure("TIMEOUT"); }
      return result(snapshot());
    case "management:market-detail": {
      const demo = demoFor(input.pluginId);
      if (!demo) throw failure("NOT_FOUND");
      const entry = installed.get(instanceKey(demo.ghostId));
      const updating = !!entry && entry.version !== RELEASE;
      if (updating && scenario === "updateReadFailed") throw failure("TIMEOUT");
      if (!updating && scenario === "detailReadFailed" && !failedDetailReads.has(demo.ghostId)) {
        failedDetailReads.add(demo.ghostId);
        throw failure("TIMEOUT");
      }
      const item = marketItem(demo);
      if (updating && scenario === "updateReleaseChanged") return result({ ...item, releaseId: `${demo.ghostId}@9.9.9`, version: "9.9.9", manifest: manifest(demo, "9.9.9") });
      if (updating && scenario === "updateSourceChanged" && item.sourceIdentity)
        return result({ ...item, sourceIdentity: { ...item.sourceIdentity, sourceId: "DemoChangedMarketSrc01" }, manifest: manifest(demo) });
      return result({ ...item, manifest: manifest(demo) });
    }
    case "management:begin": {
      const operationId = String(input.operationId);
      if (input.kind === "uninstall") {
        const entry = resourceId ? installed.get(resourceId) : undefined;
        if (!entry) throw failure("PRECONDITION_FAILED");
        operations.set(operationId, { kind: "uninstall", ghostId: entry.demo.ghostId, answered: true, polls: 0 });
        return result({ operationId, phase: "running" });
      }
      const demo = demoFor(input.pluginId);
      if (!demo || input.kind !== "install" || input.expectedReleaseId !== `${demo.ghostId}@${RELEASE}`) throw failure("PRECONDITION_FAILED");
      const current = resourceId ? installed.get(resourceId) : undefined;
      if (resourceId) {
        if (!current || current.demo !== demo || current.version === RELEASE || !demo.update) throw failure("PRECONDITION_FAILED");
        operations.set(operationId, { kind: "update", ghostId: demo.ghostId, answered: false, polls: 2 });
        return result({ operationId, phase: "running" });
      }
      if (demo.conflict || installed.has(instanceKey(demo.ghostId))) throw failure("ALREADY_EXISTS");
      operations.set(operationId, { kind: "install", ghostId: demo.ghostId,
        answered: demo.outcome === "uncertain" && scenario !== "lateConsent",
        polls: demo.outcome === "uncertain" && PENDING_CHECK_SCENARIOS.includes(scenario) ? 0 : 2 });
      if (demo.outcome === "uncertain") throw failure("TIMEOUT");
      return result({ operationId, phase: "running" });
    }
    case "management:operation": return result(receipt(String(input.operationId)));
    case "management:answer": {
      const op = operations.get(String(input.operationId));
      if (!op) throw failure("NOT_FOUND");
      if (input.confirmed !== true) op.done = "cancelled";
      else if (scenario === "secondConsent" && op.kind !== "uninstall" && !op.second) { op.second = true; op.polls = 0; }
      else { op.answered = true; op.polls = 0; }
      return result({ operationId: String(input.operationId), phase: op.done ?? "running" });
    }
    case "management:cancel": {
      const op = operations.get(String(input.operationId));
      if (op && !op.done) op.done = "cancelled";
      return result({ operationId: String(input.operationId), phase: op?.done ?? "cancelled" });
    }
    default: return undefined;
  }
}

export function pluginMarketVisualInstalledItems(): RemoteCollectionItem[] {
  return [...installed].map(([key, entry]) => ({
    ref: { collectionId: PLUGIN_COLLECTION, kind: "plugin", id: key }, revision: String(entry.enabled), links: [],
    display: { title: entry.demo.name, subtitle: entry.demo.description },
    actions: [{ id: entry.enabled ? "disable" : "enable", label: entry.enabled ? "Disable" : "Enable" }],
  }));
}
export function pluginMarketVisualResource(id: string, actionId?: string): unknown {
  const entry = installed.get(id);
  if (!entry) return undefined;
  if (actionId === "enable" || actionId === "disable") {
    entry.enabled = actionId === "enable";
    return { effects: [{ kind: "refresh-collection", collectionId: PLUGIN_COLLECTION }] };
  }
  if (actionId) throw failure("UNSUPPORTED_DEMO_PLUGIN_ACTION");
  const item = pluginMarketVisualInstalledItems().find((candidate) => candidate.ref.id === id)!;
  return { ...item, blocks: [{ id: "capabilities", primitive: "plugin-capabilities", fallbackMarkdown: "",
    data: { tools: entry.demo.tools.map((name) => ({ name, description: "Example capability" })) } }] };
}

export function withPluginManagementManifest<T>(manifest: T): T {
  const value = manifest as { collections?: Array<{ id: string }> };
  if (!Array.isArray(value?.collections) || value.collections.some((collection) => collection.id === PLUGIN_COLLECTION)) return manifest;
  return { ...value, collections: [...value.collections, { id: PLUGIN_COLLECTION, resourceKind: "plugin", title: "Plugins",
    actions: [{ id: "management:snapshot", label: "Manage" }] }] } as T;
}

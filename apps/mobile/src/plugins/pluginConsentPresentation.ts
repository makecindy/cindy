import { declaredPluginConsent, pluginConsentAllowance, type PluginConsentAllowance } from "./pluginConsentAllowance";
import { pluginSourceWarningKey } from '@cindy/maker-shared/mcp-apps';
import { formatPluginVersion } from './pluginMarketCatalog';
import {
  samePluginMarketSourceIdentity,
  type PluginManagementReceipt,
  type PluginMarketSourceIdentity,
  type PluginPermissionItem,
} from "./pluginManagementTypes";

type Consent = NonNullable<PluginManagementReceipt["consent"]>;
type Translate = (key: string, args?: Record<string, unknown>) => string;

export function isPinnedHighRiskPermission(item: Pick<PluginPermissionItem, "key">): boolean {
  return item.key === "node:execute" || item.key.startsWith("node:secret:") || item.key === "node:resident"
    || item.key === "agent:background" || item.key === "agent:errand";
}

export const PINNED_HIGH_RISK_MIN_HEIGHT = 44;
export const CONSENT_SIDE_BY_SIDE_MIN_WIDTH = 560;
export interface ConsentSheetMeasures {
  available: number;
  identity: number;
  heading: number;
  lines: number[];
  gap: number;
}
export type ConsentSheetPlan =
  | { mode: "regular"; summaryLines: number; clipped: boolean; guaranteed: number }
  | { mode: "compact" };
export const CONSENT_FADE_HEIGHT = 24;
export function consentSummaryFadeAllowed(plan: ConsentSheetPlan): boolean {
  return plan.mode === "regular" && plan.clipped && plan.summaryLines - CONSENT_FADE_HEIGHT >= plan.guaranteed;
}
export interface ConsentSheetSizes {
  for: string | null;
  identity: number; heading: number; actions: number;
  lines: number[];
}
export function consentLayoutKey(requestId: string | undefined, window: { width: number; height: number; fontScale: number }): string | null {
  return requestId ? `${requestId}|${window.width}x${window.height}@${window.fontScale}` : null;
}
export const emptyConsentSheetSizes = (layoutKey: string | null): ConsentSheetSizes =>
  ({ for: layoutKey, identity: 0, heading: 0, actions: 0, lines: [] });
export function planConsentSheet(sheet: ConsentSheetMeasures): ConsentSheetPlan {
  if (sheet.lines.length === 0) return { mode: "regular", summaryLines: 0, clipped: false, guaranteed: 0 };
  const available = Math.max(0, Math.floor(sheet.available));
  const measured = sheet.identity > 0 && sheet.heading > 0 && sheet.lines.every((line) => line > 0);
  if (!measured) {
    const share = Math.floor(available * 0.25);
    return share >= PINNED_HIGH_RISK_MIN_HEIGHT && share + PINNED_HIGH_RISK_MIN_HEIGHT <= available
      ? { mode: "regular", summaryLines: share, clipped: false, guaranteed: share } : { mode: "compact" };
  }
  const itemsHeight = (count: number) => sheet.lines.slice(0, count).reduce((sum, line) => sum + line, 0)
    + Math.max(0, Math.min(count, sheet.lines.length) - 1) * sheet.gap;
  const full = Math.ceil(itemsHeight(sheet.lines.length));
  const floor = Math.ceil(itemsHeight(Math.min(2, sheet.lines.length)));
  const room = available - Math.ceil(sheet.heading) - Math.ceil(sheet.identity);
  if (room >= full) return { mode: "regular", summaryLines: full, clipped: false, guaranteed: floor };
  if (room < floor + sheet.gap + CONSENT_FADE_HEIGHT) return { mode: "compact" };
  return { mode: "regular", summaryLines: Math.floor(room), clipped: true, guaranteed: floor };
}

const HIGH_RISK_CLASS_ORDER = ["node:execute", "node:secret", "node:resident", "agent:background", "agent:errand"];

function sourceLabel(consent: Consent, t: Translate): string {
  const origin =
    consent.origin === "market"
      ? t("plugins.notice.consentSource.market")
      : consent.origin === "custom-market"
        ? consent.originLabel
          ? t("plugins.notice.consentSource.customMarket", { name: consent.originLabel })
          : t("plugins.notice.consentSource.customMarketUnnamed")
        : consent.origin === "local-file"
          ? t("plugins.notice.consentSource.localFile")
          : t("plugins.notice.consentSource.forge");
  return consent.initiator === "agent"
    ? t("plugins.notice.consentSource.initiatedByAgent", { origin })
    : origin;
}

function repositoryLine(consent: Consent, t: Translate): string | undefined {
  if (consent.origin !== "custom-market") return undefined;
  const source = consent.originSource;
  if (!source) return t(consent.facts.kind === "install"
    ? "plugins.notice.consentSource.repositoryMissingInstall"
    : "plugins.notice.consentSource.repositoryMissingUpdate");
  if (source.kind === "local") return t("plugins.notice.consentSource.localFolder");
  return source.ref
    ? t("plugins.notice.consentSource.repositoryRef", { repository: source.repository, ref: source.ref })
    : t("plugins.notice.consentSource.repository", { repository: source.repository });
}

function sourceChangedNotice(consent: Consent, t: Translate): string | undefined {
  if (consent.originSourceChanged !== true) return undefined;
  if (consent.origin === "market") return t("plugins.notice.consentSource.marketSourceChanged");
  if (consent.origin === "custom-market") return t(consent.originSource?.kind === "git"
    ? "plugins.notice.consentSource.originSourceChanged" : "plugins.notice.consentSource.sourceChangedIsolated");
  return undefined;
}

function sourceNotice(consent: Consent, t: Translate): string | undefined {
  if (consent.facts.kind !== "install") return undefined;
  if (consent.origin === "market" && consent.communityMarket === true) return t("plugins.notice.sourceNotice.community");
  if (consent.origin === "custom-market") return t("plugins.notice.sourceNotice.customMarket");
  if (consent.origin === "local-file") return t("plugins.notice.sourceNotice.localFile");
  return undefined;
}

function identityScope(consent: Consent): "public" | "organization" | undefined {
  if (consent.pluginScope === "public" || consent.pluginScope === "organization") return consent.pluginScope;
  if (consent.origin === "market" || consent.origin === "forge") return "organization";
  const kind = consent.installationSource?.kind;
  if (kind === "market") return "public";
  return kind === "official" || kind === "unknown" || kind === undefined ? undefined : "organization";
}

function identityLabelKey(item: PluginPermissionItem, consent: Consent): string {
  if (item.labelKey !== "networkSecretOrganizationIdentity" || !item.labelArgs?.hosts) return item.labelKey;
  const scope = identityScope(consent);
  return scope === "public" ? "networkSecretPublicIdentity"
    : scope === "organization" ? "networkSecretOrganizationIdentityHosts" : "networkSecretIdentityHosts";
}

export function pluginConsentPresentation(consent: Consent, t: Translate, deviceName?: string,
  allowance: PluginConsentAllowance = pluginConsentAllowance(null, declaredPluginConsent(consent, ""))) {
  const sourceChanged = !allowance.allow && allowance.reason === "source-changed";
  const facts = consent.facts;
  const pageFeatureLines = (pages: PluginPermissionItem["pageBrowserFeatures"]) =>
    (pages ?? []).flatMap(({ uri, features }) => {
      const names = features.flatMap(feature => feature === "worker" ? [t("plugins.management.permissions.pageWorker")]
        : feature === "wasm" ? [t("plugins.management.permissions.pageWasm")] : []);
      return names.length ? [t("plugins.management.permissions.pageBrowserFeatures", {
        page: uri, features: names.join(t("message.listSeparator")),
      })] : [];
    });
  const detailOf = (item: PluginPermissionItem) =>
    [
      item.detailKey
        ? t("plugins.management.permissions." + item.detailKey, {
            ...item.detailArgs,
            defaultValue: "",
          })
        : "",
      identityLabelKey(item, consent) === item.labelKey ? item.detail : "",
      ...pageFeatureLines(item.pageBrowserFeatures),
    ]
      .filter(Boolean)
      .join("\n\n");
  const permissions = (items: PluginPermissionItem[], prefix = "") =>
    items.map((item) => ({
      title:
        (prefix ? t("plugins.management.permissions." + prefix) + " · " : "") +
        t("plugins.management.permissions." + identityLabelKey(item, consent), {
          ...item.labelArgs,
          defaultValue: item.kind,
        }),
      detail: detailOf(item),
    }));
  const granted = facts.kind === "install" ? facts.permissions : facts.added;
  const highRiskFirst = (items: PluginPermissionItem[]) =>
    [...items.filter(isPinnedHighRiskPermission), ...items.filter((item) => !isPinnedHighRiskPermission(item))];
  const titleOf = (item: PluginPermissionItem) => t("plugins.management.permissions." + identityLabelKey(item, consent), {
    ...item.labelArgs,
    defaultValue: item.kind,
  });
  const classOf = (item: PluginPermissionItem) => item.key.startsWith("node:secret:") ? "node:secret" : item.key;
  const pinned = granted.filter(isPinnedHighRiskPermission)
    .sort((a, b) => HIGH_RISK_CLASS_ORDER.indexOf(classOf(a)) - HIGH_RISK_CLASS_ORDER.indexOf(classOf(b)));
  const secretCount = pinned.filter((item) => item.key.startsWith("node:secret:")).length;
  const highRiskLines: string[] = [];
  if (consent.runningEngineTurnCount !== undefined) {
    highRiskLines.push(t("plugins.management.runningEngineTasksWarning", { count: consent.runningEngineTurnCount }));
  }
  const seenClasses = new Set<string>();
  for (const item of pinned) {
    const highRiskClass = item.key.startsWith("node:secret:") ? "node:secret" : item.key;
    if (seenClasses.has(highRiskClass)) continue;
    seenClasses.add(highRiskClass);
    highRiskLines.push(highRiskClass !== "node:secret" ? titleOf(item)
      : secretCount > 1 ? t("plugins.management.permissions.nodeSecretCount", { count: secretCount })
        : t("plugins.management.permissions.nodeSecretOne"));
  }
  return {
    title: facts.name + " · " + formatPluginVersion(facts.version),
    allowLabel: consent.runningEngineTurnCount !== undefined ? t("plugins.management.confirmUpdateRunningEngine") : undefined,
    device: deviceName
      ? facts.kind === "install" && consent.originSourceChanged !== true ? t("plugins.market.installTo", { device: deviceName }) : deviceName
      : undefined,
    repository: repositoryLine(consent, t),
    originSourceChanged: sourceChangedNotice(consent, t),
    sourceChanged: sourceChanged ? t("plugins.notice.consentSource.sourceChanged")
      : !allowance.allow && allowance.reason === "changed" ? t("plugins.notice.consentSource.consentChanged") : undefined,
    allowBlocked: !allowance.allow,
    identity: facts.ghostId,
    trust: pluginSourceWarningKey(consent.installationSource) ? t(pluginSourceWarningKey(consent.installationSource)!) : undefined,
    origin: [
      sourceLabel(consent, t),
      consent.purpose === "ui-capability" ? t("plugins.uiApproval.purpose")
        : consent.purpose === "task-capability" ? t("plugins.notice.taskCapability") : "",
    ]
      .filter(Boolean)
      .join(" · "),
    sourceNotice: sourceNotice(consent, t),
    version:
      facts.kind === "update"
        ? t("plugins.management.versionChange", {
            previous: formatPluginVersion(facts.previousVersion),
            next: formatPluginVersion(facts.version),
          })
        : consent.originSourceChanged === true ? t("plugins.management.switchVersion", { version: formatPluginVersion(facts.version) })
        : undefined,
    permissions:
      facts.kind === "install"
        ? permissions(highRiskFirst(facts.permissions))
        : [
            ...permissions(highRiskFirst(facts.added), "added"),
            ...permissions(facts.removed, "removed"),
          ],
    highRisk: highRiskLines.length ? { title: t("plugins.management.highRiskTitleCount", { title: t("plugins.management.highRiskTitle"),
      count: highRiskLines.length }), lines: highRiskLines } : undefined,
    unchanged:
      facts.kind === "update"
        ? [t("plugins.management.permissions.unchanged", { count: facts.unchangedCount }),
            ...pageFeatureLines(facts.unchangedPageBrowserFeatures)].join("\n")
        : undefined,
    oauth:
      facts.kind === "update" && facts.builtinOauthClientChanged
        ? t("plugins.management.oauthChanged")
        : undefined,
  };
}

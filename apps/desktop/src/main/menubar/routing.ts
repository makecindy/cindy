/**
 * Smart-routing view of the quota panel: merged providers and custom routes as a tree of tubes
 * (owner request, 2026-12-03; rules in docs/design-rules/macos-menu-bar-quota.md「Routing tree」).
 *
 * Two halves, both pure:
 *   - `menubarRouteInputs` turns the effective model-groups config into the few facts the panel
 *     needs (who is in which route, for which model), resolving names from the provider list.
 *   - `buildMenubarRouting` matches those members to the sources the panel already reads and
 *     decides every number and sentence, the way `snapshot.ts` does for the flat view.
 *
 * A node's number aggregates its live subscription accounts via capacity-weighted pool math
 * (`computeWeightedQuotaPool`, shared with the routing map and model selector): multi-account
 * pools stay on weighted cycle capacity while any account is runnable, switch to dual-layer 5h
 * mode only when every active account is 5h-blocked, and report expiring quota as % of full pool
 * capacity (`summarizePoolExpiring`).
 */

import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { averageRemainingPercent, earliestExpiringPerAccount } from '@cindy/maker-shared/mixed-balance';
import { quotaLevelFromRemaining } from '@cindy/maker-shared/quota-level';
import {
  computeWeightedQuotaPool,
  projectPoolPercentAt,
  summarizePoolExpiring,
  type QuotaPoolMemberInput,
} from '@cindy/maker-shared/quota-pool-math';
import { modelBrand } from '@cindy/model-providers/model-brand';
import type { ProviderView } from '@cindy/model-providers';

import {
  type MenubarExpiringItem,
  type MenubarLevel,
  type MenubarQuotaAlert,
  type MenubarRouteNode,
  type MenubarRouting,
  type MenubarRoutingScope,
  type MenubarRoutingScopeId,
  type MenubarSettings,
  type MenubarSourceCell,
} from '../../shared/menubarQuota.js';
import {
  type ModelGroupsConfig,
  type ModelGroupSource,
} from '../../shared/modelGroups.js';
import type { PluginEngineView } from '../../shared/pluginEngines.js';
import { formatModelShort } from '../../shared/usageModelLabel.js';
import { monogramLogo, providerLogo } from './logos.js';
import type { MenubarSourceInput, MenubarSubscriptionInput, MenubarTranslate } from './snapshot.js';

export interface MenubarRouteModelRef {
  id: string;
  name: string;
}

/** One member of a route: a provider connection (or one of its accounts) on some computer. */
export interface MenubarRouteMemberInput {
  providerId: string;
  /** Another computer's device id, or `share:<id>`; absent = this computer. */
  agentDeviceId?: string;
  /** One account of a local pool; absent = every account of the connection. */
  accountId?: string;
  /** Shown when the panel reads no source for this member. */
  name: string;
  logoSvg: string;
  /** Only these models count toward its balance (an engine lending its same-named models). */
  models?: MenubarRouteModelRef[];
  /** It keeps its own tube beside the route: lent models only, not merged whole. */
  partial?: boolean;
}

/** One row of a custom route: a model on a provider, or on a merged provider. */
export interface MenubarRouteSourceInput {
  model: MenubarRouteModelRef;
  /** Provider or merged provider the row names. */
  name: string;
  logoSvg: string;
  members: MenubarRouteMemberInput[];
}

export type MenubarRouteInput =
  | { kind: 'merged'; id: string; name: string; members: MenubarRouteMemberInput[] }
  | { kind: 'custom'; id: string; name: string; sources: MenubarRouteSourceInput[] };

// ── Config → inputs ─────────────────────────────────────────────────────────────

export interface MenubarRouteCatalog {
  providers: readonly ProviderView[];
  pluginEngines: readonly PluginEngineView[];
  /** Display name of a model id ("Fable 5.2"); null when the catalog does not know it. */
  modelName(id: string): string | null;
}

/**
 * Routes the panel draws, in the order Settings lists them. Hidden routes and members switched
 * off inside a route are left out: the panel shows what a new task can actually draw on.
 */
export function menubarRouteInputs(config: ModelGroupsConfig, catalog: MenubarRouteCatalog): MenubarRouteInput[] {
  const providerNames = new Map(catalog.providers.map((provider) => [provider.id, provider]));
  const engines = new Map(catalog.pluginEngines.map((engine) => [engine.providerId, engine]));
  const nameOf = (providerId: string): string =>
    providerNames.get(providerId)?.name?.trim() || engines.get(providerId)?.name?.trim() || providerId;
  const logoOf = (providerId: string): string => {
    const provider = providerNames.get(providerId);
    return provider ? providerLogo(provider.id, provider.name, provider.routing as never) : monogramLogo(nameOf(providerId));
  };
  const modelRef = (id: string): MenubarRouteModelRef => ({ id, name: catalog.modelName(id) ?? formatModelShort(id) });
  const member = (
    source: Pick<ModelGroupSource, 'providerId' | 'agentDeviceId' | 'accountId'>,
    extra: Pick<MenubarRouteMemberInput, 'models' | 'partial'> = {},
  ): MenubarRouteMemberInput => ({
    providerId: source.providerId,
    ...(source.agentDeviceId ? { agentDeviceId: source.agentDeviceId } : {}),
    ...(source.accountId ? { accountId: source.accountId } : {}),
    name: nameOf(source.providerId),
    logoSvg: logoOf(source.providerId),
    ...extra,
  });

  const expanded = config.routes.filter((route) => route.parent);
  const routes: MenubarRouteInput[] = [];
  const mergedNames = new Map<string, string>();
  for (const route of config.sourceRoutes ?? []) {
    mergedNames.set(route.id, route.name);
    if (route.hidden) continue;
    const children = expanded.filter((child) => child.parent?.id === route.id);
    // Antigravity also serves Claude and GPT. Its own merged provider displays Gemini quota.
    const geminiProvider = route.id === 'auto:antigravity';
    const members = route.sources.filter((source) => !source.off).map((source) => {
      if (!source.sameModelsOnly && !geminiProvider) return member(source);
      const models = new Map<string, MenubarRouteModelRef>();
      for (const child of children) {
        for (const candidate of child.candidates) {
          if (candidate.off || candidate.providerId !== source.providerId || candidate.agentDeviceId !== source.agentDeviceId) continue;
          if (source.accountId && candidate.accountId !== source.accountId) continue;
          if (geminiProvider && modelBrand({ id: candidate.model })?.key !== 'google') continue;
          models.set(candidate.model, modelRef(candidate.model));
        }
      }
      return member(source, {
        models: [...models.values()],
        ...(source.sameModelsOnly ? { partial: true } : {}),
      });
    });
    if (members.length > 0) routes.push({ kind: 'merged', id: route.id, name: route.name, members });
  }
  for (const route of config.routes) {
    if (route.parent || route.hidden) continue;
    const sources = route.candidates.filter((candidate) => !candidate.off).map((candidate): MenubarRouteSourceInput => {
      const model = modelRef(candidate.merged?.model ?? candidate.model);
      if (!candidate.merged) {
        return { model, name: nameOf(candidate.providerId), logoSvg: logoOf(candidate.providerId), members: [member(candidate, { models: [model] })] };
      }
      // A row that points at a merged provider's model: its members are whoever serves that model there.
      const merged = candidate.merged;
      const child = mergedNames.has(merged.id)
        ? expanded.find((item) => item.parent?.id === merged.id && (item.parent.model ?? item.id) === merged.model)
        : undefined;
      return {
        model,
        name: mergedNames.get(merged.id) ?? nameOf(candidate.providerId),
        logoSvg: logoOf(candidate.providerId),
        members: child?.candidates.filter((item) => !item.off).map((item) => member(item, { models: [modelRef(item.model)] })) ?? [],
      };
    });
    if (sources.length > 0) routes.push({ kind: 'custom', id: route.id, name: route.name, sources });
  }
  return routes;
}

// ── Inputs → view ───────────────────────────────────────────────────────────────

/** What the routing view borrows from the flat view, so both describe a source the same way. */
export interface MenubarRoutingHost {
  nowMs: number;
  t: MenubarTranslate;
  settings: MenubarSettings;
  /** Visible sources in the user's order. */
  visible: readonly MenubarSourceInput[];
  /**
   * Sources a custom route's row may name: `visible` plus pay-as-you-go connections, which have
   * no tube of their own by default but are still what that row runs on.
   */
  routable: readonly MenubarSourceInput[];
  /** `backed`: used up yet still running, because credits or the account's own balance pay for it. */
  read(source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): {
    cell: MenubarSourceCell;
    remaining: number | null;
    backed: boolean;
    shortWindowBlocked?: boolean;
    poolMember?: QuotaPoolMemberInput;
    cycleExpiring?: { remaining: number; resetsAtMs: number; level: Exclude<MenubarLevel, 'normal'> };
  };
  /** Short countdown duration ("20h", "6时50分") matching the flat tubes. */
  shortDuration(ms: number): string;
  displayName(name: string): string;
  /** Provider-level name for an unmerged standalone subscription on the top row of Providers. */
  providerName?(source: MenubarSourceInput): string | null;
  /** Title, optional model/pool subtitle and detail pool id for an expiring account leaf. */
  expiringMeta?(source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): {
    title: string;
    subtitle?: string;
    detailGroupId?: string;
  };
  /** Headline of the flat view; scopes fall back to it when no subscription has headroom left. */
  flat: { primary: string; secondary: string | null; alert: boolean };
  /** What needs the user among one layer of tubes, judged the same way as the flat row. */
  quotaAlert?(tubes: readonly MenubarAlertTube[]): MenubarQuotaAlert | undefined;
  /** Mark for a custom route, which belongs to no single provider. */
  routeLogo: string;
}

/** A tube on screen, as the quota alert reads it. */
export interface MenubarAlertTube {
  cell: MenubarSourceCell;
  /** Name the alert sentence uses ("Codex · own", "Anthropic"). */
  title: string;
  shortWindowBlocked?: boolean;
  /** The account behind a leaf; a merged provider or a route has none. */
  source?: MenubarSourceInput;
}

interface ExpiringLeaf {
  /** Account identity key so one account reached through several branches only counts once. */
  key: string;
  /** The pool member this invitation was read from; that member's capacity share weighs it. */
  poolKey: string;
  /** Display name for fallback matching in `summarizePoolExpiring`. */
  name: string;
  /** Remaining percent (0–100) of the expiring quota. */
  remaining: number;
  /** Reset timestamp in ms. */
  resetsAt: number;
  /** Clickable item rendered inside the expiring focus layer. */
  item: MenubarExpiringItem;
}

interface Built {
  node: MenubarRouteNode;
  /** Percent the parent averages when capacity pool inputs are absent; null leaves it out. */
  value: number | null;
  /** Credits or an account's own balance keep it running once its quota is used up; any tube below it counts. */
  backed: boolean;
  shortWindowBlocked?: boolean;
  /** Unique measured subscription source ids behind this node (for volume width and `×N`). */
  accountIds: ReadonlySet<string>;
  /** Unified capacity-weighted pool members behind this node (live measured subscriptions). */
  poolMembers: readonly QuotaPoolMemberInput[];
  /** Own (non-shared) pool members behind this node, used for pool-total expiring % denominators. */
  ownPoolMembers: readonly QuotaPoolMemberInput[];
  /** Expiring-unused quotas among this node's descendants (or this leaf itself). */
  expiring: readonly ExpiringLeaf[];
  /** Earliest upcoming reset/replenish timestamp (ms) among descendants (or this leaf). */
  nextResetAtMs: number | null;
  /** Position among the visible sources, for ordering against stand-alone accounts. */
  order: number;
  /** The account a leaf reads. */
  source?: MenubarSourceInput;
}

function optionalAlert(alert: MenubarQuotaAlert | undefined): { quotaAlert?: MenubarQuotaAlert } {
  return alert ? { quotaAlert: alert } : {};
}

/** Shared computer name when every source of a connection lives on the same remote machine. */
function remoteDeviceName(sources: readonly MenubarSourceInput[]): string | null {
  let device: string | null = null;
  for (const source of sources) {
    if (source.kind !== 'subscription' || source.shared || !source.device?.name?.trim()) return null;
    const current = source.device.name.trim();
    if (device === null) device = current;
    else if (device !== current) return null;
  }
  return device;
}

function levelOf(remaining: number): MenubarLevel {
  const level = quotaLevelFromRemaining(remaining);
  return level === 'crit' ? 'error' : level;
}

/** Account id inside a local pool, read off the source id the collector gave it. */
function poolAccountId(source: MenubarSourceInput): string | null {
  if (source.kind !== 'subscription' || !source.pooled) return null;
  const local = source.device ? source.id.slice(`remote:${source.device.id}:`.length) : source.id;
  const marker = local.lastIndexOf(':account:');
  return marker < 0 ? 'default' : local.slice(marker + ':account:'.length);
}

/** Same placement the route resolver uses for quota: a share is its own location. */
function locationOf(source: MenubarSourceInput): string | undefined {
  if (source.kind !== 'subscription') return undefined;
  return source.shared ? source.id : source.device?.id;
}

function accountKeyOf(source: MenubarSourceInput): string {
  return source.kind === 'subscription' ? source.accountKeys?.[0] ?? source.id : source.id;
}

/**
 * The "use freely" entries of one layer: each account once, by whichever of its quotas refills
 * soonest (its detail page invites to every model pool on its own). The list, its badge count and
 * its pool percent all read this one set, so the pie never counts quota the list does not show.
 */
function invitationsOf(leaves: readonly ExpiringLeaf[]): ExpiringLeaf[] {
  return earliestExpiringPerAccount(leaves).sort((a, b) => a.resetsAt - b.resetsAt || b.remaining - a.remaining);
}

function matches(source: MenubarSourceInput, member: MenubarRouteMemberInput): boolean {
  if (source.kind === 'balance') return false;
  if (locationOf(source) !== member.agentDeviceId) return false;
  // A received share is addressed by its location alone; the provider id is the sharer's.
  if (source.kind === 'subscription' && source.shared) return true;
  if (source.providerId !== member.providerId) return false;
  if (!member.accountId) return true;
  return (poolAccountId(source) ?? 'default') === member.accountId;
}

/**
 * Gemini model refs used as the default quota focus for an Antigravity (Google Gemini) account.
 * Shared by routing trees (#15939) and flat tubes/widgets so both read the same Gemini pool.
 */
export function antigravityGeminiModels(
  source: Pick<MenubarSubscriptionInput, 'family' | 'providerId' | 'brand' | 'windows'>,
): MenubarRouteModelRef[] | null {
  if (
    (source.family !== 'plugin' && source.family !== 'shared')
    || !isAntigravityProviderId(source.providerId, source.brand)
  ) {
    return null;
  }
  const ids = [...new Set(source.windows.flatMap((window) => window.models ?? []))];
  const models = ids
    .filter((id) => modelBrand({ id })?.key === 'google')
    .map((id) => ({ id, name: formatModelShort(id) }));
  return models.length ? models : [{ id: 'gemini', name: 'Gemini' }];
}

export function buildMenubarRouting(routes: readonly MenubarRouteInput[], host: MenubarRoutingHost): MenubarRouting | undefined {
  // Qianfan stays in the Providers view but never matches a route member.
  const routable = new Set(host.routable);
  const visibleRoutable = host.visible.filter(source => routable.has(source));
  const liveAntigravityGeminiModels = new Map(host.visible.flatMap((source) => {
    if (source.kind !== 'subscription') return [];
    const models = antigravityGeminiModels(source);
    if (!models) return [];
    // Only focus Antigravity default tubes (standalone, pooled, and merged auto:antigravity
    // leaves without explicit candidate models) onto Gemini when live Gemini windows actually
    // match; otherwise fall back to the account's own reading so Providers matches flat sources and widgets.
    return host.read(source, models).cell.fill !== null ? [[source.id, models] as const] : [];
  }));
  if (host.visible.length === 0 || (routes.length === 0 && liveAntigravityGeminiModels.size === 0)) return undefined;
  const { t, displayName } = host;
  const nodes: Record<string, MenubarRouteNode> = {};
  const builtById = new Map<string, Built>();
  const keep = (built: Built): Built => {
    nodes[built.node.id] = built.node;
    builtById.set(built.node.id, built);
    return built;
  };
  const orderOf = new Map(host.visible.map((source, index) => [source.id, index]));
  const visibleById = new Map(host.visible.map((source) => [source.id, source]));

  const expiringLine = (count: number): string => t('headline.sentence', { text: t('routing.expiring', { count, n: count }) });
  const alertFor = (built: readonly Built[]): MenubarQuotaAlert | undefined =>
    host.quotaAlert?.(built.map((item) => ({
      cell: item.node.cell,
      title: item.node.title,
      ...(item.shortWindowBlocked ? { shortWindowBlocked: true } : {}),
      ...(item.source ? { source: item.source } : {}),
    })));
  const expiringBadge = (count: number): string => t('routing.expiringBadge', { count, n: count });

  /** A single account, optionally read for particular models. */
  const leaf = (id: string, source: MenubarSourceInput, models?: readonly MenubarRouteModelRef[]): Built => {
    const { cell: baseCell, remaining: value, backed, shortWindowBlocked, poolMember, cycleExpiring } = host.read(source, models);
    const liveReset = !baseCell.stale && typeof baseCell.resetsAtMs === 'number' && baseCell.resetsAtMs > host.nowMs
      ? baseCell.resetsAtMs
      : null;
    // "Use freely" is the shared invitation: a long window resets within a day with quota still unused
    // at the current pace. Received shares belong to someone else and never trigger it.
    const isShared = source.kind === 'subscription' && Boolean(source.shared);
    const cellShowsExpiring = !isShared && baseCell.unusedAtReset === true && baseCell.whenLevel !== 'normal'
      && value !== null && liveReset !== null;
    const expiringInfo = !isShared && !baseCell.stale
      ? (cycleExpiring ?? (cellShowsExpiring ? { remaining: Math.round(value), resetsAtMs: liveReset, level: baseCell.whenLevel as Exclude<MenubarLevel, 'normal'> } : null))
      : null;
    const cell: MenubarSourceCell = {
      ...baseCell,
      id,
      emphasized: false,
      ...(cellShowsExpiring ? { expiringPercent: Math.round(value) } : {}),
    };
    const meta = expiringInfo || models?.length ? host.expiringMeta?.(source, models) : undefined;
    const expiringKey = accountKeyOf(source);
    const { cycleFill: _droppedCycleFill, ...expiringBaseCell } = cell;
    const expiring: ExpiringLeaf[] = expiringInfo
      ? [{
          key: expiringKey,
          poolKey: poolMember?.dedupeKey ?? expiringKey,
          name: cell.name,
          remaining: expiringInfo.remaining,
          resetsAt: expiringInfo.resetsAtMs,
          item: {
            id: source.id,
            cell: {
              ...expiringBaseCell,
              id: `exp:${source.id}`,
              emphasized: false,
              when: host.shortDuration(expiringInfo.resetsAtMs - host.nowMs),
              whenLevel: expiringInfo.level,
              resetsAtMs: expiringInfo.resetsAtMs,
              unusedAtReset: true,
              expiringPercent: expiringInfo.remaining,
            },
            title: meta?.title || cell.name,
            ...(meta?.subtitle ? { subtitle: meta.subtitle } : {}),
            detailId: source.id,
            ...(meta?.detailGroupId ? { detailGroupId: meta.detailGroupId } : {}),
            resetsAtMs: expiringInfo.resetsAtMs,
          },
        }]
      : [];
    const node: MenubarRouteNode = {
      id,
      cell,
      title: cell.name,
      subtitle: '',
      headlinePrimary: '',
      headlineSecondary: null,
      headlineAlert: false,
      childIds: [],
      detailId: source.id,
      ...(models?.length && meta?.detailGroupId ? { detailGroupId: meta.detailGroupId } : {}),
    };
    const accountIds = new Set<string>(value !== null && source.kind === 'subscription' ? [source.id] : []);
    const poolMembers = poolMember ? [poolMember] : [];
    const ownPoolMembers = poolMember && !isShared ? [poolMember] : [];
    return keep({ node, value, backed, ...(shortWindowBlocked ? { shortWindowBlocked: true } : {}), accountIds, poolMembers, ownPoolMembers, expiring, nextResetAtMs: liveReset, order: orderOf.get(source.id) ?? Number.MAX_SAFE_INTEGER, source });
  };

  /** A member the panel has no source for: listed so the route's make-up stays complete. */
  const unread = (id: string, name: string, logoSvg: string): Built => {
    const node: MenubarRouteNode = {
      id,
      cell: {
        id, kind: 'subscription', logoSvg, name, value: null, valueUnit: null, valueLabel: '—',
        level: 'normal', fill: null, reserve: false, emphasized: false, active: false,
        when: t('routing.unreadable'), whenLevel: 'normal', accessibilityLabel: t('a11y.noData', { name }),
      },
      title: name, subtitle: '', headlinePrimary: '', headlineSecondary: null, headlineAlert: false, childIds: [],
    };
    return keep({ node, value: null, backed: false, accountIds: new Set<string>(), poolMembers: [], ownPoolMembers: [], expiring: [], nextResetAtMs: null, order: Number.MAX_SAFE_INTEGER });
  };

  /**
   * Several tubes read as one: capacity-weighted via `computeWeightedQuotaPool` (Decision 2A),
   * staying on weighted cycle capacity while any account is runnable and entering dual-layer
   * 5h-throttled mode only when every active account is 5h-blocked, with pool-total expiring %.
   */
  const group = (
    id: string,
    name: string,
    logoSvg: string,
    children: Built[],
    countKey: 'routing.accounts' | 'routing.sources' | 'routing.models',
  ): Built => {
    const groupPoolMembers = children.flatMap((child) => child.poolMembers);
    const ownPoolMembers = children.flatMap((child) => child.ownPoolMembers);
    const pool = groupPoolMembers.length > 0 ? computeWeightedQuotaPool(groupPoolMembers, host.nowMs) : null;
    const value = pool?.usableNowPercent ?? averageRemainingPercent(children.map((child) => child.value));
    const shortThrottled = pool?.shortThrottled === true;
    const backed = children.some((child) => child.backed);
    const accountIds = new Set<string>();
    for (const child of children) for (const accountId of child.accountIds) accountIds.add(accountId);
    const accountCount = accountIds.size > 1 ? accountIds.size : undefined;
    const expiringBuckets = children.flatMap((child) => child.expiring);
    const uniqueExpiring = invitationsOf(expiringBuckets);
    const expiringPercent = summarizePoolExpiring(uniqueExpiring, pool)?.poolPercent ?? null;
    const expiringItems = uniqueExpiring.map((entry) => entry.item);
    const earliestExpiringAtMs = uniqueExpiring.length > 0
      ? Math.min(...uniqueExpiring.map((item) => item.resetsAt))
      : null;
    const nextUnlockAtMs = shortThrottled ? (pool?.recovery.nextWave?.atMs ?? null) : null;
    // Non-throttled pools display weighted cycle capacity, so their bottom countdown follows
    // cycle recovery/resets (never leaking an unrelated child's 5h reset time).
    const cycleResetTimes = pool
      ? pool.members
          .map((m) => m.mainWindow?.resetsAtMs ?? null)
          .filter((ms): ms is number => ms !== null && ms > host.nowMs)
      : [];
    const earliestCycleResetAtMs = cycleResetTimes.length > 0 ? Math.min(...cycleResetTimes) : null;
    const nextCycleRecoveryAtMs = !shortThrottled && pool?.recovery.nextWave && pool.recovery.nextWave.atMs > host.nowMs
      ? pool.recovery.nextWave.atMs
      : null;
    const childResetTimes = children
      .map((child) => child.nextResetAtMs)
      .filter((ms): ms is number => ms !== null && ms > host.nowMs);
    const nextResetAtMs = shortThrottled ? null : nextCycleRecoveryAtMs ?? earliestCycleResetAtMs ?? (childResetTimes.length > 0 ? Math.min(...childResetTimes) : null);
    const best = children.filter((child) => (child.value ?? 0) > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0))[0];
    const valued = children.filter((child) => child.value !== null).length;
    const count = children.length;
    const countText = t(countKey, { count, n: count });
    const hasExpiring = earliestExpiringAtMs !== null && expiringPercent !== null;
    const showUnlockWhen = shortThrottled && nextUnlockAtMs !== null;
    const showExpiringOnCell = hasExpiring && !shortThrottled;
    const when = showUnlockWhen
      ? host.shortDuration(nextUnlockAtMs - host.nowMs)
      : showExpiringOnCell
        ? host.shortDuration(earliestExpiringAtMs - host.nowMs)
        : nextResetAtMs !== null
          ? host.shortDuration(nextResetAtMs - host.nowMs)
          : countText;
    const resetsAtMs = showUnlockWhen ? nextUnlockAtMs : (showExpiringOnCell ? earliestExpiringAtMs : nextResetAtMs);
    const projectedAtT =
      value !== null && pool && shortThrottled
        ? (resetsAtMs !== null && resetsAtMs > host.nowMs
            ? projectPoolPercentAt(pool, resetsAtMs, host.nowMs)
            : pool.cycleRemainingPercent)
        : null;
    const cycleFill =
      value !== null && projectedAtT !== null && projectedAtT > value + 0.5
        ? Math.max(value / 100, Math.min(1, projectedAtT / 100))
        : undefined;
    const accountSummary = accountCount !== undefined && countKey !== 'routing.accounts'
      ? `${countText} · ${t('routing.accounts', { count: accountCount, n: accountCount })}`
      : countText;
    const a11yDetail = showExpiringOnCell
      ? `${accountSummary} · ${t('routing.expiringShort')} ${when}`
      : resetsAtMs !== null
        ? `${accountSummary} · ${when}`
        : accountSummary;
    const cell: MenubarSourceCell = value === null
      ? {
          id, kind: 'subscription', logoSvg, name, value: null, valueUnit: null, valueLabel: '—', level: 'normal', fill: null,
          reserve: false, emphasized: false, active: false, when: countText, whenLevel: 'normal',
          accessibilityLabel: t('a11y.noData', { name }),
        }
      : {
          id, kind: 'subscription', logoSvg, name, value: String(value), valueUnit: '%', valueLabel: null,
          // The weighted pool number carries the color; one empty member behind a healthy pool does not.
          // The reserve hatch and credits stay on the account's own tube one layer down.
          level: levelOf(value), fill: value / 100,
          ...(cycleFill !== undefined ? { cycleFill } : {}),
          reserve: false, emphasized: false,
          // Running low as a whole: a smart route falls back across its accounts on its own, and
          // onto credits or a balance that keep one of them running, as that account's tube is judged.
          ...(levelOf(value) !== 'normal' && !backed ? { low: true } : {}),
          active: children.some((child) => child.node.cell.active === true),
          // Show the 5h unlock countdown in neutral ink when the whole pool is 5h-throttled;
          // else show the earliest "use freely" countdown in teal with the pool-total pie, or next reset.
          // `whenLevel` stays 'warn' on the wire (older widgets and helpers read it); renderers paint it teal.
          when,
          whenLevel: showExpiringOnCell ? 'warn' : 'normal',
          resetsAtMs,
          ...(showExpiringOnCell ? { unusedAtReset: true, expiringPercent } : {}),
          ...(accountCount !== undefined ? { accountCount } : {}),
          accessibilityLabel: t('routing.a11y', { name, n: value, detail: a11yDetail }),
        };
    const node: MenubarRouteNode = {
      id,
      cell,
      title: name,
      subtitle: countText,
      headlinePrimary: value === null ? t('routing.unread', { name }) : t('routing.left', { name, n: value }),
      headlineSecondary: uniqueExpiring.length > 0
        ? expiringLine(uniqueExpiring.length)
        : best && valued > 1 ? t('headline.recommend', { name: best.node.title }) : null,
      headlineAlert: uniqueExpiring.length > 0,
      ...(expiringPercent !== null ? {
        headlineExpiringPercent: expiringPercent,
        headlineExpiringBadge: expiringBadge(uniqueExpiring.length),
        expiringItems,
      } : {}),
      // Drilled-in layers already display `< Providers > Name 0%` in the breadcrumb alongside the
      // child tubes, so repeating the red `Everything is used up` pill crowds and truncates the
      // breadcrumb on narrow panels (owner approval, 2026-12-05). Top-level scopes & flat view keep it.
      childIds: children.map((child) => child.node.id),
    };
    return keep({
      node,
      value,
      backed,
      ...(shortThrottled ? { shortWindowBlocked: true } : {}),
      accountIds,
      poolMembers: groupPoolMembers,
      ownPoolMembers,
      expiring: expiringBuckets,
      nextResetAtMs,
      order: Math.min(...children.map((child) => child.order)),
    });
  };

  /**
   * A member's accounts under `prefix`; one account stands for the member itself. Null when the
   * panel reads nothing for it and `listUnread` is off.
   */
  const memberNode = (
    prefix: string,
    members: readonly MenubarRouteMemberInput[],
    name: string,
    logoSvg: string,
    options: { sources: readonly MenubarSourceInput[]; listUnread: boolean; parentName?: string; geminiProvider?: boolean },
  ): Built | null => {
    const seen = new Set<string>();
    const accounts: Built[] = [];
    const matchedSources: MenubarSourceInput[] = [];
    for (const item of members) {
      for (const source of options.sources) {
        if (seen.has(source.id) || !matches(source, item)) continue;
        seen.add(source.id);
        matchedSources.push(source);
        const models = item.models?.length
          ? item.models
          : options.geminiProvider && !item.partial && source.kind === 'subscription' && antigravityGeminiModels(source)
            ? liveAntigravityGeminiModels.get(source.id)
            : item.models;
        accounts.push(leaf(`${prefix}/a:${source.id}`, source, models));
      }
    }
    if (accounts.length === 0) return options.listUnread ? unread(prefix, name, logoSvg) : null;
    if (accounts.length === 1) {
      // One account is the member: keep the account's own tube and detail under the member's id.
      const only = accounts[0]!;
      delete nodes[only.node.id];
      builtById.delete(only.node.id);
      return keep({ ...only, node: { ...only.node, id: prefix, cell: { ...only.node.cell, id: prefix } } });
    }
    accounts.sort((a, b) => a.order - b.order);
    const device = remoteDeviceName(matchedSources);
    const groupName = device && !name.toLowerCase().includes(device.toLowerCase()) ? `${name} · ${device}` : name;
    const built = group(prefix, groupName, accounts[0]!.node.cell.logoSvg || logoSvg, accounts, 'routing.accounts');
    // Inside a merged provider of the same brand ("Anthropic"), the tube already carries the brand
    // logo under the brand's breadcrumb, so naming a remote connection by its computer ("Mac mini")
    // avoids truncating "Anthropic · Mac..." while keeping the full title in the headline/path.
    if (device && options.parentName && options.parentName.toLowerCase() === name.toLowerCase()) {
      built.node = { ...built.node, cell: { ...built.node.cell, name: device } };
      keep(built);
    }
    return built;
  };

  const covered = new Set<string>();
  const mergedBuilt: Built[] = [];
  const routeBuilt: Built[] = [];
  for (const route of routes) {
    const routeName = displayName(route.name);
    if (route.kind === 'merged') {
      // One tube per connection (a provider on one computer); a local pool's accounts sit below it.
      // Keyed by what the connection is, so its node id survives members being switched off around it.
      const byConnection = new Map<string, MenubarRouteMemberInput[]>();
      for (const item of route.members) {
        const key = `${item.agentDeviceId ? `${item.agentDeviceId}:` : ''}${item.providerId}`;
        byConnection.set(key, [...(byConnection.get(key) ?? []), item]);
      }
      const id = `m:${route.id}`;
      // A member the panel reads nothing for is left out rather than listed as unreadable: an
      // account signed in on two computers is one source here, and its second member is not missing.
      const connections = [...byConnection].flatMap(([key, members]) =>
        memberNode(`${id}/s:${key}`, members, displayName(members[0]!.name), members[0]!.logoSvg, {
          sources: visibleRoutable,
          listUnread: false,
          parentName: routeName,
          geminiProvider: route.id === 'auto:antigravity',
        }) ?? []);
      if (connections.length === 0) continue;
      if (connections.length === 1 && connections[0]!.node.childIds.length === 0) {
        // One account is all there is to read: it keeps its own tube instead of a merged tube of one.
        delete nodes[connections[0]!.node.id];
        builtById.delete(connections[0]!.node.id);
        continue;
      }
      for (const item of route.members) {
        if (item.partial) continue;
        for (const source of visibleRoutable) if (matches(source, item)) covered.add(source.id);
      }
      connections.sort((a, b) => a.order - b.order);
      // A single connection with several accounts: the route's next layer is those accounts.
      const only = connections.length === 1 ? connections[0]! : null;
      if (only && only.node.childIds.length > 0) {
        const lifted = only.node.childIds.map((childId) => builtById.get(childId)!);
        delete nodes[only.node.id];
        builtById.delete(only.node.id);
        mergedBuilt.push(group(id, routeName, only.node.cell.logoSvg, lifted, 'routing.accounts'));
      } else {
        const logo = connections.find((child) => child.node.cell.logoSvg)?.node.cell.logoSvg ?? monogramLogo(routeName);
        mergedBuilt.push(group(id, routeName, logo, connections, 'routing.sources'));
      }
    } else {
      const id = `r:${route.id}`;
      const rows = route.sources.map((source, index) => {
        const title = t('routing.modelSource', { model: source.model.name, name: displayName(source.name) });
        // Every row the user put in the route is listed, readable or not: the route is their own list.
        const built = memberNode(`${id}/c:${index}`, source.members, title, source.logoSvg, { sources: host.routable, listUnread: true })!;
        const resolvedTitle = built.node.childIds.length > 0 ? built.node.title : title;
        // The row is a model first: its tube and path carry the model's name.
        const node: MenubarRouteNode = {
          ...built.node,
          title: resolvedTitle,
          cell: { ...built.node.cell, name: source.model.name },
          ...(built.node.childIds.length > 0 && built.value !== null
            ? { headlinePrimary: t('routing.left', { name: resolvedTitle, n: built.value }) }
            : {}),
        };
        return keep({ ...built, node });
      });
      routeBuilt.push(group(id, routeName, host.routeLogo, rows, 'routing.models'));
    }
  }

  // Accounts no merged provider took whole keep their own tube; a pool of them reads as one. A
  // pool's node id names its provider and computer: the native panel keeps the open layer by id, so
  // a pool that goes away must not hand its id to the next one.
  const pools = new Map<string, MenubarSourceInput[]>();
  const loose: Built[] = [];
  const standaloneLeaves: { built: Built; providerLabel: string }[] = [];
  const standaloneModels = (source: MenubarSourceInput) => liveAntigravityGeminiModels.get(source.id);
  const pushLooseLeaf = (source: MenubarSourceInput): void => {
    const built = leaf(`a:${source.id}`, source, standaloneModels(source));
    loose.push(built);
    const providerLabel = host.providerName?.(source)?.trim();
    if (providerLabel) standaloneLeaves.push({ built, providerLabel });
  };
  for (const source of host.visible) {
    if (covered.has(source.id)) continue;
    if (source.kind === 'subscription' && source.pooled && !source.shared) {
      const key = `p:${source.device ? `remote:${source.device.id}:` : ''}${source.providerId}`;
      pools.set(key, [...(pools.get(key) ?? []), source]);
    } else {
      pushLooseLeaf(source);
    }
  }
  for (const [id, members] of pools) {
    if (members.length === 1) {
      pushLooseLeaf(members[0]!);
      continue;
    }
    const first = members[0]!;
    const name = first.kind === 'subscription'
      ? [displayName(first.providerName?.trim() || first.brand), first.device?.name].filter(Boolean).join(' · ')
      : '';
    loose.push(group(id, name, first.logoSvg, members.map((source) => leaf(`${id}/a:${source.id}`, source, standaloneModels(source))), 'routing.accounts'));
  }

  // On the top row of Providers, a standalone single-account subscription reads by its provider
  // name ("Grok", "Codex") whenever that name is unique on the row, rather than an email handle;
  // colliding siblings keep their account handle so the user can tell them apart.
  const topNameCounts = new Map<string, number>();
  const countTopName = (name: string) => {
    const key = name.trim().toLowerCase();
    if (key) topNameCounts.set(key, (topNameCounts.get(key) ?? 0) + 1);
  };
  for (const item of mergedBuilt) countTopName(item.node.title);
  for (const item of loose) {
    const leafEntry = standaloneLeaves.find((entry) => entry.built === item);
    countTopName(leafEntry ? leafEntry.providerLabel : item.node.title);
  }
  for (const { built, providerLabel } of standaloneLeaves) {
    if (topNameCounts.get(providerLabel.toLowerCase()) !== 1) continue;
    if (built.node.cell.name === providerLabel && built.node.title === providerLabel) continue;
    built.node = { ...built.node, title: providerLabel, cell: { ...built.node.cell, name: providerLabel } };
    keep(built);
  }

  const scope = (id: MenubarRoutingScopeId, label: string, built: Built[]): MenubarRoutingScope => {
    const top = built.filter((item) => (item.value ?? 0) > 0).sort((a, b) => (b.value ?? 0) - (a.value ?? 0))[0];
    const expiringBuckets = built.flatMap((item) => item.expiring);
    const uniqueExpiring = invitationsOf(expiringBuckets);
    const measured = built.flatMap((item) => item.ownPoolMembers);
    const invitations = new Map(uniqueExpiring.map((item) => [item.key, item]));
    const byAccount = new Map<string, QuotaPoolMemberInput[]>();
    if (id !== 'routes') for (const member of measured) {
      const source = visibleById.get(member.id);
      const key = source ? accountKeyOf(source) : (member.dedupeKey ?? member.id);
      const accounts = byAccount.get(key) ?? [];
      accounts.push(member);
      byAccount.set(key, accounts);
    }
    const scopeMembers = id === 'routes' ? measured : [...byAccount].flatMap(([key, accounts]) => {
      const invitation = invitations.get(key);
      const first = accounts[0]!;
      const invited = invitation && accounts.find((member) =>
        member.id === invitation.item.detailId && (member.dedupeKey ?? member.id) === invitation.poolKey,
      );
      if (invited) return [{ ...invited, dedupeKey: key }];
      if (accounts.length === 1) return [{ ...first, dedupeKey: key }];
      return [...new Map(accounts.map((member) => [member.id, member])).values()].map((member) => {
        const source = visibleById.get(member.id);
        const canonical = source ? host.read(source).poolMember : undefined;
        return { ...(canonical ?? member), dedupeKey: key };
      });
    });
    const scopePool = scopeMembers.length > 0 ? computeWeightedQuotaPool(scopeMembers, host.nowMs) : null;
    // The members above are keyed by account outside the routes scope, and by quota bucket inside it.
    const scopeExpiring = id === 'routes'
      ? uniqueExpiring
      : uniqueExpiring.map(({ key, name, remaining }) => ({ key, name, remaining }));
    const expiringPercent = summarizePoolExpiring(scopeExpiring, scopePool)?.poolPercent ?? null;
    const expiringItems = uniqueExpiring.map((entry) => entry.item);
    return {
      id,
      label,
      headlinePrimary: top ? t('headline.recommend', { name: top.node.title }) : host.flat.primary,
      headlineSecondary: uniqueExpiring.length > 0 ? expiringLine(uniqueExpiring.length) : host.flat.secondary,
      headlineAlert: uniqueExpiring.length > 0 ? true : host.flat.alert,
      ...(expiringPercent !== null ? {
        headlineExpiringPercent: expiringPercent,
        headlineExpiringBadge: expiringBadge(uniqueExpiring.length),
        expiringItems,
      } : {}),
      ...optionalAlert(alertFor(built)),
      nodeIds: built.map((item) => item.node.id),
    };
  };

  const scopes: MenubarRoutingScope[] = [];
  if (mergedBuilt.length > 0) {
    const top = [...mergedBuilt, ...loose].sort((a, b) => a.order - b.order);
    scopes.push(scope('merged', t('routing.scopeMerged'), top));
  }
  if (routeBuilt.length > 0 || liveAntigravityGeminiModels.size > 0) {
    if (scopes.length === 0) {
      // No merged provider: every standalone provider still sits in the Providers tab beside Smart routing.
      const top = [...loose].sort((a, b) => a.order - b.order);
      scopes.push(scope('accounts', t('routing.scopeMerged'), top));
    }
    if (routeBuilt.length > 0) scopes.push(scope('routes', t('routing.scopeRoutes'), routeBuilt));
  }
  if (scopes.length === 0) return undefined;

  const reachable = new Set<string>();
  const visit = (id: string): void => {
    if (reachable.has(id) || !nodes[id]) return;
    reachable.add(id);
    for (const child of nodes[id]!.childIds) visit(child);
  };
  for (const item of scopes) for (const id of item.nodeIds) visit(id);
  for (const id of Object.keys(nodes)) if (!reachable.has(id)) delete nodes[id];

  const preferred = host.settings.routingScope;
  return {
    defaultScope: preferred && scopes.some((item) => item.id === preferred) ? preferred : scopes[0]!.id,
    scopes,
    nodes,
  };
}

import { isDataOwnerPushStamp, type DataOwnerPushStamp } from './dataOwnerPush.js';
import { projectKeyComparisonKey, type ProjectKeyComparisonScope } from './projectKeys.js';
import { isValidPluginStoragePart } from './pluginIdentity.js';

export const SIDEBAR_PINNED_ORDER_MAX_ENTRIES = 10_000;
export const SIDEBAR_PINNED_ORDER_ENTRY_MAX_LENGTH = 4_096;
export const SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES = 1_000;

export function isSidebarGhostId(value: unknown): value is string {
  return typeof value === 'string' && isValidPluginStoragePart(value);
}

export interface SidebarSettingsSnapshot extends DataOwnerPushStamp {
  readonly pinnedOrderIsAuthoritative: boolean;
  readonly pinnedOrder: string[];
  readonly hiddenProjectKeys: string[];
  readonly hiddenMainViewGhostIds: string[];
}

export interface SidebarLegacyRendererOwnerClaim extends DataOwnerPushStamp {
  readonly claimed: boolean;
  readonly canInitialize: boolean;
  readonly pinnedLegacyConsumed: boolean;
}

export type SidebarPinnedOrderMutation =
  | {
      readonly kind: 'reorder';
      readonly baseOrder: readonly string[];
      readonly order: readonly string[];
    }
  | { readonly kind: 'promote'; readonly entryId: string }
  | { readonly kind: 'remove'; readonly entryId: string }
  | { readonly kind: 'migrate-legacy'; readonly order: readonly string[] };

const PINNED_PROJECT_ENTRY_PREFIX = 'project:';

export function sidebarPinnedEntryComparisonKey(entryId: string, localPlatform: ProjectKeyComparisonScope): string {
  if (!entryId.startsWith(PINNED_PROJECT_ENTRY_PREFIX)) return entryId;
  const projectKey = entryId.slice(PINNED_PROJECT_ENTRY_PREFIX.length);
  const comparisonKey = projectKeyComparisonKey(projectKey, localPlatform);
  return comparisonKey == null ? entryId : `${PINNED_PROJECT_ENTRY_PREFIX}${comparisonKey}`;
}

export interface SidebarPinnedOrderWriteRequest extends DataOwnerPushStamp {
  readonly mutation: SidebarPinnedOrderMutation;
}

export interface SidebarProjectHiddenWriteRequest extends DataOwnerPushStamp {
  readonly projectKey: string;
  readonly hidden: boolean;
}

export interface SidebarMainViewHiddenWriteRequest extends DataOwnerPushStamp {
  readonly ghostId: string;
  readonly hidden: boolean;
}

export function normalizeSidebarPinnedOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const order: string[] = [];
  for (const entry of value) {
    if (
      typeof entry !== 'string' ||
      entry.length === 0 ||
      entry.length > SIDEBAR_PINNED_ORDER_ENTRY_MAX_LENGTH ||
      seen.has(entry)
    ) {
      continue;
    }
    seen.add(entry);
    order.push(entry);
    if (order.length >= SIDEBAR_PINNED_ORDER_MAX_ENTRIES) break;
  }
  return order;
}

export function isSidebarSettingsSnapshot(value: unknown): value is SidebarSettingsSnapshot {
  if (!isDataOwnerPushStamp(value)) return false;
  const candidate = value as Partial<SidebarSettingsSnapshot>;
  return (
    typeof candidate.pinnedOrderIsAuthoritative === 'boolean' &&
    isStringArray(candidate.pinnedOrder) &&
    isStringArray(candidate.hiddenProjectKeys) &&
    isHiddenMainViewGhostIds(candidate.hiddenMainViewGhostIds) &&
    (candidate.pinnedOrderIsAuthoritative || candidate.pinnedOrder.length === 0)
  );
}

export function isSidebarLegacyRendererOwnerClaim(
  value: unknown,
): value is SidebarLegacyRendererOwnerClaim {
  return (
    isDataOwnerPushStamp(value) &&
    typeof (value as Partial<SidebarLegacyRendererOwnerClaim>).claimed === 'boolean' &&
    typeof (value as Partial<SidebarLegacyRendererOwnerClaim>).canInitialize === 'boolean' &&
    typeof (value as Partial<SidebarLegacyRendererOwnerClaim>).pinnedLegacyConsumed === 'boolean'
  );
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function isHiddenMainViewGhostIds(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= SIDEBAR_HIDDEN_MAIN_VIEW_MAX_ENTRIES &&
    value.every(isSidebarGhostId) &&
    new Set(value).size === value.length
  );
}

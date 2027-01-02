import { PROVIDER_QUOTA_REF } from '../../shared/providerAccountUsage.js';
import type { MenubarSubscriptionInput } from './snapshot.js';

const SAME_RESET_TOLERANCE_MS = 2 * 60_000;
const SAME_USAGE_TOLERANCE = 3;

function keyKind(key: string): string {
  return key.split(':', 2).join(':');
}

function confirmedQuotaIdentity(source: MenubarSubscriptionInput): string | null {
  const ref = source[PROVIDER_QUOTA_REF];
  if (typeof ref !== 'string' || !ref) return null;
  return JSON.stringify(['quota-account', source.device?.id ?? 'local', ref]);
}

function sameWindows(a: MenubarSubscriptionInput, b: MenubarSubscriptionInput): boolean {
  const limits = (source: MenubarSubscriptionInput) => source.windows.filter((window) => window.kind !== 'scoped');
  const left = limits(a);
  const right = limits(b);
  if (left.length === 0 || left.length !== right.length) return false;
  return left.every((window) =>
    right.some(
      (other) =>
        other.kind === window.kind &&
        window.resetsAtMs !== null &&
        other.resetsAtMs !== null &&
        Math.abs(other.resetsAtMs - window.resetsAtMs) <= SAME_RESET_TOLERANCE_MS &&
        Math.abs(other.usedPercent - window.usedPercent) <= SAME_USAGE_TOLERANCE,
    ),
  );
}

export function sameSubscriptionAccount(a: MenubarSubscriptionInput, b: MenubarSubscriptionInput): boolean {
  if (a.family !== b.family) return false;
  const left = a.accountKeys ?? [];
  const right = b.accountKeys ?? [];
  const valuesByKind = new Map<string, Set<string>>();
  for (const key of right) {
    const kind = keyKind(key);
    valuesByKind.set(kind, (valuesByKind.get(kind) ?? new Set()).add(key));
  }
  if (left.some((key) => valuesByKind.has(keyKind(key)) && !valuesByKind.get(keyKind(key))!.has(key))) return false;
  if (a.family === 'codex' && (a.pooled || b.pooled) &&
      !left.some(key => (key.startsWith('codex:id:') || key.startsWith('codex:verified:')) && right.includes(key))) return false;
  if (left.some((key) => right.includes(key))) return true;
  if (a.pooled || b.pooled) return false;
  return sameWindows(a, b);
}

function isStrongAccountKey(key: string): boolean {
  const kind = keyKind(key);
  return kind !== 'codex:id' && kind !== 'plugin:engine';
}

export function sameReportedSubscriptionIdentity(a: MenubarSubscriptionInput, b: MenubarSubscriptionInput): boolean {
  if (a.family !== b.family) return false;
  const left = a.accountKeys ?? [];
  const right = b.accountKeys ?? [];
  const valuesByKind = new Map<string, Set<string>>();
  for (const key of right) {
    const kind = keyKind(key);
    valuesByKind.set(kind, (valuesByKind.get(kind) ?? new Set()).add(key));
  }
  if (left.some((key) => valuesByKind.has(keyKind(key)) && !valuesByKind.get(keyKind(key))!.has(key))) return false;
  if (!left.some((key) => isStrongAccountKey(key) && right.includes(key))) return false;
  if (a.family === 'codex' && (a.pooled || b.pooled) &&
      !left.some(key => (key.startsWith('codex:id:') || key.startsWith('codex:verified:')) && right.includes(key))) return false;
  return true;
}

export function sharesSubscriptionIdentity(a: MenubarSubscriptionInput, b: MenubarSubscriptionInput): boolean {
  const left = confirmedQuotaIdentity(a);
  const right = confirmedQuotaIdentity(b);
  if (left !== null || right !== null) return left !== null && left === right;
  return !!a.accountKeys?.some(key => b.accountKeys?.includes(key)) && sameSubscriptionAccount(a, b);
}

function orderedSubscriptionSources(sources: readonly MenubarSubscriptionInput[]): { source: MenubarSubscriptionInput; keys: readonly string[] }[] {
  return [...new Set(sources)].map(source => {
    const keys = source.accountKeys ?? [];
    const kinds = new Set(keys.map(keyKind)).size;
    const identity = JSON.stringify([source.family, [...keys].sort(), !!source.pooled, confirmedQuotaIdentity(source)]);
    return { source, keys, kinds, identity };
  }).sort((a, b) => b.kinds - a.kinds || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
}

export function countSubscriptionAccounts(sources: MenubarSubscriptionInput[]): number {
  const kept: MenubarSubscriptionInput[] = [];
  for (const { source } of orderedSubscriptionSources(sources)) {
    if (!kept.some(other => sharesSubscriptionIdentity(source, other))) kept.push(source);
  }
  return kept.length;
}

export function unifiedSubscriptionAccountKeys(
  sources: readonly MenubarSubscriptionInput[],
): ReadonlyMap<MenubarSubscriptionInput, string> {
  const ordered = orderedSubscriptionSources(sources);
  const groups: { representative: MenubarSubscriptionInput; members: MenubarSubscriptionInput[]; keys: Set<string> }[] = [];
  for (const { source, keys } of ordered) {
    const group = groups.find(item => sharesSubscriptionIdentity(source, item.representative));
    if (group) {
      group.members.push(source);
      for (const key of keys) group.keys.add(key);
      continue;
    }
    groups.push({ representative: source, members: [source], keys: new Set(keys) });
  }
  const result = new Map<MenubarSubscriptionInput, string>();
  for (const group of groups) {
    const key = confirmedQuotaIdentity(group.representative) ?? (group.members.length > 1
      ? JSON.stringify(['account', ...[...group.keys].sort()])
      : group.representative.accountKeys?.[0] ?? group.representative.id);
    for (const member of group.members) result.set(member, key);
  }
  return result;
}

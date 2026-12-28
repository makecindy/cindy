import type { MenubarSubscriptionInput } from './snapshot.js';

const SAME_RESET_TOLERANCE_MS = 2 * 60_000;
const SAME_USAGE_TOLERANCE = 3;

function keyKind(key: string): string {
  return key.split(':', 2).join(':');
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
  return !!a.accountKeys?.some(key => b.accountKeys?.includes(key)) && sameSubscriptionAccount(a, b);
}

export function countSubscriptionAccounts(sources: MenubarSubscriptionInput[]): number {
  const ordered = sources.map(source => {
    const keys = source.accountKeys ?? [];
    const kinds = new Set(keys.map(keyKind)).size;
    const identity = JSON.stringify([source.family, [...keys].sort(), !!source.pooled]);
    return { source, kinds, identity };
  });
  ordered.sort((a, b) => b.kinds - a.kinds || (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
  const kept: MenubarSubscriptionInput[] = [];
  for (const { source } of ordered) {
    if (!kept.some(other => sharesSubscriptionIdentity(source, other))) kept.push(source);
  }
  return kept.length;
}

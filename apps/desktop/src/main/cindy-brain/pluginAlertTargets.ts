import { createHash } from 'node:crypto';
import { isScopedPeer } from '@cindy/device-link';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';

export interface AlertTarget {
  key: string;
  device: string;
  since: number;
}
export interface AlertList {
  targets: AlertTarget[];
}

export function pluginAlertKey(instance: string, approval: string) {
  return createHash('sha256')
    .update(JSON.stringify([instance, approval]))
    .digest('hex');
}

export function validAlertPhone(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{1,159}$/.test(id) && !isScopedPeer(id);
}

export function normalizeAlertList(raw: unknown): AlertList {
  const targets: AlertTarget[] = [];
  const input = (raw as Partial<AlertList> | null)?.targets;
  if (!Array.isArray(input)) return { targets };
  const seen = new Set<string>();
  for (const item of input) {
    if (targets.length >= 256) break;
    if (
      typeof item?.key !== 'string' ||
      !/^[0-9a-f]{64}$/.test(item.key) ||
      !validAlertPhone(item.device) ||
      !Number.isSafeInteger(item.since) ||
      item.since <= 0
    )
      continue;
    if (seen.has(item.key + item.device)) continue;
    seen.add(item.key + item.device);
    targets.push({ key: item.key, device: item.device, since: item.since });
  }
  return { targets };
}

export function setAlertChoice(list: AlertList, key: string, device: string, enabled: boolean, now: number) {
  if (!validAlertPhone(device)) throw Error('INVALID_TARGET');
  const targets = list.targets.filter((t) => t.key !== key || t.device !== device);
  if (enabled) {
    if (targets.length >= 256) throw Error('ALERT_LIMIT');
    targets.push({ key, device, since: now });
  }
  return { targets };
}

export function selectedPhones(list: AlertList, key: string, at: number, now: number) {
  if (!Number.isSafeInteger(at) || at > now || now - at > 60000) return [];
  return list.targets.filter((t) => t.key === key && t.since < at).map((t) => t.device);
}

export type PluginAlertSender = (key: string, phone: string) => boolean;

export function dispatchPluginAlert(
  ghost: InstalledGhost | null,
  at: number,
  deps: {
    phones: (key: string, at: number) => string[];
    current: () => boolean;
    send: PluginAlertSender;
  },
) {
  if (!deps.current() || !ghost?.enabled || ghost.approval?.state !== 'approved' ||
      !ghost.manifest.mobile || !ghost.manifest.panel || ghost.manifest.badge !== true) return;
  const key = pluginAlertKey(installedGhostStoragePart(ghost), ghostInstallApprovalToken(ghost.approval));
  for (const phone of deps.phones(key, at)) {
    if (!deps.current()) return;
    deps.send(key, phone);
  }
}

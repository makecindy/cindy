import { PUSH_FORWARD_ALLOWLIST, REMOTE_INVOKE_ALLOWLIST } from './allowlist.js';
import { DIRECT_LINK_SIGNAL } from './directNegotiation.js';
import { IM_SCHEDULER_PUSH_CHANNEL } from './discordSchedulerProtocol.js';
import { PLUGIN_SYNC_CHANNEL } from './pluginSyncProtocol.js';
import type { Envelope } from './protocol.js';
import { parseProviderSharePeer } from './providerSharePeer.js';
import { REMOTE_PLUGIN_CATALOG_CHANNEL, REMOTE_PLUGIN_RECEIPT_CHANNEL } from './remotePluginCall.js';
import { DL_REMOTE_TERMINAL_EVENT_CHANNEL } from './remoteTerminal.js';
import { parseSharedTaskPeer } from './sharedTaskPeer.js';
import { SSH_ACCESS_ANNOUNCE_CHANNEL } from './sshAccess.js';
import { PROVIDER_SHARE_INSIGHTS_DIAGNOSTIC_CHANNEL, shortDeviceRef } from './stallDiagnostics.js';
import { FILE_BROWSER_EVENT_CHANNEL, MAKER_EVENT_BATCH_CHANNEL } from './topics.js';
import { DL_VOICE_CALL_EVENT_CHANNEL } from './voiceCall.js';

export const BACKLOG_WARN_MESSAGES = 48;
export const BACKLOG_WARN_BYTES = 4 * 1024 * 1024;
export const BACKLOG_WARN_INTERVAL_MS = 30_000;
const TOP_CHANNELS = 6;
const TOP_PEERS = 5;

export const PROTOCOL_BACKLOG_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  MAKER_EVENT_BATCH_CHANNEL,
  FILE_BROWSER_EVENT_CHANNEL,
  IM_SCHEDULER_PUSH_CHANNEL,
  PLUGIN_SYNC_CHANNEL,
  REMOTE_PLUGIN_CATALOG_CHANNEL,
  REMOTE_PLUGIN_RECEIPT_CHANNEL,
  SSH_ACCESS_ANNOUNCE_CHANNEL,
  DL_VOICE_CALL_EVENT_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  DIRECT_LINK_SIGNAL,
  'device-link:remote-control-consent',
  'device-link:voice:dictionary:snapshot',
  'device-link:voice:dictionary:sync-state',
]);

export interface BacklogEntry {
  bytes: number;
  diagChannel?: string;
  path?: string;
}

export interface BacklogPeer {
  pending: ReadonlyMap<number, BacklogEntry>;
  pendingBytes: number;
}

export function isBacklogChannel(channel: unknown): channel is string {
  return typeof channel === 'string'
    && (channel === PROVIDER_SHARE_INSIGHTS_DIAGNOSTIC_CHANNEL
      || REMOTE_INVOKE_ALLOWLIST.has(channel)
      || PUSH_FORWARD_ALLOWLIST.has(channel)
      || PROTOCOL_BACKLOG_PUSH_CHANNELS.has(channel));
}

function knownChannel(channel: unknown): string {
  return isBacklogChannel(channel) ? channel : 'unknown';
}

export function backlogLabel(env: Envelope, replyChannel?: string): string {
  if (env.kind === 'invoke-result') return `result:${knownChannel(replyChannel)}`;
  if (env.kind === 'invoke' || env.kind === 'push') {
    return `${env.kind}:${knownChannel((env.payload as { channel?: unknown } | undefined)?.channel)}`;
  }
  return env.kind;
}

export function summarizeQueuedChannels(entries: Iterable<BacklogEntry>): string {
  const counts = new Map<string, number>();
  for (const { diagChannel = 'unknown' } of entries) {
    counts.set(diagChannel, (counts.get(diagChannel) ?? 0) + 1);
  }
  return [...counts].map(([label, count]) => `${label}=${count}`).join(',');
}

const kib = (bytes: number) => Math.round(bytes / 1024);

export function backlogPeerTag(id: string): string {
  const share = parseProviderSharePeer(id);
  if (share) return `share:${shortDeviceRef(share.deviceId)}`;
  const task = parseSharedTaskPeer(id);
  if (task) return `task:${shortDeviceRef(task.deviceId)}`;
  return shortDeviceRef(id);
}

function splitByPath(peer: BacklogPeer): { relayCount: number; relayBytes: number; directCount: number; directBytes: number } {
  const split = { relayCount: 0, relayBytes: 0, directCount: 0, directBytes: 0 };
  for (const entry of peer.pending.values()) {
    if (entry.path === 'direct') {
      split.directCount++;
      split.directBytes += entry.bytes;
    } else {
      split.relayCount++;
      split.relayBytes += entry.bytes;
    }
  }
  return split;
}

export function summarizeBacklog(
  dst: string,
  peers: ReadonlyMap<string, BacklogPeer>,
  reason: 'high' | 'full',
): string {
  const focus = peers.get(dst);
  const channels = new Map<string, { count: number; bytes: number }>();
  for (const entry of focus?.pending.values() ?? []) {
    const label = entry.diagChannel ?? 'unlabeled';
    const total = channels.get(label) ?? { count: 0, bytes: 0 };
    total.count++;
    total.bytes += entry.bytes;
    channels.set(label, total);
  }
  const top = [...channels]
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .slice(0, TOP_CHANNELS)
    .map(([label, total]) => `${label}=${total.count}/${kib(total.bytes)}KiB`);
  const focusSplit = focus ? splitByPath(focus) : { directCount: 0, directBytes: 0 };
  const others = [...peers]
    .filter(([id]) => id !== dst)
    .map(([id, peer]) => ({ tag: backlogPeerTag(id), ...splitByPath(peer) }));
  const relayOthers = others.filter(peer => peer.relayCount > 0).sort((a, b) => b.relayBytes - a.relayBytes);
  const relayBytes = relayOthers.reduce((sum, peer) => sum + peer.relayBytes, 0);
  const directCount = others.reduce((sum, peer) => sum + peer.directCount, 0);
  const directBytes = others.reduce((sum, peer) => sum + peer.directBytes, 0);
  const relayTop = relayOthers
    .slice(0, TOP_PEERS)
    .map(peer => `${peer.tag}=${peer.relayCount}/${kib(peer.relayBytes)}KiB`);
  return `device-link send backlog ${reason} dst=${backlogPeerTag(dst)}`
    + ` pending=${focus?.pending.size ?? 0}/${kib(focus?.pendingBytes ?? 0)}KiB`
    + ` direct=${focusSplit.directCount}/${kib(focusSplit.directBytes)}KiB`
    + ` top=[${top.join(',')}]`
    + ` otherPeers=${relayOthers.length}/${kib(relayBytes)}KiB [${relayTop.join(',')}]`
    + ` otherDirect=${directCount}/${kib(directBytes)}KiB`;
}

export class BacklogWarnLimiter {
  private readonly lastAt = new Map<string, number>();

  constructor(private readonly intervalMs = BACKLOG_WARN_INTERVAL_MS) {}

  shouldWarn(key: string, now: number): boolean {
    const last = this.lastAt.get(key);
    if (last !== undefined && now - last < this.intervalMs) return false;
    this.lastAt.delete(key);
    this.lastAt.set(key, now);
    if (this.lastAt.size > 256) this.lastAt.delete(this.lastAt.keys().next().value!);
    return true;
  }
}

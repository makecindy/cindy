import type { PeerAgentNetReply, PeerAgentNetRequest } from '../../../shared/selfHostedRelay';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import type { TopologyNode } from './topologyModel';

export type RemoteSwitchTarget = 'agent-net' | 'device-link';
export type RemoteSwitchStep = 'request' | 'reconnect' | 'confirm' | 'revert';

export type RemoteSwitchEntry =
  | { kind: 'running'; target: RemoteSwitchTarget; step: RemoteSwitchStep }
  | { kind: 'reverted'; target: RemoteSwitchTarget }
  | { kind: 'done'; target: RemoteSwitchTarget };

export type PeerNotReadyReason = 'not-signed-in' | 'secure-storage' | 'relay-identity';
export type PeerDisableBlock = 'encryption-required' | 'controller-encryption-required' | 'agent-net-only-relay';
export type PeerProbe =
  | { kind: 'checking' }
  | { kind: 'ready'; disableBlock: PeerDisableBlock | null }
  | { kind: 'unsupported' }
  | { kind: 'not-ready'; reason: PeerNotReadyReason; disableBlock: PeerDisableBlock | null }
  | { kind: 'unreachable' };

export type RemoteSwitchBlock = 'mobile' | 'peer-control-off' | 'control-off';

export function remoteSwitchAvailability(node: TopologyNode): { visible: false } | { visible: true; block: RemoteSwitchBlock | null } {
  if (!isCindyApp(node.app)) return { visible: false };
  if (node.status === 'offline' || node.status === 'unlinked' || node.status === 'connecting') return { visible: false };
  if (node.attention === 'peer-control-off' || (!node.isMobile && !node.remoteControlEnabled)) return { visible: true, block: 'peer-control-off' };
  if (!node.controlLinkOpen || node.encrypted === undefined) return { visible: false };
  if (node.isMobile) return { visible: true, block: 'mobile' };
  if (!node.controlEnabled) return { visible: true, block: 'control-off' };
  return { visible: true, block: null };
}

export function canAskToSwitch(node: TopologyNode, entry: RemoteSwitchEntry | null): boolean {
  const availability = remoteSwitchAvailability(node);
  return availability.visible && availability.block === null && entry?.kind !== 'running';
}

interface Snapshot {
  entries: ReadonlyMap<string, RemoteSwitchEntry>;
  probes: ReadonlyMap<string, PeerProbe>;
}

const entries = new Map<string, RemoteSwitchEntry>();
const probes = new Map<string, PeerProbe>();
const probing = new Map<string, Promise<PeerProbe>>();
let snapshot: Snapshot = { entries: new Map(), probes: new Map() };
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = { entries: new Map(entries), probes: new Map(probes) };
  for (const listener of listeners) listener();
}

export const remoteSwitchStore = {
  subscribe(cb: () => void): () => void {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  },
  getSnapshot(): Snapshot {
    return snapshot;
  },
};

function set(deviceId: string, entry: RemoteSwitchEntry | null): void {
  if (entry) entries.set(deviceId, entry);
  else entries.delete(deviceId);
  publish();
}

async function ask(deviceId: string, request: PeerAgentNetRequest): Promise<PeerAgentNetReply> {
  const api = window.electronAPI?.selfHostedRelay;
  if (!api) return { ok: false, code: 'NOT_CONNECTED', message: 'no host' };
  try {
    const result = await api.command({ type: 'peer-agent-net', deviceId, request });
    return result.peer ?? { ok: false, code: result.error ?? 'NOT_CONNECTED', message: '' };
  } catch (error) {
    return { ok: false, code: 'NOT_CONNECTED', message: error instanceof Error ? error.message : '' };
  }
}

const switchErrorCode = (reply: PeerAgentNetReply): string | null =>
  reply.ok ? null : (/\[(AGENT_NET_SWITCH_[A-Z_]+)\]/.exec(reply.message)?.[1] ?? null);

function readProbe(reply: PeerAgentNetReply): PeerProbe {
  if (!reply.ok) return reply.code === 'CHANNEL_NOT_ALLOWED' ? { kind: 'unsupported' } : { kind: 'unreachable' };
  const status = reply.result && typeof reply.result === 'object' ? reply.result as Record<string, unknown> : null;
  if (!status || typeof status.enabled !== 'boolean') return { kind: 'unreachable' };
  const disableBlock: PeerDisableBlock | null = status.disableBlocked === 'V2_ONLY_RELAY' || reply.controllerBlock === 'V2_ONLY_RELAY'
    ? 'agent-net-only-relay'
    : reply.controllerBlock === 'ENCRYPTION_REQUIRED' ? 'controller-encryption-required'
      : status.onlyEncrypted === true || status.disableBlocked === 'ENCRYPTION_REQUIRED' ? 'encryption-required' : null;
  if (status.blocked === 'NOT_SIGNED_IN') return { kind: 'not-ready', reason: 'not-signed-in', disableBlock };
  if (status.blocked === 'RELAY_IDENTITY_MISSING') return { kind: 'not-ready', reason: 'relay-identity', disableBlock };
  if (typeof status.blocked === 'string') return { kind: 'not-ready', reason: 'secure-storage', disableBlock };
  return { kind: 'ready', disableBlock };
}

export function switchProbeKind(probe: PeerProbe | undefined, target: RemoteSwitchTarget): PeerProbe['kind'] | PeerDisableBlock {
  if (!probe) return 'checking';
  if (target === 'device-link' && (probe.kind === 'ready' || probe.kind === 'not-ready')) {
    return probe.disableBlock ?? 'ready';
  }
  return probe.kind;
}

export function probePeer(deviceId: string): Promise<PeerProbe> {
  const inFlight = probing.get(deviceId);
  if (inFlight) return inFlight;
  if (!probes.has(deviceId)) {
    probes.set(deviceId, { kind: 'checking' });
    publish();
  }
  const run = ask(deviceId, { action: 'status' }).then((reply) => {
    const answer = readProbe(reply);
    probes.set(deviceId, answer);
    probing.delete(deviceId);
    publish();
    return answer;
  });
  probing.set(deviceId, run);
  return run;
}

export type RemoteSwitchResult = 'done' | 'reverted' | 'unsupported' | 'not-ready' | PeerDisableBlock | 'busy' | 'failed';

const RETRY_MS = 1_000;
const OFF_SETTLE_MS = 30_000;
const DEADLINE_MARGIN_MS = 1_500;
const FIRST_TRY_DELAY_MS = 1_000;

const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

function newSwitchId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const running = new Map<string, Promise<RemoteSwitchResult>>();

function readStatus(reply: PeerAgentNetReply): Record<string, unknown> | null {
  return reply.ok && reply.result && typeof reply.result === 'object' ? reply.result as Record<string, unknown> : null;
}

function reachedState(reply: PeerAgentNetReply, enabled: boolean): boolean {
  const status = readStatus(reply);
  return status?.enabled === enabled && status.encrypted === enabled && status.pending !== true;
}

export function startRemoteSwitch(deviceId: string, target: RemoteSwitchTarget): Promise<RemoteSwitchResult> {
  const existing = running.get(deviceId);
  if (existing) return existing;
  const task = runSwitch(deviceId, target).finally(() => running.delete(deviceId));
  running.set(deviceId, task);
  return task;
}

async function runSwitch(deviceId: string, target: RemoteSwitchTarget): Promise<RemoteSwitchResult> {
  const enabled = target === 'agent-net';
  const switchId = newSwitchId();
  set(deviceId, { kind: 'running', target, step: 'request' });
  const reply = await ask(deviceId, { action: 'set', enabled, switchId });
  if (!reply.ok) {
    set(deviceId, null);
    const code = switchErrorCode(reply);
    const disableBlock: PeerDisableBlock | null = code === 'AGENT_NET_SWITCH_ENCRYPTION_REQUIRED' ? 'encryption-required'
      : code === 'AGENT_NET_SWITCH_CONTROLLER_ENCRYPTION_REQUIRED' ? 'controller-encryption-required'
        : code === 'AGENT_NET_SWITCH_V2_ONLY_RELAY' ? 'agent-net-only-relay' : null;
    if (disableBlock) {
      probes.set(deviceId, { kind: 'ready', disableBlock });
      publish();
      return disableBlock;
    }
    if (reply.code === 'CHANNEL_NOT_ALLOWED') {
      probes.set(deviceId, { kind: 'unsupported' });
      publish();
      return 'unsupported';
    }
    if (code === 'AGENT_NET_SWITCH_NOT_READY') {
      probing.delete(deviceId);
      void probePeer(deviceId);
      return 'not-ready';
    }
    return code === 'AGENT_NET_SWITCH_BUSY' ? 'busy' : 'failed';
  }
  const accepted = reply.result && typeof reply.result === 'object' ? reply.result as Record<string, unknown> : {};
  const confirmWithinMs = typeof accepted.confirmWithinMs === 'number' && accepted.confirmWithinMs > 0 ? accepted.confirmWithinMs : null;
  const startedAt = Date.now();
  set(deviceId, { kind: 'running', target, step: 'reconnect' });
  await sleep(FIRST_TRY_DELAY_MS);

  if (!enabled || confirmWithinMs === null) {
    const until = startedAt + OFF_SETTLE_MS;
    let reached = false;
    while (Date.now() < until) {
      const status = await ask(deviceId, { action: 'status' });
      const probe = !enabled ? readProbe(status) : null;
      if (probe && (probe.kind === 'ready' || probe.kind === 'not-ready') && probe.disableBlock) {
        set(deviceId, null);
        probes.set(deviceId, probe);
        publish();
        return probe.disableBlock;
      }
      if (reachedState(status, enabled)) {
        reached = true;
        break;
      }
      await sleep(RETRY_MS);
    }
    if (!reached) {
      set(deviceId, null);
      return 'failed';
    }
    set(deviceId, { kind: 'done', target });
    return 'done';
  }

  const deadline = startedAt + confirmWithinMs - DEADLINE_MARGIN_MS;
  while (Date.now() < deadline) {
    const confirmed = await ask(deviceId, { action: 'confirm', switchId });
    if (confirmed.ok) {
      set(deviceId, { kind: 'done', target });
      return 'done';
    }
    const code = switchErrorCode(confirmed);
    if (code === 'AGENT_NET_SWITCH_STALE') {
      if (reachedState(await ask(deviceId, { action: 'status' }), true)) {
        set(deviceId, { kind: 'done', target });
        return 'done';
      }
      break;
    }
    if (code === 'AGENT_NET_SWITCH_NOT_ON_AGENT_NET') set(deviceId, { kind: 'running', target, step: 'confirm' });
    await sleep(RETRY_MS);
  }
  set(deviceId, { kind: 'running', target, step: 'revert' });
  await sleep(1_500);
  const finalStatus = await ask(deviceId, { action: 'status' });
  if (reachedState(finalStatus, true)) {
    set(deviceId, { kind: 'done', target });
    return 'done';
  }
  const state = readStatus(finalStatus);
  if (state?.enabled !== false || state.pending === true) {
    set(deviceId, null);
    return 'failed';
  }
  set(deviceId, { kind: 'reverted', target });
  return 'reverted';
}

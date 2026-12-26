import type { InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import { identityFromSeed, type Identity } from '@cindy/agent-net-relay';
import { parseProviderShareAgentNetLinkResponse } from '../../shared/providerShareAgentNetLink.js';
import { linkedRouteValid, stripLinkedServerSlash, type JoinedLink, type LinkRoute } from './agentNetLinkedSharesVaultCore.js';

export const LINKED_JOIN_LIMITS = {
  unsupportedCooldownMs: 30 * 60_000,
  reconnectClearFloorMs: 60_000,
  transientBackoffLadderMs: [5_000, 10_000, 30_000, 60_000, 120_000, 300_000] as const,
  hostReconnectWakeFloorMs: 5_000,
  relinkOnHostUnavailableStreak: 3,
  relinkMinIntervalMs: 5 * 60_000,
  linkNextSharePacingMs: 100,
  defaultRateLimitCooldownMs: 60_000,
  maxServerRetryAfterMs: 30 * 60_000,
  maxNotedExecutors: 512,
} as const;

export const LINKED_JOIN_NOTES = {
  shared: '加入方建链的纯逻辑（冷却与退避、候选挑选、过期判定、路由验收、拒绝分类），桌面 agentNetLinkedShares 与 Host providerShareLinkedJoinCore 共用，行为以桌面为准。',
  refusal: '拒绝分三类：CHANNEL_NOT_ALLOWED/ACCESS_REVOKED 与 agent-net-off、relay-unsupported、limit-reached、无法解析为不支持（冷却 30 分钟，已加入的退回 Device Link）；link-failed 与其他调用错误为暂时失败（阶梯退避）；rate-limited 按服务器给的等待时间。',
  random: '退避抖动的随机数由调用方传入，测试可固定；缺省用 Math.random。',
} as const;

export interface LinkedJoinCooldown { until: number; kind: 'unsupported' | 'transient' | 'rate-limited'; failures: number }

export type LinkedJoinRefusal =
  | { kind: 'unsupported'; reason: string }
  | { kind: 'transient'; reason: string }
  | { kind: 'rate-limited'; reason: string; retryAfterMs?: number };

export function jitteredTransientBackoffMs(failures: number, serverRetryUntil = 0, now = Date.now(), random: () => number = Math.random): number {
  const ladder = LINKED_JOIN_LIMITS.transientBackoffLadderMs;
  const base = ladder[Math.min(Math.max(0, failures - 1), ladder.length - 1)];
  const jittered = Math.round(base * (0.7 + random() * 0.3));
  const serverWait = serverRetryUntil > now ? serverRetryUntil - now : 0;
  return serverWait > 0 ? serverWait + jittered : jittered;
}

export function transientCooldown(previous: LinkedJoinCooldown | undefined, now: number, random?: () => number): LinkedJoinCooldown {
  const failures = previous?.kind === 'transient' ? previous.failures + 1 : 1;
  return { until: now + jitteredTransientBackoffMs(failures, 0, now, random), kind: 'transient', failures };
}

export function unsupportedCooldown(now: number): LinkedJoinCooldown {
  return { until: now + LINKED_JOIN_LIMITS.unsupportedCooldownMs, kind: 'unsupported', failures: 1 };
}

export function rateLimitedCooldown(now: number, retryAfterMs?: number): LinkedJoinCooldown {
  const wait = retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0
    ? Math.min(LINKED_JOIN_LIMITS.maxServerRetryAfterMs, Math.max(LINKED_JOIN_LIMITS.transientBackoffLadderMs[0], Math.ceil(retryAfterMs)))
    : LINKED_JOIN_LIMITS.defaultRateLimitCooldownMs;
  return { until: now + wait, kind: 'rate-limited', failures: 1 };
}

export function cooldownFor(refusal: LinkedJoinRefusal, previous: LinkedJoinCooldown | undefined, now: number, random?: () => number) {
  return refusal.kind === 'rate-limited' ? rateLimitedCooldown(now, refusal.retryAfterMs)
    : refusal.kind === 'transient' ? transientCooldown(previous, now, random) : unsupportedCooldown(now);
}

export function presenceClearsCooldown(cooldown: LinkedJoinCooldown | undefined, attemptAt: number, now: number): boolean {
  if (!cooldown || cooldown.kind === 'rate-limited') return false;
  const floor = cooldown.kind === 'transient' ? LINKED_JOIN_LIMITS.hostReconnectWakeFloorMs : LINKED_JOIN_LIMITS.reconnectClearFloorMs;
  return now - attemptAt >= floor;
}

export function staleJoinedShareIds(joined: readonly JoinedLink[], received: readonly ProviderShareReceived[],
  confirmedShareIds: ReadonlySet<string> | null): string[] {
  const byId = new Map(received.map(share => [share.shareId, share]));
  return joined.filter(link => {
    const share = byId.get(link.shareId);
    return share ? share.status !== 'active' || share.memberId !== link.memberId || share.hostDeviceId !== link.route.hostDeviceId
      : !!confirmedShareIds && !confirmedShareIds.has(link.shareId);
  }).map(link => link.shareId);
}

export function pickLinkCandidate(input: {
  received: readonly ProviderShareReceived[];
  joined: readonly JoinedLink[];
  cooldown: ReadonlyMap<string, LinkedJoinCooldown>;
  isAgentNetShare(shareId: string): boolean;
  realm: string;
  now: number;
}): { candidate: ProviderShareReceived | null; soonestRetryMs: number | null } {
  let soonestRetryMs: number | null = null;
  for (const share of input.received) {
    if (share.status !== 'active' || !(share.hostDeviceOnline ?? share.hostOnline) || share.owner.region !== input.realm
      || input.joined.some(j => j.shareId === share.shareId) || input.isAgentNetShare(share.shareId)) continue;
    const cd = input.cooldown.get(share.shareId);
    if (!cd || cd.until <= input.now) return { candidate: share, soonestRetryMs };
    if (cd.kind === 'transient' || cd.kind === 'rate-limited') {
      const wait = cd.until - input.now;
      if (soonestRetryMs === null || wait < soonestRetryMs) soonestRetryMs = wait;
    }
  }
  return { candidate: null, soonestRetryMs };
}

export function readLinkAnswer(result: InvokeResultPayload): { route: LinkRoute } | LinkedJoinRefusal {
  if (!result.ok) {
    const code = result.error.code;
    return code === 'CHANNEL_NOT_ALLOWED' || code === 'ACCESS_REVOKED' ? { kind: 'unsupported', reason: code } : { kind: 'transient', reason: code };
  }
  const parsed = parseProviderShareAgentNetLinkResponse(result.result);
  if (!parsed || 'unavailable' in parsed) {
    const reason = parsed && 'unavailable' in parsed ? parsed.unavailable : 'invalid';
    if (reason === 'rate-limited') return { kind: 'rate-limited', reason, retryAfterMs: parsed && 'unavailable' in parsed ? parsed.retryAfterMs : undefined };
    if (reason === 'link-failed') return { kind: 'transient', reason };
    return { kind: 'unsupported', reason };
  }
  return { route: { ...parsed.route, server: stripLinkedServerSlash(parsed.route.server) } };
}

export function joinRouteAcceptable(route: LinkRoute, expected: { base: string | null; realm: string; hostDeviceId: string | undefined }): boolean {
  return !!expected.base && route.server === expected.base && route.region === expected.realm && route.hostDeviceId === expected.hostDeviceId
    && route.networkId.startsWith('account:') && linkedRouteValid(route);
}

export function noteExecutor(noted: Map<string, number>, shareId: string, executorDeviceId: string, expiresAt: number, now: number): void {
  for (const [key, until] of noted) if (until <= now) noted.delete(key);
  if (noted.size >= LINKED_JOIN_LIMITS.maxNotedExecutors) noted.delete(noted.keys().next().value!);
  noted.set(JSON.stringify([shareId, executorDeviceId]), expiresAt);
}

export function linkedTransportIdentity(shareId: string, seed: string, device: string): Identity {
  return identityFromSeed(JSON.stringify(['cindy-agent-net/linked-sharing-transport/1', 'provider-share', shareId]), seed, device);
}

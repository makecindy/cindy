import { isScopedPeer, parseProviderSharePeer, parseRemoteAgentRequest, providerShareHostPeer } from '@cindy/device-link';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import type { ShareLinkTarget } from '../agent/wave4/providerShareExecutorLinkContract.ts';

export const SHARE_LINK_TARGET_NOTES = {
  pure: '分享发送目标核对与请求形状校验，不依赖同区链路，跨区发送口可直接复用。',
  grant: '执行电脑授权是否过期、是否当前代次只看 assertCurrent()，这里不比时间也不比 generation。',
  shapes: '每种请求按远端对话协议各自的形状和大小上限校验，再按目标角色和阶段查放行表。',
} as const;

export const SHARE_OWNER_CONVERSATION_OPS: ReadonlySet<string> = new Set(['open', 'call', 'poll', 'push', 'reply', 'close', 'upload']);
export const SHARE_OWNER_LINK_OPS: ReadonlySet<string> = new Set(['caps', 'direct-locate', 'allocate', 'direct-release']);
export const SHARE_PENDING_EXECUTOR_OPS: ReadonlySet<string> = new Set(['caps']);
export const SHARE_GRANTED_EXECUTOR_OPS: ReadonlySet<string> = new Set(['caps', 'open', 'call', 'poll', 'push', 'reply', 'close', 'upload']);

export interface ResolvedShareLinkTarget {
  readonly role: 'owner' | 'executor';
  readonly wirePeer: string;
  readonly shareId: string;
  readonly hostDeviceId: string;
  readonly ownerPeer: string;
  readonly ops: ReadonlySet<string>;
  assertCurrent(): void;
}

function denied(message: string): Error {
  return createIpcError('PERMISSION_DENIED', message);
}

function hostPeer(wirePeer: unknown): { shareId: string; deviceId: string } | null {
  if (typeof wirePeer !== 'string' || !isScopedPeer(wirePeer)) return null;
  const peer = parseProviderSharePeer(wirePeer);
  return peer?.role === 'host' ? { shareId: peer.shareId, deviceId: peer.deviceId } : null;
}

export function shareLinkRequestOp(args: unknown, allowed: ReadonlySet<string>): string {
  if (!Array.isArray(args) || args.length !== 1) throw denied('A single shared conversation request is required');
  let op: string;
  try {
    op = parseRemoteAgentRequest(args[0]).op;
  } catch {
    throw denied('The shared conversation request is malformed');
  }
  if (!allowed.has(op)) throw denied('This request is not permitted for the shared computer');
  return op;
}

export function resolveShareOwnerConversationTarget(wirePeer: string, receivedShareHost: (shareId: string) => string | null): ResolvedShareLinkTarget | null {
  const peer = hostPeer(wirePeer);
  if (!peer) return null;
  const check = () => {
    if (receivedShareHost(peer.shareId) !== peer.deviceId) throw denied('Approved received share owner changed');
  };
  try { check(); } catch { return null; }
  return {
    role: 'owner', wirePeer, shareId: peer.shareId, hostDeviceId: peer.deviceId, ownerPeer: wirePeer,
    ops: SHARE_OWNER_CONVERSATION_OPS, assertCurrent: check,
  };
}

export function resolveShareLinkTarget(target: ShareLinkTarget, receivedShareHost: (shareId: string) => string | null): ResolvedShareLinkTarget {
  if (!target || typeof target !== 'object') throw denied('A shared computer target is required');
  const peer = hostPeer(target.wirePeer);
  if (!peer || peer.shareId !== target.shareId) throw denied('The shared computer target is not a host of this share');
  if (target.role === 'owner') {
    const access = target.access;
    if (!access || access.shareId !== target.shareId) throw denied('The shared computer access does not match the share');
    const ownerPeer = providerShareHostPeer(target.shareId, access.hostDeviceId);
    const check = () => {
      if (target.wirePeer !== ownerPeer) throw denied('The shared computer target is not the share owner');
      if (receivedShareHost(target.shareId) !== access.hostDeviceId) throw denied('Approved received share owner changed');
      access.assertCurrent();
    };
    check();
    return {
      role: 'owner', wirePeer: target.wirePeer, shareId: target.shareId, hostDeviceId: access.hostDeviceId, ownerPeer,
      ops: SHARE_OWNER_LINK_OPS, assertCurrent: check,
    };
  }
  if (target.role !== 'executor') throw denied('Unknown shared computer target');
  const grant = target.grant;
  if (!grant || typeof grant.assertCurrent !== 'function') throw denied('A shared computer grant is required');
  const phase = grant.phase;
  if (phase !== 'pending' && phase !== 'granted') throw denied('Unknown shared computer grant phase');
  const check = () => {
    if (target.wirePeer !== grant.executorPeer || target.shareId !== grant.shareId) {
      throw denied('The shared computer target does not match the grant');
    }
    if (peer.shareId !== grant.shareId || peer.deviceId !== grant.executorDeviceId) {
      throw denied('The shared computer grant names another computer');
    }
    if (receivedShareHost(grant.shareId) !== grant.hostDeviceId) throw denied('Approved received share owner changed');
    grant.assertCurrent();
  };
  check();
  return {
    role: 'executor', wirePeer: target.wirePeer, shareId: grant.shareId, hostDeviceId: grant.hostDeviceId,
    ownerPeer: providerShareHostPeer(grant.shareId, grant.hostDeviceId),
    ops: phase === 'granted' ? SHARE_GRANTED_EXECUTOR_OPS : SHARE_PENDING_EXECUTOR_OPS, assertCurrent: check,
  };
}

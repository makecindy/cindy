import { randomBytes } from 'node:crypto';
import type { InvokeResultPayload, ProviderShareReceived } from '@cindy/device-link';
import { LINKED_SHARES_LIMITS, sameLinkedRoute, type JoinedLink, type LinkedSharesVault } from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import {
  LINKED_JOIN_LIMITS, cooldownFor, joinRouteAcceptable, linkedTransportIdentity, noteExecutor, pickLinkCandidate,
  presenceClearsCooldown, readLinkAnswer, staleJoinedShareIds, transientCooldown, unsupportedCooldown, type LinkedJoinCooldown,
} from '../../../../desktop/src/main/device-link/agentNetLinkedSharesJoinCore.js';
import { PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL } from '../../../../desktop/src/shared/providerShareAgentNetLink.js';

export const PROVIDER_SHARE_LINKED_JOIN_NOTES = {
  dormant: '加入方建链（§17 L2）：挑候选、向属主登记、冷却与退避、过期清理、同一种子重新登记、执行者记账。休眠，不起定时器：每次调用返回下一次可推进的时间，由调用方再调。',
  live: '套接字的安装、停止与唤醒属于 L3，以 live 端口注入；没有端口时只记账、不连接。每轮已收列表都会对全部已加入链接调 install，端口须把已在跑的同一链接当作无事发生。',
  eligible: 'eligible() 对应桌面 guestEligible（Agent-Net 开启且在线、不是自建中继、有官方服务、不要求加密专用、安全存储可用）；缺省视为不满足，什么都不做。',
  authority: '登记前捕获统一写权并核对，属主答复后写入前再核对；拿不到写权就不发登记，按暂时失败退避。退出加入在拿不到写权或落盘失败时只改内存并记墓碑，重开存储后仍保持退出。',
  superseded: '属主答复回来时，最新一轮已收列表里该分享已不再有效（不在列表、不是 active、成员或宿主设备变了），就丢弃答复，不写入；同一时间只登记一个分享。属主换了由写入时的核对拒绝。',
  relink: '同一种子重新登记由 L3 在宿主连续不可用时调用；按分享限频 5 分钟、同时只发一次，宿主须在线。属主收到登记会替换来宾双钥并让旧授权失效，所以发登记前先捕获并核对统一写权，拿不到就返回 failed、不发；属主答复后先复核同一份写权，失效就不改存储、不唤醒，退出或换路由都用这一份写权落盘。属主答复限流时记下服务器给的重试时间，到点前不再重新登记，并把这个时间交给 live 端口的 holdOff，让该连接按它退避（Codex 评审）。L3 调用时带上它那条连接的链接，存储里同一分享的种子、成员或路由已变就跳过。',
  leave: 'L3 的租约被拒后调 leave 退出加入，并带上那条连接的链接；只有存储里同一分享的种子、成员和路由都相同才退出，换过属主或重新登记过的链接不受旧答复影响。',
} as const;

export type ShareInvoke = (agentDeviceId: string, channel: string, args: unknown[]) => Promise<InvokeResultPayload>;

export interface LinkedJoinedLive {
  install(link: JoinedLink): void;
  stop(shareId: string): void;
  wake?(shareId: string): void;
  deviceRemoved?(shareId: string): boolean;
  holdOff?(shareId: string, link: JoinedLink, retryAt: number): void;
}

export interface ProviderShareLinkedJoinSources {
  eligible(): boolean;
  live?: LinkedJoinedLive;
  seed?(): string;
  random?(): number;
}

export interface LinkedReceivedPoll {
  received: readonly ProviderShareReceived[];
  confirmedShareIds: ReadonlySet<string> | null;
  isAgentNetShare(shareId: string): boolean;
  invoke: ShareInvoke | null;
}

export interface LinkedVaultSession { readonly key: string; vault: LinkedSharesVault }
type Grant = { check(): void };

export interface LinkedJoinContext<S extends LinkedVaultSession> {
  open(): S;
  tryOpen(): S | null;
  current(s: S): boolean;
  guard(s: S): void;
  capture(): Grant | null;
  commit(s: S, vault: LinkedSharesVault, grant: Grant): void;
  apply(s: S, vault: LinkedSharesVault, label: string, grant: Grant | null): boolean;
  forgotten(s: S, link: JoinedLink): void;
  device(): string | null;
  official(): string | null;
  realm(): string;
  now(): number;
  log: { info(message: string): void; warn(message: string): void };
  sources: ProviderShareLinkedJoinSources | undefined;
}

interface JoinState {
  cooldown: Map<string, LinkedJoinCooldown>;
  attemptAt: Map<string, number>;
  hostOnline: Map<string, boolean>;
  noted: Map<string, number>;
  lastRelinkAt: Map<string, number>;
  relinkRetryAt: Map<string, number>;
  relinking: Set<string>;
  poll: LinkedReceivedPoll | null;
  linking: string | null;
}

export type LinkedRelinkOutcome =
  | { outcome: 'skipped' | 'kept' | 'updated' | 'left' | 'failed' }
  | { outcome: 'rate-limited'; retryAt: number };

const short = (id: string) => id.slice(0, 8);
const sameJoined = (a: JoinedLink, b: JoinedLink) => a.seed === b.seed && a.memberId === b.memberId && sameLinkedRoute(a.route, b.route);

export function createLinkedJoiner<S extends LinkedVaultSession>(ctx: LinkedJoinContext<S>) {
  const memory = new WeakMap<S, JoinState>();
  const eligible = () => ctx.sources?.eligible() === true;

  function joinState(s: S): JoinState {
    let js = memory.get(s);
    if (!js) {
      js = { cooldown: new Map(), attemptAt: new Map(), hostOnline: new Map(), noted: new Map(), lastRelinkAt: new Map(),
        relinkRetryAt: new Map(), relinking: new Set(), poll: null, linking: null };
      memory.set(s, js);
    }
    return js;
  }

  function forget(s: S, js: JoinState, shareId: string, cooldown: boolean, grant: Grant | null = ctx.capture()) {
    ctx.sources?.live?.stop(shareId);
    if (cooldown) {
      const at = ctx.now();
      js.attemptAt.set(shareId, at);
      js.cooldown.set(shareId, unsupportedCooldown(at));
    }
    const link = s.vault.joined.find(j => j.shareId === shareId);
    if (!link) return;
    ctx.forgotten(s, link);
    ctx.apply(s, { ...s.vault, joined: s.vault.joined.filter(j => j.shareId !== shareId) }, 'linked share removal', grant);
  }

  function presence(s: S, js: JoinState, shareId: string, online: boolean) {
    const was = js.hostOnline.get(shareId);
    js.hostOnline.set(shareId, online);
    if (was !== false || !online) return;
    ctx.sources?.live?.wake?.(shareId);
    if (presenceClearsCooldown(js.cooldown.get(shareId), js.attemptAt.get(shareId) ?? 0, ctx.now())) js.cooldown.delete(shareId);
  }

  function stillOffered(js: JoinState, share: ProviderShareReceived) {
    const latest = js.poll?.received.find(r => r.shareId === share.shareId);
    return !!latest && latest.status === 'active' && latest.memberId === share.memberId && latest.hostDeviceId === share.hostDeviceId;
  }

  function checked(grant: Grant) {
    try { grant.check(); return true; } catch { return false; }
  }

  async function linkOne(s: S, js: JoinState, share: ProviderShareReceived, invoke: ShareInvoke): Promise<void> {
    const at = ctx.now();
    js.attemptAt.set(share.shareId, at);
    const device = ctx.device();
    const grant = ctx.capture();
    if (!device || !grant || !checked(grant)) {
      js.cooldown.set(share.shareId, transientCooldown(js.cooldown.get(share.shareId), at, ctx.sources?.random));
      return;
    }
    const seed = ctx.sources?.seed?.() ?? randomBytes(32).toString('base64url');
    const identity = linkedTransportIdentity(share.shareId, seed, device);
    let result: InvokeResultPayload;
    try {
      result = await invoke(`share:${share.shareId}`, PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
        [{ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey }]);
    } catch {
      if (ctx.current(s)) js.cooldown.set(share.shareId, transientCooldown(js.cooldown.get(share.shareId), ctx.now(), ctx.sources?.random));
      return;
    }
    const answer = readLinkAnswer(result);
    if (!('route' in answer)) {
      js.cooldown.set(share.shareId, cooldownFor(answer, js.cooldown.get(share.shareId), ctx.now(), ctx.sources?.random));
      ctx.log.info(`share ${short(share.shareId)} stays on Device Link (${answer.reason})`);
      return;
    }
    if (!eligible() || !joinRouteAcceptable(answer.route, { base: ctx.official(), realm: ctx.realm(), hostDeviceId: share.hostDeviceId })) {
      js.cooldown.set(share.shareId, unsupportedCooldown(ctx.now()));
      ctx.log.warn(`share ${short(share.shareId)} offered an Agent-Net route this computer does not accept`);
      return;
    }
    if (!stillOffered(js, share)) {
      ctx.log.info(`linking share ${short(share.shareId)} superseded; dropping the answer`);
      return;
    }
    if (s.vault.joined.length >= LINKED_SHARES_LIMITS.links) {
      js.cooldown.set(share.shareId, unsupportedCooldown(ctx.now()));
      return;
    }
    const link: JoinedLink = { shareId: share.shareId, memberId: share.memberId, seed, route: answer.route };
    try {
      ctx.commit(s, { ...s.vault, joined: [...s.vault.joined.filter(j => j.shareId !== share.shareId), link] }, grant);
    } catch (error) {
      js.cooldown.set(share.shareId, transientCooldown(js.cooldown.get(share.shareId), ctx.now(), ctx.sources?.random));
      throw error;
    }
    js.cooldown.delete(share.shareId);
    ctx.log.info(`share ${short(share.shareId)} moves to Agent-Net`);
    ctx.sources?.live?.install(link);
  }

  async function drive(): Promise<{ nextAt: number | null }> {
    const s = ctx.tryOpen();
    if (!s || !eligible()) return { nextAt: null };
    const js = joinState(s);
    const poll = js.poll;
    if (js.linking || !poll?.invoke || s.vault.joined.length >= LINKED_SHARES_LIMITS.links) return { nextAt: null };
    const at = ctx.now();
    const { candidate, soonestRetryMs } = pickLinkCandidate({ received: poll.received, joined: s.vault.joined, cooldown: js.cooldown,
      isAgentNetShare: poll.isAgentNetShare, realm: ctx.realm(), now: at });
    if (!candidate) return { nextAt: soonestRetryMs === null ? null : at + soonestRetryMs };
    js.linking = candidate.shareId;
    try {
      await linkOne(s, js, candidate, poll.invoke);
    } catch (error) {
      const message = (error as Error | null)?.message ?? '';
      if (message === 'AGENT_NET_OWNER_CHANGED') return { nextAt: null };
      ctx.log.warn(`moving share ${short(candidate.shareId)} to Agent-Net failed: ${String(error)}`);
    } finally {
      if (js.linking === candidate.shareId) js.linking = null;
    }
    return { nextAt: ctx.current(s) && eligible() ? ctx.now() + LINKED_JOIN_LIMITS.linkNextSharePacingMs : null };
  }

  async function linkReceived(poll: LinkedReceivedPoll): Promise<{ nextAt: number | null }> {
    const s = ctx.tryOpen();
    if (!s) return { nextAt: null };
    const js = joinState(s);
    js.poll = poll;
    for (const share of poll.received) presence(s, js, share.shareId, Boolean(share.hostDeviceOnline ?? share.hostOnline));
    for (const shareId of staleJoinedShareIds(s.vault.joined, poll.received, poll.confirmedShareIds)) forget(s, js, shareId, false);
    if (!eligible()) return { nextAt: null };
    const live = ctx.sources?.live;
    for (const link of s.vault.joined) {
      if (live?.deviceRemoved?.(link.shareId)) live.stop(link.shareId);
      live?.install(link);
    }
    return drive();
  }

  async function relink(shareId: string, expected?: JoinedLink): Promise<LinkedRelinkOutcome> {
    const s = ctx.tryOpen();
    if (!s) return { outcome: 'skipped' };
    const js = joinState(s);
    const link = s.vault.joined.find(j => j.shareId === shareId);
    if (expected && (!link || !sameJoined(link, expected))) return { outcome: 'skipped' };
    const invoke = js.poll?.invoke;
    const at = ctx.now();
    if (!link || !invoke || !eligible() || js.hostOnline.get(shareId) !== true || js.relinking.has(shareId)
      || at - (js.lastRelinkAt.get(shareId) ?? -Infinity) < LINKED_JOIN_LIMITS.relinkMinIntervalMs
      || at < (js.relinkRetryAt.get(shareId) ?? 0)) return { outcome: 'skipped' };
    const device = ctx.device();
    if (!device) return { outcome: 'skipped' };
    const grant = ctx.capture();
    if (!grant || !checked(grant)) return { outcome: 'failed' };
    js.relinking.add(shareId);
    js.lastRelinkAt.set(shareId, at);
    try {
      const identity = linkedTransportIdentity(shareId, link.seed, device);
      let result: InvokeResultPayload;
      try {
        result = await invoke(`share:${shareId}`, PROVIDER_SHARE_AGENT_NET_LINK_CHANNEL,
          [{ version: 1, signingKey: identity.signingKey, transportKey: identity.transportKey }]);
      } catch { return { outcome: 'failed' }; }
      if (!ctx.current(s)) return { outcome: 'skipped' };
      if (!checked(grant)) return { outcome: 'failed' };
      const current = s.vault.joined.find(j => j.shareId === shareId);
      if (!current || current.seed !== link.seed || current.memberId !== link.memberId) return { outcome: 'skipped' };
      const answer = readLinkAnswer(result);
      if (!('route' in answer)) {
        if (answer.kind === 'rate-limited') {
          const wait = Math.min(LINKED_JOIN_LIMITS.maxServerRetryAfterMs, answer.retryAfterMs || LINKED_JOIN_LIMITS.defaultRateLimitCooldownMs);
          const retryAt = ctx.now() + wait;
          js.relinkRetryAt.set(shareId, retryAt);
          ctx.sources?.live?.holdOff?.(shareId, current, retryAt);
          return { outcome: 'rate-limited', retryAt };
        }
        if (answer.kind === 'transient') return { outcome: 'failed' };
        ctx.log.info(`share ${short(shareId)} returns to Device Link after relink check (${answer.reason})`);
        forget(s, js, shareId, true, grant);
        return { outcome: 'left' };
      }
      if (!eligible() || !joinRouteAcceptable(answer.route, { base: ctx.official(), realm: ctx.realm(), hostDeviceId: link.route.hostDeviceId })) {
        forget(s, js, shareId, true, grant);
        return { outcome: 'left' };
      }
      if (sameLinkedRoute(answer.route, current.route)) {
        ctx.sources?.live?.wake?.(shareId);
        return { outcome: 'kept' };
      }
      const updated: JoinedLink = { ...current, route: answer.route };
      try {
        ctx.commit(s, { ...s.vault, joined: s.vault.joined.map(j => j.shareId === shareId ? updated : j) }, grant);
      } catch (error) {
        ctx.log.warn(`could not save updated linked share route: ${String(error)}`);
        return { outcome: 'failed' };
      }
      ctx.sources?.live?.stop(shareId);
      ctx.sources?.live?.install(updated);
      return { outcome: 'updated' };
    } finally {
      js.relinking.delete(shareId);
    }
  }

  function noteExecutorOf(shareId: string, executorDeviceId: string, expiresAt: number) {
    const s = ctx.tryOpen();
    const link = s?.vault.joined.find(j => j.shareId === shareId);
    const at = ctx.now();
    if (!s || !link || executorDeviceId === link.route.hostDeviceId || expiresAt <= at) return;
    noteExecutor(joinState(s).noted, shareId, executorDeviceId, expiresAt, at);
    if (eligible()) ctx.sources?.live?.install(link);
  }

  function notedExecutor(shareId: string, executorDeviceId: string): boolean {
    const s = ctx.tryOpen();
    const until = s ? joinState(s).noted.get(JSON.stringify([shareId, executorDeviceId])) : undefined;
    return until !== undefined && until > ctx.now();
  }

  function leave(shareId: string, expected: JoinedLink) {
    const s = ctx.tryOpen();
    const link = s?.vault.joined.find(j => j.shareId === shareId);
    if (s && link && sameJoined(link, expected)) forget(s, joinState(s), shareId, true);
  }

  function isGuest(shareId: string): boolean {
    const s = ctx.tryOpen();
    return !!s && eligible() && s.vault.joined.some(j => j.shareId === shareId);
  }

  function joined(): readonly JoinedLink[] {
    const s = ctx.tryOpen();
    return s ? s.vault.joined.map(link => Object.freeze({ ...link, route: Object.freeze({ ...link.route }) })) : [];
  }

  return { linkReceived, drive, relink, leave, noteExecutor: noteExecutorOf, notedExecutor, isGuest, joined };
}

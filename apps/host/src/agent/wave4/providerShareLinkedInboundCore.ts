import type { SharingExecutorInput } from '@cindy/agent-net';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';

export const PROVIDER_SHARE_LINKED_INBOUND_NOTES = {
  dormant: '关联分享入站（§17 L4）：委托准入组合与执行委托作用域。休眠，不注册通道、不进 IPC 入口表和 main.ts，不起定时器或轮询；第 7 单把 authorize 交给节点的 authorizeDelegation，把 live 交给 6c-3。',
  scope: '作用域按属主作用域键加登录代次与本机设备建立，任一变化即换新作用域对象，旧作用域的读取一律返回空，写入与证明拒绝。',
  admission: '委托准入：L1 关联准入明确拒绝即拒绝。provider-share 请求须先有路由（L1 认定关联，或 L1 未知时 sharingRoute 确认是 Agent-Net 分享路由），再通过属主已有来宾访问；其他种类只在 L1 未知时交给 otherDelegation。端口缺省一律拒绝；每次等待之后复核作用域、策略修订与 L1 裁决，任一变化即拒绝。',
  capture: '捕获绑定成员证书与设备密钥、策略修订、关联来源（grant 含来宾双钥，revoke 只看路由）或执行者属主；grant/revoke 另捕获统一写权，current 与 admit 前都复核。',
  owner: 'proof 的属主设备只取入站调用方登记的 executorOwner，来源必须是 link 层核验过的同账号对端；不读请求负载里的 hostDeviceId；没有登记即拒绝。grant/revoke 只走 L1 executorSource。',
  diagnostics: '诊断只写固定阶段与受控码，不写异常文本；设备与分享编号只留前 8 位。同一诊断 60 秒内只记一次，每 60 秒总计最多 8 条，被压下的条数并入下一条；去重键最多保留 64 个。',
  reserve: 'reserve 原样转交 6c-4 的清理凭据端口，作用域已变时拒绝预留；L4 自身不落盘、不碰写权交接。',
} as const;

type Input = Readonly<SharingExecutorInput>;
type Action = 'grant' | 'revoke' | 'proof';
type GuestKeys = { signingKey: string; transportKey: string };
type Origin = { server: string; networkId: string; rootPublicKey: string; hostDeviceId: string };
type Settlement = 'cleanup' | 'delivered' | 'superseded';
type Lease = { generation: string; expiresAt: number };

export interface LinkedProofPort<P, W extends { active: boolean }> {
  proof(input: Input, generation?: string): P | null;
  wait(input: Input, generation?: string, signal?: AbortSignal): Promise<W>;
}

export interface LinkedInboundScope {
  readonly device: string;
  official(): string | null;
  client(): AgentNetClient | null;
  capture(input: Input, action: Action): { current(): boolean; admit(): void } | null;
  route(input: Input, action: Action): Origin | null;
  guest(input: Input): GuestKeys | null;
  certificate(device: string): unknown;
  reserve(task: Lease & { input: Input; route: Readonly<Origin> }): { settle(result: Settlement): void };
  connected(): boolean;
  target(peer: string): unknown;
  subscribe(changed: () => void): () => void;
  refresh(): void;
}

export interface LinkedInboundNode {
  currentMember(): AgentNetClient | null;
  scopedPeerTarget(peer: string): { delegation: unknown } | null;
  certificateFor(deviceId: string): unknown;
  relayConnected(): boolean;
  onDelegationsChange(listener: (socket: unknown) => void): () => void;
  refreshDirectory(): void;
}

export interface LinkedInboundSources {
  scope(): string | null;
  device(): string | null;
  official(): string | null;
  policyRevision(): string | number;
  node(): LinkedInboundNode | null;
  linked(): {
    admission(request: DelegationRequest): boolean | null;
    executorSource(input: { shareId: string; memberId: string; guestDeviceId: string }): { route: Origin; guest: GuestKeys | null } | null;
  } | null;
  authority: { capture(): { check(): void } };
  reserve(task: Lease & { input: Input; route: Readonly<Origin> }): { settle(result: Settlement): void };
  ownedGuest(request: DelegationRequest): Promise<boolean>;
  sharingRoute?(request: DelegationRequest): boolean | Promise<boolean>;
  otherDelegation?(request: DelegationRequest): Promise<boolean>;
  log: { warn(message: string): void };
  now?(): number;
}

function denied(): never {
  throw new Error('AGENT_NET_LINKED_EXECUTOR_UNAVAILABLE');
}

const short = (id: string) => id.slice(0, 8);
const NOTE_WINDOW_MS = 60_000, NOTE_LIMIT = 8, NOTE_KEYS = 64;
const executorKey = (input: Input) => JSON.stringify([input.shareId, input.memberId, input.guestDeviceId, input.executorDeviceId]);
const peerOf = (input: Input) => providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);

export function createProviderShareLinkedInbound(sources: LinkedInboundSources) {
  const owners = new Map<string, { owner: string; holders: number }>();
  let cached: { key: string; device: string; scope: LinkedInboundScope } | null = null;

  async function authorize(request: DelegationRequest): Promise<boolean> {
    const key = sources.scope();
    if (!key) return false;
    try {
      const verdict = () => sources.linked()?.admission(request) ?? null;
      const linked = verdict(), revision = sources.policyRevision();
      const steady = () => sources.scope() === key && sources.policyRevision() === revision && verdict() === linked;
      let allowed: boolean;
      if (request.kind !== 'provider-share') {
        allowed = linked === null && sources.otherDelegation ? await sources.otherDelegation(request) : false;
      } else {
        const routed = linked === true || (linked === null && sources.sharingRoute ? await sources.sharingRoute(request) === true : false);
        allowed = routed && steady() && await sources.ownedGuest(request);
      }
      return allowed === true && steady();
    } catch {
      return false;
    }
  }

  function executorOwner(input: Input): string | null {
    return owners.get(executorKey(input))?.owner ?? null;
  }

  function bindExecutorOwner(input: Input, owner: string): () => void {
    if (typeof owner !== 'string' || !owner) denied();
    const key = executorKey(input), held = owners.get(key);
    if (held && held.owner !== owner) denied();
    if (held) held.holders++;
    else owners.set(key, { owner, holders: 1 });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = owners.get(key);
      if (!entry || entry.owner !== owner) return;
      if (--entry.holders <= 0) owners.delete(key);
    };
  }

  function build(device: string): LinkedInboundScope {
    const current = () => live() === scope;
    const node = () => current() ? sources.node() : null;
    const client = () => {
      const api = node()?.currentMember() ?? null;
      return api && !api.delegation ? api : null;
    };
    const source = (input: Input) => current()
      ? sources.linked()?.executorSource({ shareId: input.shareId, memberId: input.memberId, guestDeviceId: input.guestDeviceId }) ?? null
      : null;
    const linkedMark = (input: Input, action: Action) => {
      const found = source(input);
      if (!found) return null;
      const { server, networkId, rootPublicKey, hostDeviceId } = found.route;
      return JSON.stringify([server, networkId, rootPublicKey, hostDeviceId,
        ...(action === 'grant' ? [found.guest?.signingKey ?? null, found.guest?.transportKey ?? null] : [])]);
    };
    const scope: LinkedInboundScope = {
      device,
      official: () => current() ? sources.official() : null,
      client,
      capture(input, action) {
        const api = client();
        if (!api) return null;
        const stamp = api.certificate.signature, signing = api.identity.signingKey, transport = api.identity.transportKey;
        const revision = sources.policyRevision();
        const mark = action === 'proof' ? executorOwner(input) : linkedMark(input, action);
        if (!mark) return null;
        let grant: { check(): void } | null = null;
        if (action !== 'proof') {
          try { grant = sources.authority.capture(); } catch { return null; }
        }
        const same = () => {
          const now = client();
          return !!now && now.certificate.signature === stamp && now.identity.signingKey === signing
            && now.identity.transportKey === transport && sources.policyRevision() === revision
            && (action === 'proof' ? executorOwner(input) : linkedMark(input, action)) === mark;
        };
        return {
          current() {
            if (!same()) return false;
            try { grant?.check(); return true; } catch { return false; }
          },
          admit() {
            if (!same()) denied();
            grant?.check();
          },
        };
      },
      route(input, action) {
        if (action !== 'proof') return source(input)?.route ?? null;
        const owner = executorOwner(input), api = client(), official = scope.official();
        if (!owner || !api || !official || api.base !== official) return null;
        return { server: api.base, networkId: api.certificate.networkId, rootPublicKey: api.rootPublicKey, hostDeviceId: owner };
      },
      guest: input => source(input)?.guest ?? null,
      certificate: id => node()?.certificateFor(id) ?? null,
      reserve(task) {
        if (!current()) denied();
        return sources.reserve(task);
      },
      connected: () => node()?.relayConnected() ?? false,
      target: peer => node()?.scopedPeerTarget(peer)?.delegation ?? null,
      subscribe(changed) {
        const found = node();
        return found ? found.onDelegationsChange(() => changed()) : () => undefined;
      },
      refresh() { node()?.refreshDirectory(); },
    };
    return scope;
  }

  function live(): LinkedInboundScope | null {
    const key = sources.scope(), device = sources.device();
    if (!key || !device) { cached = null; return null; }
    if (cached?.key !== key || cached.device !== device) cached = { key, device, scope: build(device) };
    return cached.scope;
  }

  const recent = new Map<string, number>();
  let windowAt = Number.NEGATIVE_INFINITY, emitted = 0, dropped = 0;

  function note(key: string, line: string) {
    const now = sources.now ? sources.now() : Date.now();
    if (now - windowAt >= NOTE_WINDOW_MS) { windowAt = now; emitted = 0; }
    const last = recent.get(key);
    if ((last !== undefined && now - last < NOTE_WINDOW_MS) || emitted >= NOTE_LIMIT) { dropped++; return; }
    recent.delete(key);
    recent.set(key, now);
    if (recent.size > NOTE_KEYS) recent.delete(recent.keys().next().value as string);
    emitted++;
    const suffix = dropped ? ` (suppressed ${dropped})` : '';
    dropped = 0;
    sources.log.warn(line + suffix);
  }

  function noteMismatch(input: Input, owner: string) {
    try {
      const delegation = live() ? sources.node()?.scopedPeerTarget(peerOf(input))?.delegation : null;
      const host = (delegation as { hostDeviceId?: unknown } | null | undefined)?.hostDeviceId;
      if (typeof host === 'string' && host !== owner) {
        note(`mismatch:${executorKey(input)}:${host}:${owner}`,
          `linked executor proof refused: share ${short(input.shareId)} grant names host ${short(host)}, caller is ${short(owner)}`);
      }
    } catch {
      note('lookup', 'linked executor mismatch check skipped: stage=grant-lookup code=LOOKUP_FAILED');
    }
  }

  function proof<P, W extends { active: boolean }>(executor: LinkedProofPort<P, W>, input: Input, owner: string, generation?: string): P | null {
    const release = bindExecutorOwner(input, owner);
    try {
      const found = executor.proof(input, generation);
      if (!found) noteMismatch(input, owner);
      return found;
    } finally {
      release();
    }
  }

  async function wait<P, W extends { active: boolean }>(executor: LinkedProofPort<P, W>, input: Input, owner: string,
    generation?: string, signal?: AbortSignal): Promise<W> {
    const release = bindExecutorOwner(input, owner);
    try {
      const result = await executor.wait(input, generation, signal);
      if (!result.active) noteMismatch(input, owner);
      return result;
    } catch (error) {
      noteMismatch(input, owner);
      throw error;
    } finally {
      release();
    }
  }

  return { authorize, live, executorOwner, bindExecutorOwner, proof, wait };
}

export type ProviderShareLinkedInbound = ReturnType<typeof createProviderShareLinkedInbound>;

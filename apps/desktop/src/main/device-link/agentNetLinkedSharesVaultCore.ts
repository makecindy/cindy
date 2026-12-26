import type { ProviderShareAgentNetLinkRoute } from '../../shared/providerShareAgentNetLink.js';

export const LINKED_SHARES_LIMITS = {
  guestsPerShare: 512,
  links: 1024,
  vaultBytes: 2 * 1024 * 1024,
  guestActivityPersistMs: 60 * 60_000,
  guestTouchSaveCooldownMs: 5 * 60_000,
  unlinkRetryMs: 10 * 60_000,
} as const;

export const LINKED_SHARES_VAULT_NOTES = {
  shared: '桌面 agentNetLinkedShares 与 Host 关联分享 Core 共用这份纯逻辑：存储结构校验、属主登记来宾、预算裁剪、撤回和待解绑标记。加密与落盘由各自注入，桌面仍用 safeStorage，Host 用注入的编解码器。',
  budget: '超过存储上限时先按每次估算的字节数批量淘汰最久未活跃的来宾，跳过待解绑的分享和本次登记的来宾；仍放不下就拒绝写入，保证存储仍可读。',
} as const;

export type LinkRoute = ProviderShareAgentNetLinkRoute;
export interface HostedGuest { memberId: string; deviceId: string; signingKey: string; transportKey: string; at: number }
export interface HostedLink { shareId: string; route: LinkRoute; guests: HostedGuest[]; pendingUnlink?: true }
export interface JoinedLink { shareId: string; memberId: string; seed: string; route: LinkRoute }
export interface LinkedSharesVault { version: 1; seed: string; hosted: HostedLink[]; joined: JoinedLink[] }
export interface LinkedGuestRef { shareId: string; memberId: string; deviceId: string }

const ID = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,127}$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;
export const linkedSeedValid = (seed: unknown): seed is string => typeof seed === 'string' && KEY.test(seed)
  && Buffer.from(seed, 'base64url').toString('base64url') === seed;
export const linkedKeyValid = (key: unknown): key is string => typeof key === 'string' && KEY.test(key);
export const linkedIdValid = (id: unknown): id is string => typeof id === 'string' && ID.test(id);
export const stripLinkedServerSlash = (value: string) => value.replace(/\/+$/, '');

export function linkedRouteValid(route: unknown): route is LinkRoute {
  const r = route as LinkRoute | null;
  try {
    const url = new URL(r!.server);
    const secure = url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !!r && secure && !url.username && !url.password && !url.search && !url.hash && stripLinkedServerSlash(r.server) === r.server
      && typeof r.networkId === 'string' && ID.test(r.networkId) && typeof r.rootPublicKey === 'string' && KEY.test(r.rootPublicKey)
      && typeof r.hostDeviceId === 'string' && ID.test(r.hostDeviceId) && (r.region === 'cn' || r.region === 'global');
  } catch { return false; }
}

export function linkedVaultValid(value: unknown): value is LinkedSharesVault {
  const v = value as LinkedSharesVault | null;
  return !!v && v.version === 1 && linkedSeedValid(v.seed) && Array.isArray(v.hosted) && Array.isArray(v.joined)
    && v.hosted.length <= LINKED_SHARES_LIMITS.links && v.joined.length <= LINKED_SHARES_LIMITS.links
    && v.hosted.every(h => !!h && ID.test(h.shareId) && linkedRouteValid(h.route) && Array.isArray(h.guests)
      && h.guests.length <= LINKED_SHARES_LIMITS.guestsPerShare
      && (h.pendingUnlink === undefined || h.pendingUnlink === true)
      && h.guests.every(g => !!g && ID.test(g.memberId) && ID.test(g.deviceId) && KEY.test(g.signingKey) && KEY.test(g.transportKey)
        && Number.isSafeInteger(g.at)))
    && v.joined.every(j => !!j && ID.test(j.shareId) && ID.test(j.memberId) && linkedSeedValid(j.seed) && linkedRouteValid(j.route))
    && new Set(v.hosted.map(h => h.shareId)).size === v.hosted.length && new Set(v.joined.map(j => j.shareId)).size === v.joined.length;
}

export const sameLinkedRoute = (a: LinkRoute | undefined, b: LinkRoute) => !!a && a.server === b.server && a.networkId === b.networkId
  && a.rootPublicKey === b.rootPublicKey && a.hostDeviceId === b.hostDeviceId && a.region === b.region;

export const hostedGuestKey = (shareId: string, guest: Pick<HostedGuest, 'memberId' | 'deviceId'>) =>
  `${shareId}\0${guest.memberId}\0${guest.deviceId}`;

export function maxHostedGuestAt(vault: LinkedSharesVault, exclude?: HostedGuest): number {
  let maxAt = 0;
  for (const h of vault.hosted) {
    for (const g of h.guests) {
      if (g !== exclude && g.at > maxAt) maxAt = g.at;
    }
  }
  return maxAt;
}

export function nextHostedGuestAt(vault: LinkedSharesVault, now: number, exclude?: HostedGuest): number {
  const maxAt = maxHostedGuestAt(vault, exclude);
  return now > maxAt ? now : Math.min(Number.MAX_SAFE_INTEGER, maxAt + 1);
}

export function withHostedGuest(
  vault: LinkedSharesVault,
  guest: LinkedGuestRef & { signingKey: string; transportKey: string },
  route: LinkRoute,
  now: number,
): { hosted: HostedLink[]; evicted: HostedGuest[] } | null {
  const previous = vault.hosted.find(h => h.shareId === guest.shareId);
  const existing = (sameLinkedRoute(previous?.route, route) ? previous!.guests : [])
    .filter(g => !(g.memberId === guest.memberId && g.deviceId === guest.deviceId));
  const added: HostedGuest = {
    memberId: guest.memberId, deviceId: guest.deviceId, signingKey: guest.signingKey, transportKey: guest.transportKey,
    at: nextHostedGuestAt(vault, now),
  };
  let evicted: HostedGuest[] = [];
  let retained: HostedGuest[];
  if (existing.length >= LINKED_SHARES_LIMITS.guestsPerShare) {
    const ordered = [...existing].sort((a, b) => a.at - b.at);
    const dropCount = ordered.length - (LINKED_SHARES_LIMITS.guestsPerShare - 1);
    evicted = ordered.slice(0, dropCount);
    retained = [...ordered.slice(dropCount), added];
  } else {
    retained = [...existing, added];
  }
  const hosted = [...vault.hosted.filter(h => h.shareId !== guest.shareId), { shareId: guest.shareId, route, guests: retained }];
  return hosted.length > LINKED_SHARES_LIMITS.links ? null : { hosted, evicted };
}

export function fitHostedVaultBudget(
  vault: LinkedSharesVault,
  encrypt: (vault: LinkedSharesVault) => string,
  protectedShareId: string,
  protectedGuest: Pick<HostedGuest, 'memberId' | 'deviceId'>,
): { vault: LinkedSharesVault; encrypted: string; evicted: Array<{ shareId: string; guest: HostedGuest }> } | null {
  let encrypted = encrypt(vault);
  let bytes = Buffer.byteLength(encrypted, 'utf8');
  if (bytes <= LINKED_SHARES_LIMITS.vaultBytes) return { vault, encrypted, evicted: [] };

  const hosted = vault.hosted.map(h => ({ ...h, guests: [...h.guests] }));
  const candidates: Array<{ shareIndex: number; shareId: string; guest: HostedGuest }> = [];
  for (let i = 0; i < hosted.length; i++) {
    const h = hosted[i];
    if (h.pendingUnlink) continue;
    for (const g of h.guests) {
      if (h.shareId === protectedShareId && g.memberId === protectedGuest.memberId && g.deviceId === protectedGuest.deviceId) continue;
      candidates.push({ shareIndex: i, shareId: h.shareId, guest: g });
    }
  }
  candidates.sort((a, b) => a.guest.at - b.guest.at);

  const evicted: Array<{ shareId: string; guest: HostedGuest }> = [];
  let cursor = 0;
  while (bytes > LINKED_SHARES_LIMITS.vaultBytes && cursor < candidates.length) {
    const batch = Math.max(1, Math.min(candidates.length - cursor, Math.ceil((bytes - LINKED_SHARES_LIMITS.vaultBytes) / 240)));
    const droppedByShare = new Map<number, Set<HostedGuest>>();
    for (let j = 0; j < batch; j++) {
      const item = candidates[cursor++];
      evicted.push({ shareId: item.shareId, guest: item.guest });
      let set = droppedByShare.get(item.shareIndex);
      if (!set) { set = new Set(); droppedByShare.set(item.shareIndex, set); }
      set.add(item.guest);
    }
    for (const [shareIndex, drop] of droppedByShare) {
      hosted[shareIndex].guests = hosted[shareIndex].guests.filter(g => !drop.has(g));
    }
    encrypted = encrypt({ ...vault, hosted });
    bytes = Buffer.byteLength(encrypted, 'utf8');
  }
  if (bytes > LINKED_SHARES_LIMITS.vaultBytes) return null;
  return { vault: { ...vault, hosted }, encrypted, evicted };
}

export function withoutHostedGuests(
  vault: LinkedSharesVault,
  match: (ref: LinkedGuestRef) => boolean,
): { hosted: HostedLink[]; removed: LinkedGuestRef[] } {
  const removed: LinkedGuestRef[] = [];
  const hosted = vault.hosted.map(h => ({ ...h, guests: h.guests.filter(g => {
    const ref = { shareId: h.shareId, memberId: g.memberId, deviceId: g.deviceId };
    const hit = match(ref);
    if (hit) removed.push(ref);
    return !hit;
  }) }));
  return { hosted, removed };
}

export function withPendingUnlink(vault: LinkedSharesVault, owned: ReadonlyMap<string, unknown>): {
  hosted: HostedLink[];
  marked: string[];
} | null {
  if (!vault.hosted.some(h => !owned.has(h.shareId) && !h.pendingUnlink)) return null;
  const marked: string[] = [];
  const hosted = vault.hosted.map(h => {
    if (owned.has(h.shareId) || h.pendingUnlink) return h;
    marked.push(h.shareId);
    return { ...h, guests: [], pendingUnlink: true as const };
  });
  return { hosted, marked };
}

export function findHostedGuest(hosted: HostedLink, request: {
  memberId: string; guestDeviceId: string; guestSigningKey: string; guestTransportKey: string;
}): HostedGuest | undefined {
  return hosted.guests.find(g => g.memberId === request.memberId && g.deviceId === request.guestDeviceId
    && g.signingKey === request.guestSigningKey && g.transportKey === request.guestTransportKey);
}

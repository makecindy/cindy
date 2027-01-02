import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { PROVIDER_SHARE_LINK_TTL_MS, parseProviderShareInvitationIntent, parseProviderShareLink } from '@cindy/device-link';
import { PROVIDER_SHARE_IPC } from '../../shared/providerShare.js';

export const PROVIDER_SHARE_WINDOW_PUSH_NOTES = {
  wiring: '客户端模式下 Host 分享事件进窗口的接收壳，不注册通道；bootstrap 的 onPluginPush 经窗口分派的 route 交到这里，开关关闭时不认领。',
  owner: '每条推送先核 plugin_push 的属主戳与当前属主（边界期为 null 一律丢），逐窗发送前再核一次；换号即清去重状态。',
  envelope: 'Host 推送外包 { v, epoch, seq, event, notice? }，同 epoch 内 seq 只进不退，旧 epoch 一旦被新 epoch 取代就丢；窗口只收 event 本体，与独立桌面 emit 的载荷一致。',
  roles: '主窗类（preload.ts）收全部分享事件；侧栏只收 RECEIVED_CHANGED 和 NOTES_CHANGED（sidebarWindowPreload 只订这两个）；OPEN_JOIN、OPEN_MANAGE 只由本机深链或通知点击产生，只发给聚焦后的主窗，Host 推送不得携带。',
  notes: 'NOTES_CHANGED 仍走 Host 已按戳发布的原路径，这里只多核一次 plugin_push 戳后交给 m7ProviderShareWindow，不再自己广播。',
  clipboard: 'create-link 的结果只在原属主仍在、动作确为 create-link、整段文本就是一条分享加入链接且尚未到期时登记为可复制文本；服务端到期时间按服务端时钟给，本机时钟可能慢，所以不拒绝偏晚的到期时间，而是把登记时长截到本机一天加一分钟。',
} as const;

export type ProviderShareWindowRole = 'app' | 'sidebar';

export interface ProviderShareWindowTarget {
  webContents: { send(channel: string, ...args: unknown[]): void };
}

export type ProviderShareNotice =
  | { kind: 'request'; name: string; provider: string; providerId: string }
  | { kind: 'watched-request'; name: string; provider: string }
  | { kind: 'reshare'; owner: string; name: string; provider: string; providerId: string }
  | { kind: 'approved' | 'rejected'; name: string; provider: string }
  | { kind: 'invitation'; name: string; provider: string }
  | { kind: 'invitation-multiple'; name: string; provider: string; count: number };

export interface ProviderShareHostPush {
  v: 1;
  epoch: string;
  seq: number;
  event: unknown;
  notice?: ProviderShareNotice;
}

export const PROVIDER_SHARE_HOST_PUSH_CHANNELS: ReadonlySet<string> = new Set([
  PROVIDER_SHARE_IPC.OWNED_CHANGED,
  PROVIDER_SHARE_IPC.RECEIVED_CHANGED,
  PROVIDER_SHARE_IPC.REQUESTED,
  PROVIDER_SHARE_IPC.SETTLED,
  PROVIDER_SHARE_IPC.RESHARE_REQUESTED,
]);

const SIDEBAR_CHANNELS: ReadonlySet<string> = new Set([PROVIDER_SHARE_IPC.RECEIVED_CHANGED]);
const APP_ROLES: ReadonlySet<ProviderShareWindowRole> = new Set(['app']);
const ALL_ROLES: ReadonlySet<ProviderShareWindowRole> = new Set(['app', 'sidebar']);
const SETTLED_STATUSES = new Set(['pending', 'approved', 'rejected', 'withdrawn', 'expired']);
const MAX_RECEIVED = 4096;
const MAX_RETIRED_EPOCHS = 16;
const LINK_EXPIRY_SKEW_MS = 60_000;

export interface ProviderShareWindowPushPorts<W extends ProviderShareWindowTarget> {
  windows(): readonly W[];
  role(window: W): ProviderShareWindowRole | null;
  currentOwner(): HostIpcOwnerStamp | null;
  focusMain(): W | null;
  openProviders?(): void;
  notify(title: string, body: string, onClick: () => void): void;
  translate(key: string, params: Readonly<Record<string, string>>): string;
  notesChanged(owner: unknown): boolean;
  rememberIssued(text: string, expiresAt: string): void;
  now(): number;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown, max = 512): value is string {
  return typeof value === 'string' && value.length <= max;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

function validEvent(channel: string, event: unknown): boolean {
  switch (channel) {
    case PROVIDER_SHARE_IPC.OWNED_CHANGED:
    case PROVIDER_SHARE_IPC.RESHARE_REQUESTED:
      return event === null;
    case PROVIDER_SHARE_IPC.RECEIVED_CHANGED:
      return Array.isArray(event) && event.length <= MAX_RECEIVED && event.every(item => id(record(item)?.shareId));
    case PROVIDER_SHARE_IPC.REQUESTED: {
      const value = record(event), request = record(value?.request), share = record(value?.share);
      return !!value && !!request && !!share && id(request.requestId) && text(request.displayName) && id(share.shareId) &&
        id(share.providerId) && text(share.providerLabel) && (value.quiet === undefined || value.quiet === true) &&
        (value.hostDeviceId === undefined || id(value.hostDeviceId)) && !(value.quiet && value.hostDeviceId !== undefined);
    }
    case PROVIDER_SHARE_IPC.SETTLED: {
      const value = record(event), state = record(value?.state);
      return !!value && !!state && id(state.requestId) && SETTLED_STATUSES.has(state.status as string) &&
        (value.preview === null || !!record(value.preview));
    }
    default:
      return false;
  }
}

function validNotice(channel: string, raw: unknown, event: unknown): raw is ProviderShareNotice {
  const notice = record(raw);
  if (!notice || !text(notice.name) || !text(notice.provider)) return false;
  const requested = channel === PROVIDER_SHARE_IPC.REQUESTED ? record(event) : null;
  switch (notice.kind) {
    case 'request': return !!requested && !requested.quiet && requested.hostDeviceId === undefined && id(notice.providerId);
    case 'watched-request': return !!requested && requested.hostDeviceId !== undefined;
    case 'reshare': return channel === PROVIDER_SHARE_IPC.RESHARE_REQUESTED && id(notice.providerId) && text(notice.owner);
    case 'approved':
    case 'rejected': return channel === PROVIDER_SHARE_IPC.SETTLED;
    case 'invitation': return channel === PROVIDER_SHARE_IPC.RECEIVED_CHANGED;
    case 'invitation-multiple':
      return channel === PROVIDER_SHARE_IPC.RECEIVED_CHANGED
        && typeof notice.count === 'number'
        && Number.isSafeInteger(notice.count)
        && notice.count >= 2
        && notice.count <= 10_000;
    default: return false;
  }
}

export function parseProviderShareHostPush(channel: string, raw: unknown): ProviderShareHostPush | null {
  const push = record(raw);
  if (!push || push.v !== 1 || !id(push.epoch) || typeof push.seq !== 'number' || !Number.isSafeInteger(push.seq) || push.seq < 1) return null;
  if (!validEvent(channel, push.event)) return null;
  if (push.notice !== undefined && !validNotice(channel, push.notice, push.event)) return null;
  return push as unknown as ProviderShareHostPush;
}

function ownerKey(owner: HostIpcOwnerStamp): string {
  return JSON.stringify([owner.dataOwnerId, owner.ownerGeneration]);
}

export function createProviderShareWindowPush<W extends ProviderShareWindowTarget>(ports: ProviderShareWindowPushPorts<W>) {
  let seen: { owner: string; epoch: string | null; seq: number; retired: string[] } | null = null;

  const liveOwner = (stamp: unknown): HostIpcOwnerStamp | null => {
    const owner = ports.currentOwner();
    return owner?.dataOwnerId && matchesHostIpcOwnerStamp(stamp, owner) ? owner : null;
  };

  function fresh(owner: HostIpcOwnerStamp, push: ProviderShareHostPush): boolean {
    const key = ownerKey(owner);
    if (seen?.owner !== key) seen = { owner: key, epoch: null, seq: 0, retired: [] };
    if (seen.retired.includes(push.epoch)) return false;
    if (seen.epoch === push.epoch) {
      if (push.seq <= seen.seq) return false;
    } else {
      if (seen.epoch !== null) seen.retired = [...seen.retired, seen.epoch].slice(-MAX_RETIRED_EPOCHS);
      seen.epoch = push.epoch;
    }
    seen.seq = push.seq;
    return true;
  }

  function deliver(channel: string, event: unknown, stamp: HostIpcOwnerStamp, roles: ReadonlySet<ProviderShareWindowRole>): number {
    let delivered = 0;
    for (const window of ports.windows()) {
      const role = ports.role(window);
      if (!role || !roles.has(role)) continue;
      if (!liveOwner(stamp)) break;
      try {
        window.webContents.send(channel, event, stamp);
        delivered += 1;
      } catch { continue; }
    }
    return delivered;
  }

  function toMain(channel: string, event: unknown): boolean {
    const owner = ports.currentOwner();
    if (!owner?.dataOwnerId) return false;
    const main = ports.focusMain();
    if (!main || ports.role(main) !== 'app' || !liveOwner(owner)) return false;
    try {
      main.webContents.send(channel, event, owner);
      return true;
    } catch {
      return false;
    }
  }

  function openManage(providerId: unknown): boolean {
    return id(providerId) && toMain(PROVIDER_SHARE_IPC.OPEN_MANAGE, { providerId });
  }

  function announce(notice: ProviderShareNotice, owner: HostIpcOwnerStamp): void {
    const key = (name: string) => `providerShare.notification.${name}`;
    const [title, titleParams, body, bodyParams]: [string, Record<string, string>, string, Record<string, string>] =
      notice.kind === 'request' || notice.kind === 'watched-request'
        ? [key('requestTitle'), {}, key('requestBody'), { name: notice.name, provider: notice.provider }]
        : notice.kind === 'reshare'
          ? [key('reshareTitle'), {}, key('reshareBody'), { owner: notice.owner, name: notice.name, provider: notice.provider }]
          : notice.kind === 'invitation'
            ? [key('invitationTitle'), { name: notice.name, provider: notice.provider }, key('invitationBody'), {}]
            : notice.kind === 'invitation-multiple'
              ? [key('invitationMultipleTitle'), { count: String(notice.count) }, key('invitationBody'), {}]
              : [key(`${notice.kind}Title`), {}, key(`${notice.kind}Body`), { name: notice.name, provider: notice.provider }];
    const target = notice.kind === 'request' || notice.kind === 'reshare' ? notice.providerId : null;
    const opensProviders = notice.kind === 'invitation' || notice.kind === 'invitation-multiple';
    ports.notify(ports.translate(title, titleParams), ports.translate(body, bodyParams), () => {
      if (!liveOwner(owner)) return;
      if (opensProviders) {
        ports.openProviders?.();
        return;
      }
      if (target !== null) openManage(target);
    });
  }

  return {
    receive(channel: string, payload: unknown, ownerStamp: unknown): boolean {
      if (channel === PROVIDER_SHARE_IPC.NOTES_CHANGED) {
        const owner = liveOwner(ownerStamp);
        if (owner && matchesHostIpcOwnerStamp(payload, owner)) ports.notesChanged(payload);
        return true;
      }
      if (!PROVIDER_SHARE_HOST_PUSH_CHANNELS.has(channel)) return false;
      const owner = liveOwner(ownerStamp);
      const push = owner ? parseProviderShareHostPush(channel, payload) : null;
      if (!owner || !push || !fresh(owner, push)) return true;
      const stamp = { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration };
      deliver(channel, push.event, stamp, SIDEBAR_CHANNELS.has(channel) ? ALL_ROLES : APP_ROLES);
      if (push.notice && liveOwner(stamp)) announce(push.notice, stamp);
      return true;
    },
    openJoin(link: unknown): boolean {
      if (typeof link !== 'string' || link.length > 8192) return false;
      if (!parseProviderShareInvitationIntent(link) && !parseProviderShareLink(link)) return false;
      return toMain(PROVIDER_SHARE_IPC.OPEN_JOIN, { link });
    },
    openManage,
    issuedLink(command: unknown, result: unknown, owner: unknown): boolean {
      const created = record(result);
      if (record(command)?.action !== 'create-link' || !created || !liveOwner(owner)) return false;
      const { link, expiresAt } = created;
      if (typeof link !== 'string' || link.length > 4096 || !/^https?:\/\/\S+$/.test(link) || !parseProviderShareLink(link)) return false;
      const expires = typeof expiresAt === 'string' ? Date.parse(expiresAt) : Number.NaN;
      const now = ports.now();
      if (!Number.isFinite(expires) || expires <= now) return false;
      ports.rememberIssued(link, new Date(Math.min(expires, now + PROVIDER_SHARE_LINK_TTL_MS + LINK_EXPIRY_SKEW_MS)).toISOString());
      return true;
    },
  };
}

export type ProviderShareWindowPush = ReturnType<typeof createProviderShareWindowPush>;

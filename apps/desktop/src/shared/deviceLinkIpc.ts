/**
 * device-link(跨设备远程控制)的 IPC channel 常量。
 * main / preload / renderer 共用,禁止 hardcode 字符串。
 */

export type CachedAutomaticProjectIcon =
  import('@cindy/maker-shared/project-alias-sync').AutomaticProjectIcon & { cacheExpiresAt?: number };

/** renderer → main invoke */
export const DEVICE_LINK_INVOKE = {
  /** 本机状态:{ remoteControlEnabled, linkStatus } */
  GET_STATE: 'device-link:get-state',
  /** 切换「允许同账号设备控制本机」开关 */
  SET_ENABLED: 'device-link:set-enabled',
  /** 切换「允许远程终端」开关(本机显式 opt-in，默认关闭；关闭时立即断开所有远程终端会话) */
  SET_REMOTE_TERMINAL_ENABLED: 'device-link:set-remote-terminal-enabled',
  /** 切换「保持电脑唤醒」开关(本机 powerSaveBlocker,防休眠、允许锁屏) */
  SET_KEEP_AWAKE: 'device-link:set-keep-awake',
  /** 控制端本地偏好:切换是否主动控制某个目标设备 */
  SET_DEVICE_CONTROL_ENABLED: 'device-link:set-device-control-enabled',
  CLOUD_COMPUTER_ENTRY: 'device-link:cloud-computer-entry',
  CLOUD_COMPUTER_LIST: 'device-link:cloud-computer-list',
  CLOUD_COMPUTER_POWER: 'device-link:cloud-computer-power',
  CLOUD_COMPUTER_RECONNECT: 'device-link:cloud-computer-reconnect',
  /** 同账号设备列表(REST 经 main 转发,带 online/busy/开关三态) */
  LIST_DEVICES: 'device-link:list-devices',
  /** 远程连接拓扑:本机连接路径与 RTT 快照(纯本机读,不进隧道) */
  GET_PEER_LINKS: 'device-link:get-peer-links',
  /** 远程连接拓扑:设置本机到指定设备的 Agent-Net 线路偏好(auto / direct / relay,纯本机持久化并通知对端) */
  SET_PEER_PATH_PREFERENCE: 'device-link:set-peer-path-preference',
  /** 重命名设备 */
  RENAME_DEVICE: 'device-link:rename-device',
  /** 删除离线设备档案 */
  DELETE_DEVICE: 'device-link:delete-device',
  /**
   * 本机被移除后「重新加入」(官方网络,只作用于本机)。不进 device-link 隧道 allowlist:
   * 被移除的设备连不上别人,别的设备也不该替它决定。
   */
  REJOIN: 'device-link:rejoin',
  /**
   * 设备身份冲突时，用户确认给这台电脑换一个新身份并重启 Cindy。
   * 只在已确认冲突时接受；返回前已写入新身份，随后应用重启。不进 device-link 隧道 allowlist。
   */
  REPLACE_DEVICE_IDENTITY: 'device-link:replace-device-identity',
  // —— 控制端:远程会话视图用 ——
  /** 与目标设备建立控制链路(进入远程设备视图时) */
  OPEN_LINK: 'device-link:open-link',
  /** 解除控制链路(离开远程设备视图时) */
  CLOSE_LINK: 'device-link:close-link',
  /** 对目标设备远程调用一个 allowlist 内的 maker/local-db channel */
  INVOKE: 'device-link:invoke',
  /** 控制端:订阅被控端某 topic 的变更推送(push 驱动侧边栏 / 会话视图);
   *  注意与隧道 channel `device-link:subscribe` 区分:这是 renderer→main 本地 IPC,
   *  main 再封成隧道 invoke 帧发给被控端 */
  SUBSCRIBE: 'device-link:topic-subscribe',
  /** 控制端:取消订阅某 topic */
  UNSUBSCRIBE: 'device-link:topic-unsubscribe',
  /** 被控端:一键断开当前所有控制链路 */
  DISCONNECT_ALL: 'device-link:disconnect-all',
  /** 被控端:撤销某控制端的访问权限(逐设备黑名单,持久化) */
  REVOKE: 'device-link:revoke',
  /** 被控端:恢复某控制端的访问权限 */
  RESTORE: 'device-link:restore',
  // —— 控制端:远程会话镜像的本地冷缓存(见 main/device-link/mirrorCacheStore.ts)——
  // 纯本机读写,**不进 device-link 隧道 allowlist**:缓存是每台控制端自己的首屏加速物,
  // 远程/手机控制端有各自的本地缓存,谁也不需要读别人的。
  /** 读某 (设备, 会话) 缓存的最近一页消息 */
  MIRROR_CACHE_GET_MESSAGES: 'device-link:mirror-cache:messages:get',
  /** 写某 (设备, 会话) 缓存的最近一页消息(空数组 = 清掉该条) */
  MIRROR_CACHE_PUT_MESSAGES: 'device-link:mirror-cache:messages:put',
  /** 读侧边栏远程会话列表快照 */
  MIRROR_CACHE_GET_SESSION_LIST: 'device-link:mirror-cache:session-list:get',
  /** 写侧边栏远程会话列表快照 */
  MIRROR_CACHE_PUT_SESSION_LIST: 'device-link:mirror-cache:session-list:put',
  /**
   * 清某台设备的缓存。deviceId 必填(缺失 / 空白一律 INVALID_PARAMS)——
   * 「整体清」刻意不开放给 renderer:登出走 main 内部的 clearAll()(见
   * teardownAuthAccountBoundary)。
   */
  MIRROR_CACHE_CLEAR: 'device-link:mirror-cache:clear',
  /** 远程插件目录内容寻址图标缓存(iconRef -> iconDataUrl),重启后传 knownIcons 避免重传 ~1MB。 */
  MIRROR_CACHE_GET_PLUGIN_ICONS: 'device-link:mirror-cache:plugin-icons:get',
  MIRROR_CACHE_PUT_PLUGIN_ICONS: 'device-link:mirror-cache:plugin-icons:put',
  // —— 控制端:收件箱离线操作意图队列(见 main/device-link/offlineInboxIntentStore.ts)——
  // 纯本机持久化,不进 device-link 隧道 allowlist;目标电脑上线后由控制端校验重放。
  OFFLINE_INBOX_INTENTS_LIST: 'device-link:offline-inbox-intents:list',
  OFFLINE_INBOX_INTENTS_UPSERT: 'device-link:offline-inbox-intents:upsert',
  OFFLINE_INBOX_INTENTS_REMOVE: 'device-link:offline-inbox-intents:remove',
  OFFLINE_INBOX_INTENTS_CLEAR_DEVICE: 'device-link:offline-inbox-intents:clear-device',
  // —— 同局域网 Cindy 代理 WOL 远程唤醒与可选电源闭环（本地 Renderer IPC，不进隧道 allowlist） ——
  WOL_GET_STATUS: 'device-link:wol:get-status',
  WOL_WAKE_DEVICE: 'device-link:wol:wake-device',
  WOL_SET_REMOTE_POWER_ENABLED: 'device-link:wol:set-remote-power-enabled',
  WOL_REMOTE_POWER_DEVICE: 'device-link:wol:remote-power-device',
  WOL_SET_TRUSTED_PROXY: 'device-link:wol:set-trusted-proxy',
} as const;

/** main → renderer push */
export const DEVICE_LINK_PUSH = {
  /** Local setting changed through UI or native consent; never a remote grant. */
  CONTROL_ENABLED_CHANGED: 'device-link:control-enabled-changed',
  /** Local remote terminal opt-in changed; payload: { remoteTerminalEnabled: boolean }. Not a wire push. */
  REMOTE_TERMINAL_ENABLED_CHANGED: 'device-link:remote-terminal-enabled-changed',
  /** Local peer recovery invalidates content readiness; payload: { deviceId }. Not a wire push. */
  PEER_LINK_RESET: 'device-link:peer-link-reset',
  /** Local recovery succeeded; payload: { deviceId }. Not a wire push. */
  PEER_LINK_REOPENED: 'device-link:peer-link-reopened',
  /** 对端链路拓扑变化(建链 / 断链 / 直连↔relay),payload: DeviceLinkPeerLinksSnapshot(全量)。Not a wire push. */
  PEER_LINKS_CHANGED: 'device-link:peer-links-changed',
  /** 同账号某设备 presence 变化(上线/下线/开关/busy),payload: PresenceSnapshot */
  PRESENCE_CHANGED: 'device-link:presence-changed',
  /** 本机 relay 连接状态变化,payload: { status: 'stopped'|'connecting'|'online' } */
  STATUS_CHANGED: 'device-link:status-changed',
  /** 云端设备目录被明确拒绝后,本地目录与已挂载界面立即失效。payload: {} */
  DEVICE_DIRECTORY_INVALIDATED: 'device-link:device-directory-invalidated',
  /**
   * 本机 relay 连接问题变化(鉴权失效/被顶号/超限/版本不符;null = 已恢复)。
   * payload: { issue: DeviceLinkConnectionIssue | null }
   */
  CONNECTION_ISSUE: 'device-link:connection-issue',
  /**
   * 控制端:被控端转发回来的 renderer 广播(maker:event / local-db:* 等)。
   * payload: { deviceId, channel, payload } —— deviceId 是来源被控端,
   * renderer 据此把事件路由到对应远程设备的 store。
   */
  REMOTE_PUSH: 'device-link:remote-push',
  /**
   * 被控端可见性:本机正在被哪些控制端控制(状态条 chip)。
   * payload: { controllers: Array<{ deviceId, name }> },空数组 = 未被控制。
   */
  CONTROLLED_STATE: 'device-link:controlled-state',
  /**
   * 控制端:被某被控端撤销了访问权限(收到该被控端的 link-close('revoked'))。
   * payload: { deviceId } —— 来源被控端。控制端据此移除其项目/对话 + 标记「已撤销」。
   */
  ACCESS_REVOKED: 'device-link:access-revoked',
  /**
   * 控制端本地偏好变化:某目标设备是否允许被本机主动控制。
   * payload: { deviceId, enabled, disabledControlDeviceIds }
   */
  CONTROL_TARGET_CHANGED: 'device-link:control-target-changed',
  /**
   * 「保持电脑唤醒」开关在另一个共享 userData 的实例里被翻转,main 侧已跟随。
   * payload: { keepAwake: boolean } —— renderer 据此同步开关显示状态。
   */
  KEEP_AWAKE_CHANGED: 'device-link:keep-awake-changed',
  /** 同机单持有者仲裁角色变化。payload: { standby: boolean }。 */
  OWNERSHIP_CHANGED: 'device-link:ownership-changed',
  /** 另一台电脑在用本机设备身份的确认 / 撤销。payload: { conflict: DeviceLinkIdentityConflict | null }。 */
  IDENTITY_CONFLICT: 'device-link:identity-conflict',
  /**
   * 控制端:某目标设备的「无响应」熔断状态翻转(连续 invoke 超时判定,弱网 / 对端
   * 卡死;presence 可能仍显示在线)。payload: { deviceId, unresponsive: boolean }。
   * renderer 据此显示「通路不稳定」降级态,恢复(探测拿到真实回包)时自动清除。
   */
  RESPONSIVENESS_CHANGED: 'device-link:responsiveness-changed',
  /**
   * 控制端:某目标设备的 Device Link 握手未通过 Agent-Net 传输模式签名校验（对端身份被拒/密钥不匹配），
   * 本机按端到端加密反降级规则拒收链路。payload: { deviceId, untrusted: boolean }。Not a wire push.
   */
  UNTRUSTED_TRANSPORT_CHANGED: 'device-link:untrusted-transport-changed',
  /** 本机多窗口同步:当前账号的离线收件箱意图队列发生变化。payload: { intents }。Not a wire push. */
  OFFLINE_INBOX_INTENTS_CHANGED: 'device-link:offline-inbox-intents:changed',
  /** 本机多窗口同步:「允许远程休眠/重启本机」开关变化。payload: { remotePowerControlEnabled: boolean }。Not a wire push. */
  REMOTE_POWER_CONTROL_CHANGED: 'device-link:remote-power-control-changed',
} as const;

/** 控制本机的活动强度：viewing = 仅查看；executing = 已发出命令且本机正在执行或操控桌面。 */
export type ControlledByActivity = 'viewing' | 'executing';

/** 控制本机的控制端信息(同 main/device-link/dispatch.ts ActiveController) */
export interface ControlledByDevice {
  deviceId: string;
  name: string;
  /** 省略时等价于 `'viewing'`。 */
  activity?: ControlledByActivity;
}

/** 本机 relay 连接状态(同 @cindy/device-link 的 DeviceLinkStatus) */
export type DeviceLinkStatus = 'stopped' | 'connecting' | 'online';

/** 连接问题分类(同 @cindy/device-link 的 DeviceLinkConnectionIssueKind) */
export type DeviceLinkConnectionIssueKind =
  | 'auth-failed'
  | 'device-removed'
  | 'replaced'
  | 'too-many-connections'
  | 'version-mismatch'
  /** 连续多次握手成功后仍在稳定期内断开。 */
  | 'unstable'
  /** 主连接是 Agent-Net、它和中转的连接断开超过 10 秒：直连的电脑照常，其他设备与手机推送暂时不通（只在开着 Agent-Net 时出现）。 */
  | 'agent-net-relay-down';

/** 连接问题(同 @cindy/device-link 的 DeviceLinkConnectionIssue) */
export interface DeviceLinkConnectionIssue {
  kind: DeviceLinkConnectionIssueKind;
  closeCode?: number;
  detail?: string;
  at: number;
}

/** 设备识别用的轻量硬件 / 系统信息。 */
export interface DeviceLinkDeviceInfo {
  cpuLabel?: string;
  memoryGb?: number;
  osVersion?: string;
  modelLabel?: string;
}

/**
 * 另一台电脑在用本机设备身份(两台电脑硬件身份相同，常见于同一系统镜像装机)。
 * 本地判定，见 main/device-link/deviceIdentityConflict.ts。
 */
export interface DeviceLinkIdentityConflict {
  /** 另一台电脑上报的名字(它的主机名)。 */
  otherDeviceName: string;
  /** unix ms */
  detectedAt: number;
  /**
   * 不能在这台电脑上一键换身份的原因：正在使用自建中转时，中转上的设备登记跟着旧身份，
   * 换身份需要重新加入中转；null = 可以换。
   */
  replaceBlockedBy: 'self-hosted-relay' | null;
}

/** GET_STATE 返回值 */
export interface DeviceLinkState {
  remoteControlEnabled: boolean;
  /** 「允许远程终端」显式开关(默认 false；仅限同账号设备，关闭时立即断开所有活跃远程终端) */
  remoteTerminalEnabled?: boolean;
  /**
   * 「保持电脑唤醒」开关(本机本地偏好)。开启后 main 启动 powerSaveBlocker
   * (prevent-app-suspension):系统不休眠、后台 agent 持续运行,但允许显示器熄屏 / 锁屏。
   */
  keepAwake: boolean;
  /**
   * 「允许同账号设备远程休眠/重启本机」开关(本机本地偏好，默认 false)。
   */
  remotePowerControlEnabled?: boolean;
  linkStatus: DeviceLinkStatus;
  /** Optional local projection; never a device authorization or a wire capability. */
  directDataDeviceIds?: string[];
  /** 当前连接问题(null = 无;变化走 CONNECTION_ISSUE push) */
  connectionIssue: DeviceLinkConnectionIssue | null;
  /** 本机另一个 Cindy 实例持有 device-link,当前实例处于待命。 */
  standby: boolean;
  /** 已确认另一台电脑在用本机设备身份(变化走 IDENTITY_CONFLICT push)；缺省等同 null。 */
  identityConflict?: DeviceLinkIdentityConflict | null;
  /** 当前正在控制本机的控制端(被控端可见性初值;后续变化走 CONTROLLED_STATE push) */
  controlledBy: ControlledByDevice[];
  /** 被撤销访问权限的控制端 deviceId 列表(逐设备黑名单,被控端 UI 渲染「已撤销」用) */
  revokedControllers: string[];
  /** 本机主动关闭控制的目标设备 deviceId 列表(控制端本地偏好)。 */
  disabledControlDeviceIds: string[];
  /**
   * 「无响应」熔断中的目标设备(控制端本地判定;初值,后续变化走 RESPONSIVENESS_CHANGED
   * push)。presence 在线但连续 invoke 超时的弱网 / 对端卡死态。
   */
  unresponsiveDeviceIds: string[];
  /**
   * Device Link 握手因 Agent-Net 传输模式签名校验未通过而被本机拒链的目标设备（初值，后续变化走
   * UNTRUSTED_TRANSPORT_CHANGED push）。presence 可能仍在线，不能误显示为「已离线」。
   */
  untrustedTransportDeviceIds?: string[];
}

/** LIST_DEVICES 返回的设备视图(同 server REST DeviceView) */
export interface DeviceLinkDeviceView {
  deviceId: string;
  name: string;
  selfName?: string | null;
  deviceInfo?: DeviceLinkDeviceInfo | null;
  platform: string | null;
  app?: string;
  appVersion: string | null;
  lastSeenAt: string | null;
  online: boolean;
  busy: boolean;
  remoteControlEnabled: boolean;
  /** Optional remote desktop switch; absent on older clients/servers. */
  remoteDesktopEnabled?: boolean;
  /** 本机是否允许主动控制该目标设备(控制端本地偏好)。 */
  controlEnabled: boolean;
  isSelf: boolean;
}

/** 远程连接拓扑:一条已协商可靠链路的本机视角(镜像 @cindy/device-link 的 DeviceLinkPeerLinkSnapshot) */
export type DeviceLinkPeerPath = 'direct' | 'relay';
export interface DeviceLinkPeerLinkView {
  deviceId: string;
  /** Absent on old hosts; true only for a link carried by the authenticated V2 stream. */
  encrypted?: boolean;
  path: DeviceLinkPeerPath;
  /** 可靠帧 ACK 的平滑往返;首个 ACK 之前为 null,闲置时是最近测得的值 */
  rttMs: number | null;
  /** link-open / link-accept 双向都已就绪 */
  open: boolean;
  /** 距本机最近一次发出业务消息多少毫秒(取快照时算);还没发过为 null */
  sentAgoMs: number | null;
  /** 距最近一次从对端收到业务消息多少毫秒;还没收到过为 null */
  receivedAgoMs: number | null;
}

export type DeviceLinkPeerPathPreference = 'auto' | 'direct' | 'relay';

/** 同账号 Agent-Net 传输路径，可在打开远程控制链路之前就绪。 */
export interface DeviceLinkAgentNetPeerRouteView {
  deviceId: string;
  path: DeviceLinkPeerPath | 'connecting';
  rttMs: number | null;
  /** 最近测得的直连往返(ms);未测得或不可达为 null。 */
  directRttMs?: number | null;
  /** 最近测得的经中转往返(ms);未测得或无中转为 null。 */
  relayRttMs?: number | null;
  /** 本机对该设备的选路偏好:auto(默认,自动选最快)/ direct / relay。 */
  pathPreference?: DeviceLinkPeerPathPreference;
  /**
   * 对方那台设备到中转走 UDP、WebSocket，或经 WebRTC TURN 中继（对方经 Agent-Net 控制流告诉本机）。
   * 经中转时拓扑图在通往它的线上写这一段；对方是旧版、还没说时不给。
   */
  peerRelayVia?: 'udp' | 'websocket' | 'webrtc';
  /** 直连段底层传输协议（例如浏览器直连走 WebRTC DataChannel 时为 `'webrtc'`，缺省按原生 UDP）。 */
  directTransport?: 'udp' | 'webrtc';
}

/** 跨账号供应商分享在 Agent-Net 上的纯内存路由快照（不触发建链、探测或发包）。 */
export interface DeviceLinkProviderShareRouteView {
  shareId: string;
  /** 本机到该分享执行端的数据路径；尚未建链时为 null。 */
  path: DeviceLinkPeerPath | 'connecting' | null;
  /**
   * 这条分享的数据实际由哪种连接承载：已登记的 Agent-Net 分享路由或 Agent-Net 主连接为 agent-net，
   * 落到 Device Link 兼容连接（旧版分享、经官方中转的旧跨账号连接）为 device-link。不知道时不给。
   */
  protocol?: 'agent-net' | 'device-link';
  /** 端到端往返延迟(ms)；未测得为 null。 */
  rttMs: number | null;
  /** 距最近一次业务消息发出/收到多少毫秒；未收发过为 null。 */
  sentAgoMs: number | null;
  receivedAgoMs: number | null;
  /** 该分享所在网络的中转归属：官方中转、本机自建中转、或分享方自建中转。 */
  relayKind: 'official' | 'self-hosted' | 'sharer-relay';
  /** 分享方自建中转的主机名（官方中转或本机自建中转为 null）。 */
  relayHost: string | null;
  /** 经中转时实际底层传输（UDP 或 WebSocket）。 */
  relayTransport?: 'udp' | 'websocket';
  /** 本机到该分享所用中转站的往返延迟(ms)；未测得为 null。 */
  relayRttMs: number | null;
  /** 跨区域分享的区域标识（如 'cn' | 'global'），同区为 null。 */
  region?: string | null;
}

export interface LinkTrafficBytes {
  sent: number;
  received: number;
}

export type LinkTrafficTotals = Record<'agent-net' | 'device-link', LinkTrafficBytes>;
export type LinkTrafficSnapshot = Record<'last5m' | 'lastHour' | 'lastDay', LinkTrafficTotals>;

/** GET_PEER_LINKS 返回与 PEER_LINKS_CHANGED 推送的全量快照 */
export interface DeviceLinkPeerLinksSnapshot {
  /** Local transport counters for this account on this computer. Never sent to peers. */
  traffic?: LinkTrafficSnapshot;
  links: DeviceLinkPeerLinkView[];
  agentNetRoutes?: DeviceLinkAgentNetPeerRouteView[];
  /** 仅在 Agent-Net 启用时附带：已安装的跨账号供应商分享路由的纯内存只读快照。 */
  providerShareRoutes?: DeviceLinkProviderShareRouteView[];
  relayProtocol?: 'agent-net' | 'device-link';
  /**
   * 经中转的数据现在走中转的 UDP 端口还是 WebSocket:Agent-Net 两种都可能(UDP 不通时退回 WebSocket),
   * Device Link 只有 WebSocket。没有 relayProtocol、或 Agent-Net 主连接还没报上来时不给。
   */
  relayTransport?: 'udp' | 'websocket';
  /** 本机到主 relay 的往返，取数据实际走的那条路:UDP 是登记到确认，WebSocket 是心跳;离线 / 未测得为 null */
  relayRttMs: number | null;
}

/** Renderer-safe WOL availability view for an offline computer (never contains raw MACs). */
export interface DeviceLinkWolOfflineTargetView {
  deviceId: string;
  canWake: boolean;
  proxyDeviceIds: string[];
  proxyUpdateRequired: boolean;
}

export interface DeviceLinkWolStatusSnapshot {
  offlineTargets: Record<string, DeviceLinkWolOfflineTargetView>;
  remotePowerEnabledDeviceIds: string[];
  outdatedProxyDeviceIds: string[];
  /** Device IDs explicitly authorized on THIS computer to pull its raw WOL NIC profile. */
  trustedProxyDeviceIds?: string[];
}

export interface DeviceLinkWolWakeResult {
  ok: boolean;
  alreadyOnline?: boolean;
  proxyDeviceId?: string;
  packetsSent?: number;
  errorCode?: string;
  message?: string;
}

export type DeviceLinkWolPowerAction = 'sleep' | 'restart';

export interface DeviceLinkWolPowerResult {
  ok: boolean;
  action?: DeviceLinkWolPowerAction;
  errorCode?: string;
  message?: string;
}

/**
 * RemoteConnectionTopology —— 远程连接 V2 的拓扑图。
 * ---------------------------------------------------------------------------
 * 这台电脑在中间(圆盘 + 细环),其它设备按「怎么连」分组排在左右两列,每组上方一行组名;
 * 每条线从细环出发、拐到那一行后直着走到设备图块,经中转的设备中途经过中转站小圆点。
 * 线型只分三种:建了链的细实线、在线没建链 / 要处理的点线、离线的更淡点线。直的那一段贴往返延迟。
 * 图块里是单色系统标志;电脑是方块,手机是带「灵动岛」的竖条。线与几何由 topologyGeometry 算,
 * 状态由 topologyModel 算,这里只负责画和交互。拓扑图只管拓扑(用户裁决 2026-11-07):点开图块的卡片
 * 只展示连接信息;本机的配置直接使用上方「我的设备」的本机卡片。
 * 设备深链指向某台设备时直接打开它的卡片。
 *
 * 状态只用颜色表达,名字下面不写状态字(用户裁决 2026-11-07;文字状态在卡片、悬停提示与读屏标签里):
 * 绿 --rcv2-ok 是连着但没消息:实线、图块描边与图标都是绿;蓝 --rcv2-live 是有消息在走:这条线变成朝消息方向
 * 流动的蓝色虚线,图块描边与图标变蓝并带一圈蓝色柔光(用户裁决 2026-11-07);
 * 心动橙 --warning-accent(应用里「运行中」的颜色,DESIGN.md §2 登记)是设备忙碌:图块右上角一个呼吸的小圆点;
 * 红 --rcv2-error 是出错 / 要处理(图块和它的点线)。灰色只留给离线和未建链。
 * 强调只有两种:有消息在走的线(TopologyFlow:绿色虚线朝消息方向流)和
 * 悬停 / 打开浮层的那台设备(它的线加深、其它线退后)。状态变了线和图块都淡过去,不跳变。
 * 系统减弱动效时没有动画和过渡,流量由加粗的绿线表达(文字在卡片、悬停提示与读屏标签里)。
 */

import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { deviceLabel } from '@/components/settings/deviceLabels';
import { MonitorOff, Radio } from 'lucide-react';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Spinner } from '@/components/ui/spinner';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import type { DeviceLinkLinkStatus } from '@/hooks/useDeviceLinkSettings';

import type { RemoteSwitchEntry, RemoteSwitchTarget } from './agentNetRemoteSwitch';
import type { PeerUpdateConfirmTarget } from './peerAppUpdate';
import type { DeviceLinkPeerPathPreference } from '../../../shared/deviceLinkIpc';
import { DeviceNodePopover, HubNodePopover } from './DeviceNodePopover';
import { PlatformGlyph } from './PlatformGlyph';
import { TopologyFlowLayer, type FlowLine } from './TopologyFlow';
import { cubicAt, groupLines, layoutTopology, LINK_LABEL_TILE_GAP, OFFLINE_FOLD_ID, type Point, type TopologyLayout } from './topologyGeometry';
import type { LinkTransport, TopologyModel, TopologyNode, TopologyStatus } from './topologyModel';
import { ProtocolMark } from './ProtocolMark';
import {
  formatRtt,
  linkTransportLabel,
  peerTransport,
  protocolKind,
  protocolKindLabel,
  protocolLabel,
  relayRouteLabel,
  relayTransportLabel,
  rowSubtitle,
  selfProtocolKind,
  type ProtocolKind,
} from './topologyPresentation';

import './remote-connection-v2.css';

const FALLBACK_WIDTH = 720;
const TILE = 36;
const HUB = 56;
/** 手机图块:竖着的窄条(intrinsic-geometry,见 CSS)。 */
const PHONE_W = 24;
const PHONE_H = 38;
/** 这台电脑的名字与下面那行连接方式:名字中心离细环的距离,两行的高度;最下沿离细环 HUB_TEXT_BOTTOM。 */
const HUB_NAME_GAP = 14;
const HUB_NAME_H = 18;
const HUB_PROTOCOL_H = 16;
const HUB_TEXT_W = 180;
const HUB_TEXT_BOTTOM = HUB_NAME_GAP + HUB_NAME_H + HUB_PROTOCOL_H / 2;
/**
 * 中转站的字从圆点中心朝扇出那一侧最多伸多远:扇出的线离开圆点后拐上去(或拐下去),
 * 在字那一高度离圆点中心都在 35px 以外(紧凑行高、上下各两行时最近),这里留几像素空。
 */
const RELAY_LABEL_OUTER = 32;
/** 中转站的字离圆点的空隙与一行的高度(text-11,行高 1.3)。 */
const RELAY_LABEL_GAP = 6;
const RELAY_LINE_H = 11 * 1.3;

/**
 * 中转站的字从圆点中心朝中间最多伸多远。往中间那段 S 形线从字的高度穿过时(字写在上面而线从上面下来,
 * 或反过来),停在它的拐点之前;否则停在中间细环之前，细环按离圆点最近的那行宽字(协议，没有时是名字)
 * 的高度取实际宽度，整个在细环上方或下方时不受细环限制。最下面「UDP / WS · 往返」那行较短、居中，不算。
 */
function relayReachTowardHub(m: TopologyLayout['m'], hub: Point, relay: Point, below: boolean, hasRouteLine: boolean): number {
  const dx = Math.abs(hub.x - relay.x);
  const edge = below ? relay.y + m.relayR + RELAY_LABEL_GAP : relay.y - m.relayR - RELAY_LABEL_GAP;
  if (below ? hub.y > edge : hub.y < edge) return Math.max(0, Math.floor((m.relayR + 3 + dx - m.ring) / 2 - 8));
  // 写在上面时自上而下是名字、协议、「UDP / WS · 往返」;写在下面时名字紧贴圆点、往下是协议和走法、往返。
  const nameEdge = below || !hasRouteLine ? edge : edge - RELAY_LINE_H;
  const dy = Math.abs(hub.y - nameEdge);
  const chord = dy < m.ring ? Math.sqrt(m.ring * m.ring - dy * dy) : 0;
  return Math.max(0, Math.floor(dx - chord - 4));
}
/** 拓扑容器上定义的颜色,子元素与 CSS 只引用 --rcv2-ok / --rcv2-live / --rcv2-error(忙碌直接读 --warning-accent)。 */
const LIVE_STYLE = {
  ['--rcv2-ok' as string]: 'var(--status-success)',
  ['--rcv2-live' as string]: 'var(--status-info)',
  ['--rcv2-error' as string]: 'var(--error-fg)',
} as CSSProperties;

export interface RemoteConnectionTopologyProps {
  model: TopologyModel;
  linkStatus: DeviceLinkLinkStatus;
  /** 连接问题的说明(这台电脑的卡片里显示);没有为 null */
  issue?: string | null;
  /** 本机另一个 Cindy 实例占着远程连接 */
  standby?: boolean;
  /** 点折叠的离线行:展开 / 收起离线设备(折叠与否由 model 决定)。 */
  onToggleOffline: () => void;
  onDelete?: (node: TopologyNode, restoreFocus: () => HTMLElement | null) => void;
  onRemoteDesktop: (node: TopologyNode) => void;
  /** 深链要打开哪台设备的卡片;设备还没画出来(离线折叠)时等它出现 */
  focusDeviceId?: string | null;
  /** 同一台设备被再次请求时随之变化,每个值只打开一次 */
  focusRequestKey?: string | null;
  /** 首批数据(设备目录与第一份链路快照)是否都到了;到了之后图才算稳定,见 SETTLE_MS */
  ready?: boolean;
  /** 远程切换连接方式(原型):各设备的切换状态与发起切换。 */
  switches?: ReadonlyMap<string, RemoteSwitchEntry>;
  onSwitch?: (node: TopologyNode, target: RemoteSwitchTarget) => void;
  /** 手动切换本机到指定设备的 Agent-Net 选路偏好(auto / direct / relay)。 */
  onPathPreferenceChange?: (node: TopologyNode, preference: DeviceLinkPeerPathPreference) => Promise<boolean | void> | void;
  /** 点击版本号旁更新图标：由外层弹出二次确认再触发目标（或本机）内置更新。 */
  onUpdate?: (target: PeerUpdateConfirmTarget) => void;
}

/**
 * 打开页面时先量宽度、设备目录和第一份链路快照陆续回来,图会重排几次。这段时间不做位置过渡和消息动效,
 * 直接落到最终位置(用户反馈 2026-11-07:打开时中间那台电脑会滑一下);数据到齐后再等 SETTLE_MS 才打开,
 * 数据迟迟不到(例如没有链路接口)时最多等 SETTLE_MAX_MS。
 */
const SETTLE_MS = 600;
const SETTLE_MAX_MS = 2_000;

/** openId 里代表「这台电脑的卡」的值(设备 id 不会是它)。 */
const HUB_CARD = '\u0000hub';

function useMeasuredWidth<T extends HTMLElement>(visible = true): [RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const read = () => setWidth(el.getBoundingClientRect().width);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [visible]);
  return [ref, visible ? width : 0];
}

/** 绝对定位 + transform:位置变化才能走过渡。 */
function placed(x: number, y: number, w: number, h: number, animate: boolean): CSSProperties {
  return {
    position: 'absolute',
    left: 0,
    top: 0,
    width: w,
    height: h,
    transform: `translate3d(${Math.round(x - w / 2)}px, ${Math.round(y - h / 2)}px, 0)`,
    transition: animate ? 'transform var(--motion-base) var(--motion-ease-move)' : undefined,
  };
}

type LineKind = 'linked' | 'unlinked' | 'attention' | 'offline';
type LineEmphasis = 'rest' | 'live' | 'focus' | 'dim';

function lineKind(status: TopologyStatus): LineKind {
  if (status === 'direct' || status === 'relay') return 'linked';
  if (status === 'attention' || status === 'offline' || status === 'unlinked') return status;
  return 'unlinked';
}

/** 状态变了线的颜色、粗细、透明度一起淡过去(减弱动效时动效时长为 0,直接换)。 */
const LINE_TRANSITION =
  'stroke var(--motion-enter) linear, stroke-opacity var(--motion-enter) linear, stroke-width var(--motion-enter) linear';

/**
 * 线的样子:建了链是绿色实线,要处理是红色点线,没建链灰点线,离线更淡的灰点线;
 * 有消息在走时绿线略粗一点(流动的虚线画在上面,见 TopologyFlow),聚焦的那台最深,其它线保持各自颜色但退后。
 * 彩色线一律不透明(用户反馈 2026-11-06:叠透明度后颜色发灰),只有灰线和「退后」用透明度。
 * 颜色走 style 而不是属性,状态变了才能淡过去。
 */
function lineAttrs(kind: LineKind, emphasis: LineEmphasis) {
  const rest = {
    linked: { stroke: 'var(--rcv2-ok)', strokeOpacity: 1, strokeWidth: 1.5 },
    attention: { stroke: 'var(--rcv2-error)', strokeOpacity: 1, strokeWidth: 2 },
    unlinked: { stroke: 'var(--text-tertiary)', strokeOpacity: 0.5, strokeWidth: 1.5 },
    offline: { stroke: 'var(--text-tertiary)', strokeOpacity: 0.28, strokeWidth: 1.5 },
  }[kind];
  const dash = kind === 'linked' ? undefined : '0.5 4';
  const look =
    emphasis === 'focus'
      ? { stroke: 'var(--text-primary)', strokeOpacity: 0.8, strokeWidth: 2 }
      : emphasis === 'live'
        ? { stroke: 'var(--rcv2-live)', strokeOpacity: 1, strokeWidth: 2 }
        : emphasis === 'dim'
          ? { ...rest, strokeOpacity: rest.strokeOpacity * 0.3 }
          : rest;
  return { strokeDasharray: dash, style: { ...look, transition: LINE_TRANSITION } };
}

const PILL_W = 116;
const PILL_H = 16;
const STACKED_PILL_H = 28;
const PILL_TEXT = 'text-11 leading-none tabular-nums';
const INLINE_PILL_PADDING = 'px-1.5';
const STACKED_PILL_LAYOUT = 'grid auto-rows-[1em] justify-items-center gap-0.5 px-px';
/**
 * 标签的外形：一行是胶囊;上下两行时是又窄又高的一块，胶囊的大圆角会把四角的字切掉(2026-11-27 真机截图:「9 ms」的 s 被切),
 * 改用小圆角。拓扑示意图的名称与模型标注底色，可能折成两行，4px 是示意图固有几何（DESIGN.md §5 登记）
 */
const pillShape = (stacked: boolean) => (stacked ? cn(STACKED_PILL_LAYOUT, 'rounded') : cn(INLINE_PILL_PADDING, 'rounded-full'));
const INLINE_PILL_SAMPLE_RTT_MS = 9_999;
/** 「这台电脑 → 中转站」的标签至少按三位数往返留宽，普通延迟波动时布局保持稳定。 */
const TRUNK_PILL_SAMPLE_RTT_MS = 999;
const STACKED_PILL_MIN_W = 52;
const PILL_COLUMN_GAP = 4;
/** Keep at least 2px of clearance next to a computer tile. */
const PILL_MAX_SHIFT = LINK_LABEL_TILE_GAP - 2;

/** 链路标签(底层传输协议 · 延迟):at 是靠图块的那条边,标签朝中间排开;同一边的标签因此贴着图块对齐成一列。 */
function LatencyPill({
  at,
  side,
  maxWidth,
  stacked,
  transport,
  ms,
  strong,
  animate,
}: {
  at: Point;
  side: 1 | -1;
  maxWidth: number;
  stacked: boolean;
  transport: LinkTransport | null;
  ms: number | null;
  strong: boolean;
  animate: boolean;
}) {
  const { t } = useTranslation();
  const transportLabel = linkTransportLabel(transport, t);
  const latency = ms === null ? null : formatRtt(ms, t);
  if (!transportLabel && !latency) return null;
  return (
    <div
      className={cn('pointer-events-none flex items-center', side === 1 ? 'justify-end' : 'justify-start')}
      style={placed(at.x - (side * PILL_W) / 2, at.y, PILL_W, PILL_H, animate)}
      aria-hidden
    >
      <span
        className={cn(
          'truncate bg-[var(--settings-theme-card-bg)] py-0.5',
          PILL_TEXT,
          pillShape(stacked),
          strong ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]',
        )}
        style={{ maxWidth }}
      >
        {stacked ? (
          <>
            <span className="max-w-full truncate">{transportLabel}</span>
            <span className="max-w-full truncate">{latency}</span>
          </>
        ) : [transportLabel, latency].filter(Boolean).join(' · ')}
      </span>
    </div>
  );
}

/**
 * 「这台电脑 → 中转站」那段线中间的标签：这台电脑到中转怎么走、往返多少(2026-11-27 用户要求：本机那一段写在这段线上，
 * 对方那一段写在通往对方的线上，两台电脑对照起来才对得上)。和设备线上的标签同一个样子，居中压在线上;设备线上的标签
 * 上下叠放时它也叠放。
 */
function TrunkPill({ at, maxWidth, stacked, parts, strong, animate }: {
  at: Point;
  maxWidth: number;
  stacked: boolean;
  parts: readonly string[];
  strong: boolean;
  animate: boolean;
}) {
  return (
    <div className="pointer-events-none flex items-center justify-center" style={placed(at.x, at.y, PILL_W, PILL_H, animate)} aria-hidden>
      <span
        className={cn(
          'truncate bg-[var(--settings-theme-card-bg)] py-0.5',
          PILL_TEXT,
          pillShape(stacked),
          strong ? 'text-[var(--text-secondary)]' : 'text-[var(--text-tertiary)]',
        )}
        style={{ maxWidth }}
      >
        {stacked ? parts.map((part) => <span key={part} className="max-w-full truncate">{part}</span>) : parts.join(' · ')}
      </span>
    </div>
  );
}

/** 设备线上标签那一列能用的宽度，以及是否要把协议和延迟上下叠放(与标签同字体、同语言的样例量出 inlinePillWidth)。 */
function pillColumns(layout: TopologyLayout, inlinePillWidth: number) {
  const { m } = layout;
  const relaySide = layout.groups.find((group) => group.relay)?.side;
  const labelReach = m.tile - m.half - LINK_LABEL_TILE_GAP - PILL_COLUMN_GAP;
  const hubPillRoom = labelReach - HUB_TEXT_W / 2;
  const relayPillRoom = Math.min(hubPillRoom, labelReach - m.relay - RELAY_LABEL_OUTER);
  const narrowestPillRoom = relaySide === undefined ? hubPillRoom : relayPillRoom;
  // Use the same font and locale as the labels. A fixed sample keeps the layout stable as RTTs change.
  const stackPills = Math.min(PILL_W, narrowestPillRoom + PILL_MAX_SHIFT) < inlinePillWidth;
  return { relaySide, hubPillRoom, relayPillRoom, stackPills, minPillWidth: stackPills ? STACKED_PILL_MIN_W : inlinePillWidth };
}

/** 中转点落在本机下方时，线上的标签可能经过本机名字或协议所在的高度。 */
function clearsHubText(layout: TopologyLayout, at: Point, width: number, height: number, nameWidth: number, protocolWidth: number): boolean {
  const { hub, m } = layout;
  const nameY = hub.y + m.ring + HUB_NAME_GAP;
  const overlaps = (y: number, textWidth: number, textHeight: number) => textWidth > 0
    && Math.abs(at.x - hub.x) < (textWidth + width) / 2 + 2
    && Math.abs(at.y - y) < (textHeight + height) / 2 + 2;
  return !overlaps(nameY, nameWidth, HUB_NAME_H) && !overlaps(nameY + HUB_NAME_H, protocolWidth, HUB_PROTOCOL_H);
}

/**
 * 图块旁边的名字和实际链路协议,状态靠颜色(见文件头);折叠的离线行在名字下面
 * 写一句「显示离线设备」,那是操作提示,不是状态。
 */
function RowText({
  layout,
  at,
  side,
  name,
  hint,
  hintKind,
  dim,
  animate,
}: {
  layout: TopologyLayout;
  at: Point;
  side: 1 | -1;
  name: string;
  hint?: string;
  /** 小字是协议名时给出协议，画成图标 + 名称(Agent-Net 紫色) */
  hintKind?: ProtocolKind | null;
  dim?: boolean;
  animate: boolean;
}) {
  const { m } = layout;
  const inner = at.x + side * (m.half + 12);
  const left = side === 1 ? inner : 8;
  const width = Math.max(40, side === 1 ? layout.w - inner - 8 : inner - 8);
  return (
    <div
      className="pointer-events-none flex flex-col justify-center gap-0.5"
      style={{
        ...placed(left + width / 2, at.y, width, m.rowH, animate),
        alignItems: side === 1 ? 'flex-start' : 'flex-end',
        textAlign: side === 1 ? 'left' : 'right',
      }}
    >
      <span
        className={cn(
          'max-w-full truncate text-13 font-medium leading-[1.3]',
          dim ? 'text-[var(--text-secondary)]' : 'text-[var(--text-primary)]',
        )}
        title={name}
      >
        {name}
      </span>
      {hint && hintKind ? (
        <ProtocolMark kind={hintKind} label={hint} className="text-12 leading-[1.3] text-[var(--text-tertiary)]" />
      ) : hint ? (
        <span className="max-w-full truncate text-12 leading-[1.3] text-[var(--text-tertiary)]">{hint}</span>
      ) : null}
    </div>
  );
}

export function RemoteConnectionTopology({
  model,
  linkStatus,
  issue = null,
  standby = false,
  onToggleOffline,
  onDelete,
  onRemoteDesktop,
  focusDeviceId = null,
  focusRequestKey = null,
  ready = true,
  switches,
  onSwitch,
  onPathPreferenceChange,
  onUpdate,
}: RemoteConnectionTopologyProps) {
  const { t } = useTranslation();
  const selfName = model.self?.name || t('settings.devices.thisDevice');
  const selfProtocol = selfProtocolKind(model, linkStatus);
  const selfProtocolLabel = protocolKindLabel(selfProtocol, t);
  const reduced = useReducedMotion();
  const [ref, measured] = useMeasuredWidth<HTMLDivElement>();
  const [inlinePillRef, measuredInlinePillWidth] = useMeasuredWidth<HTMLSpanElement>();
  const [trunkPillRef, measuredTrunkPillWidth] = useMeasuredWidth<HTMLSpanElement>();
  const [stackedTrunkPillRef, measuredStackedTrunkPillWidth] = useMeasuredWidth<HTMLSpanElement>();
  const [hubNameRef, hubNameWidth] = useMeasuredWidth<HTMLSpanElement>();
  const [hubProtocolRef, hubProtocolWidth] = useMeasuredWidth<HTMLSpanElement>(Boolean(selfProtocol && selfProtocolLabel));
  const [hoverId, setHoverId] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const hubButton = useRef<HTMLButtonElement>(null);
  const tiles = useRef(new Map<string, HTMLButtonElement>());
  const tileRef = (id: string) => (el: HTMLButtonElement | null) => {
    if (el) tiles.current.set(id, el);
    else tiles.current.delete(id);
  };
  const width = Math.round(measured) || FALLBACK_WIDTH;
  const [settled, setSettled] = useState(false);
  const measuredOnce = measured > 0;
  useEffect(() => {
    if (settled || !measuredOnce) return undefined;
    const timer = window.setTimeout(() => setSettled(true), ready ? SETTLE_MS : SETTLE_MAX_MS);
    return () => window.clearTimeout(timer);
  }, [settled, measuredOnce, ready]);
  // 位置过渡与流动虚线都等图稳定之后。
  const animate = !reduced && settled;
  const relayRtt = model.relay.rttMs === null ? null : formatRtt(model.relay.rttMs, t);
  const trunkSampleRtt = formatRtt(Math.max(TRUNK_PILL_SAMPLE_RTT_MS, model.relay.rttMs ?? 0), t);
  // 这台电脑到中转那一段怎么走、往返多少，如「UDP · 25 ms」:放得下就写在这台电脑到中转站的线上，否则写在中转点上方。
  const relayPathParts = [relayTransportLabel(model.relay, t), relayRtt].filter((part): part is string => Boolean(part));
  const relayPath = relayPathParts.join(' · ');
  const inlinePillWidth = Math.ceil(measuredInlinePillWidth) || PILL_W;
  const plainLayout = layoutTopology(model.groups, width, model.dense);
  const plainPills = pillColumns(plainLayout, inlinePillWidth);
  // 线上的标签和设备线上的一个样子：设备标签一行写得下就一行(线要够长),叠放时它也叠放(线短一些也放得下)。
  // 给这段线腾地方不能让原本一行写得下的设备标签折成两行；两种都放不下就仍写在中转点上方。
  let picked: { layout: TopologyLayout; columns: ReturnType<typeof pillColumns>; trunk?: { at: Point; maxWidth: number; stacked: boolean } } = {
    layout: plainLayout, columns: plainPills,
  };
  const relayGroup = model.groups.find((group) => (group.viaRelay ?? group.key === 'relay'));
  // 设备线上的标签一行写得下时，扇出的线只让出它们还富余的那点宽度，其余由设备列往外挪。
  const fanGive = plainPills.stackPills ? undefined : plainPills.relayPillRoom + PILL_MAX_SHIFT - inlinePillWidth;
  for (const [stacked, labelW] of [[false, measuredTrunkPillWidth], [true, measuredStackedTrunkPillWidth]] as const) {
    if (!relayGroup || !relayPath || labelW <= 0) continue;
    const maxWidth = Math.ceil(labelW);
    const trunkLayout = layoutTopology(model.groups, width, model.dense, { trunkLabelW: maxWidth, fanGive });
    if (!trunkLayout.trunkLabel) continue;
    const columns = pillColumns(trunkLayout, inlinePillWidth);
    // 一行的线上标签只配一行的设备标签;叠放的线上标签不能让原本一行的设备标签因此叠放。
    if (stacked ? columns.stackPills && !plainPills.stackPills : columns.stackPills) continue;
    const { toRelay } = groupLines(trunkLayout, relayGroup);
    if (!toRelay) continue;
    const height = stacked ? STACKED_PILL_H : PILL_H;
    // Keep the pill on the curve. A small shift toward the relay can clear the computer name without hiding the line end.
    const at = [toRelay.at, cubicAt(toRelay.shape, 0.6)].find((point) =>
      Math.abs(point.x - toRelay.shape.k.x) >= maxWidth / 2 + 2
      && clearsHubText(trunkLayout, point, maxWidth, height, hubNameWidth, hubProtocolWidth));
    if (!at) continue;
    picked = { layout: trunkLayout, columns, trunk: { at, maxWidth, stacked } };
    break;
  }
  const { layout } = picked;
  const { relaySide, hubPillRoom, relayPillRoom, stackPills, minPillWidth } = picked.columns;
  const { m, hub } = layout;
  const selfDescription = selfProtocolLabel ? `${selfName} · ${selfProtocolLabel}` : selfName;
  // 悬停优先于打开的浮层:鼠标移到别的设备上时跟着它走。
  const focusId = hoverId ?? openId;
  const setCardOpen = (id: string) => (open: boolean) => setOpenId((cur) => (open ? id : cur === id ? null : cur));

  // 深链打开某台设备的卡片:等它画出来,滚进视野再打开;每个请求只处理一次。等两帧,排在设置页
  // 自己的分区深链滚动之后。
  const handledFocus = useRef<string | null>(null);
  const focusTarget = focusDeviceId && layout.rows.has(focusDeviceId) ? focusDeviceId : null;
  useEffect(() => {
    if (!focusTarget || !focusRequestKey || handledFocus.current === focusRequestKey) return undefined;
    let second = 0;
    const first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        handledFocus.current = focusRequestKey;
        const smooth = !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        tiles.current.get(focusTarget)?.scrollIntoView?.({ block: 'center', behavior: smooth ? 'smooth' : 'auto' });
        setOpenId(focusTarget);
      });
    });
    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [focusTarget, focusRequestKey]);
  const focusNode = focusId ? model.byId.get(focusId) ?? null : null;

  const emphasisFor = (ids: readonly string[], live: boolean): LineEmphasis => {
    if (focusNode) return ids.includes(focusNode.id) ? 'focus' : 'dim';
    return live ? 'live' : 'rest';
  };

  const lines: ReactNode[] = [];
  const pills: ReactNode[] = [];
  const nodes: ReactNode[] = [];
  const flowing: FlowLine[] = [];
  const isPhone = (id: string) => model.byId.get(id)?.isMobile === true;

  for (const group of model.groups) {
    const g = layout.groups.find((x) => x.id === group.id);
    if (!g) continue;
    // Keep the entire column outside the hub text and the relay caption on this side.
    const pillRoom = group.side === relaySide ? relayPillRoom : hubPillRoom;
    const shift = Math.min(PILL_MAX_SHIFT, Math.max(0, minPillWidth - pillRoom));
    const { toRelay, rows } = groupLines(layout, group, (id) => (isPhone(id) ? PHONE_W / 2 : m.half));
    if (toRelay && g.relay) {
      const emphasis = emphasisFor(group.ids, model.relay.flow !== null);
      lines.push(
        <path key={`${group.id}:relay`} d={toRelay.d} fill="none" strokeLinecap="round" {...lineAttrs('linked', emphasis)} />,
      );
      if (model.relay.flow) {
        flowing.push({ id: `${group.id}:relay`, shape: toRelay.shape, flow: model.relay.flow });
      }
      const relayProtocol = protocolKindLabel(model.relay.protocol, t);
      const relayDescription = [model.relay.name, relayRouteLabel(model.relay, t), relayRtt].filter(Boolean).join(' · ');
      // 线路标签放不下或与本机文字相交时，沿用中转点旁的第三行。
      const pathOnTrunk = picked.trunk;
      if (pathOnTrunk) {
        pills.push(
          <TrunkPill
            key={`${group.id}:relay:pill`}
            {...pathOnTrunk}
            parts={relayPathParts}
            strong={emphasis !== 'rest' && emphasis !== 'dim'}
            animate={animate}
          />,
        );
      }
      const size = m.relayR * 2;
      // 中转站的名字、连接方式和往返写在小圆点正上方、居中(用户反馈 2026-11-18:原来写在圆点下面朝中间排开,
      // 和这台电脑的名字、连接方式挤成一团)。这台电脑的字总在圆盘下面,所以只有中转站整个落在那些字
      // 下面(直连多到拆成两组时才会)才写到圆点下面;此时往中间那段线从上面下来,下面反而是空的。
      // 圆点上方:往中间那段线几乎是平的,扇出的线要离开圆点 RELAY_LABEL_OUTER 以外才拐上来。
      // 名字太长时贴着扇出那一侧的边界朝中间伸(relayReachTowardHub);还放不下就折成两行(葡语
      // 「Retransmissor Cindy」、自建中转的长名字),再长才截断(悬停圆点与两张卡片里有全名)。
      // 名字下面写协议，再下面写经中转的数据走 UDP 还是 WS 和那条路的往返(用户要求 2026-11-18:这台电脑名字下面的
      // 「Agent-Net」看不出是在说中转，也分不出 Agent-Net 的 UDP、WS 和 Device Link)。协议和走法分两行：
      // 中转点离中间近时(fleet)「Agent-Net · WS」写在一行放不下。走法写到线上以后，这里只剩名字和协议。
      const labelBelow = g.relay.y + m.relayR + RELAY_LABEL_GAP >= hub.y + m.ring + HUB_TEXT_BOTTOM + 4;
      const towardHub = relayReachTowardHub(m, hub, g.relay, labelBelow, relayPath !== '' && !pathOnTrunk);
      const leftRoom = group.side === -1 ? RELAY_LABEL_OUTER : towardHub;
      const rightRoom = group.side === -1 ? towardHub : RELAY_LABEL_OUTER;
      nodes.push(
        <div key={`${group.id}:station`} style={placed(g.relay.x, g.relay.y, size, size, animate)}>
          <span
            className="rcv2-relay flex h-full w-full items-center justify-center rounded-full border"
            role="img"
            aria-label={relayDescription}
            title={relayDescription}
          >
            <Radio size={14} strokeWidth={1.75} aria-hidden />
          </span>
        </div>,
        <div
          key={`${group.id}:station:label`}
          className="pointer-events-none flex flex-col items-center text-center text-11 leading-[1.3] text-[var(--text-tertiary)]"
          style={{
            position: 'absolute',
            left: 0,
            top: 0,
            maxWidth: leftRoom + rightRoom,
            // 先按自身宽度居中到圆点上,再夹在左右可用范围内(百分比是标签自己的宽度)。
            transform: `translate3d(${Math.round(g.relay.x)}px, ${Math.round(labelBelow ? g.relay.y + m.relayR + RELAY_LABEL_GAP : g.relay.y - m.relayR - RELAY_LABEL_GAP)}px, 0) translate(clamp(${-leftRoom}px, -50%, calc(${rightRoom}px - 100%)), ${labelBelow ? '0' : '-100%'})`,
            transition: animate ? 'transform var(--motion-base) var(--motion-ease-move)' : undefined,
          }}
          aria-hidden
        >
          {/* 拓扑示意图的名称与模型标注底色，可能折成两行，4px 是示意图固有几何（DESIGN.md §5 登记） */}
          <span className="line-clamp-2 max-w-full break-words rounded bg-[var(--settings-theme-card-bg)] px-1">{model.relay.name}</span>
          {model.relay.protocol && relayProtocol ? (
            <span className="flex max-w-full rounded bg-[var(--settings-theme-card-bg)] px-1">
              <ProtocolMark kind={model.relay.protocol} label={relayProtocol} className="text-11 leading-[1.3] text-[var(--text-tertiary)]" />
            </span>
          ) : null}
          {relayPath && !pathOnTrunk ? (
            <span
              className={cn(
                // 拓扑示意图的名称与模型标注底色，可能折成两行，4px 是示意图固有几何（DESIGN.md §5 登记）
                'whitespace-nowrap rounded bg-[var(--settings-theme-card-bg)] px-1 tabular-nums',
                emphasis !== 'rest' && emphasis !== 'dim' && 'text-[var(--text-secondary)]',
              )}
            >
              {relayPath}
            </span>
          ) : null}
        </div>,
      );
    }
    // 组名贴在这一组名字那一列的上方(与名字同一左 / 右边线),不压在线上。
    nodes.push(
      <span
        key={`${group.id}:caption`}
        className="pointer-events-none whitespace-nowrap text-11 font-medium leading-none tracking-[0.02em] text-[var(--text-tertiary)]"
        style={{
          position: 'absolute',
          left: 0,
          top: 0,
          transform: `translate3d(${Math.round(g.caption.x)}px, ${Math.round(g.caption.y - 11)}px, 0) translateX(${g.side === 1 ? '0' : '-100%'})`,
          transition: animate ? 'transform var(--motion-base) var(--motion-ease-move)' : undefined,
        }}
        aria-hidden
      >
        {t(group.key === 'connecting' ? 'settings.devices.linkStatus.connecting' : `settings.remoteControl.v2.group.${group.key}`)}
      </span>,
    );
    for (const row of rows) {
      const p = layout.rows.get(row.id);
      if (!p) continue;
      if (row.id === OFFLINE_FOLD_ID) {
        lines.push(
          <path key={`${group.id}:${row.id}`} d={row.d} fill="none" strokeLinecap="round" {...lineAttrs('offline', focusNode ? 'dim' : 'rest')} />,
        );
        const count = group.ids.length;
        nodes.push(
          <button
            key="offline-fold"
            type="button"
            className="rcv2-hit rounded-lg"
            style={placed(p.x, p.y, TILE, TILE, animate)}
            onClick={onToggleOffline}
            aria-label={t('settings.remoteControl.v2.offlineShow')}
          >
            <span className="rcv2-tile flex h-full w-full items-center justify-center rounded-lg border" data-dim="true">
              <MonitorOff size={16} strokeWidth={1.75} aria-hidden />
            </span>
          </button>,
          <RowText
            key="offline-fold:text"
            layout={layout}
            at={p}
            side={group.side}
            name={t('settings.remoteControl.v2.offlineFold', { count })}
            hint={t('settings.remoteControl.v2.offlineShow')}
            dim
            animate={animate}
          />,
        );
        continue;
      }
      const node = model.byId.get(row.id);
      if (!node) continue;
      const emphasis = emphasisFor([node.id], node.flow !== null);
      lines.push(
        <path key={`${group.id}:${row.id}`} d={row.d} fill="none" strokeLinecap="round" {...lineAttrs(lineKind(node.status), emphasis)} />,
      );
      if (node.flow) {
        flowing.push({ id: row.id, shape: row.shape, flow: node.flow });
      }
      const phone = node.isMobile;
      const sub = rowSubtitle(node, t);
      const switchEntry = switches?.get(node.id) ?? null;
      // 对方切换后要重新连接:这段时间图块不再是「连着」的绿色，标志换成转圈；名字下面写正在切换。
      const running = switchEntry?.kind === 'running' ? switchEntry : null;
      const reconnecting = running !== null && running.step !== 'request';
      const protocol = running
        ? t(running.target === 'agent-net' ? 'settings.remoteControl.v2.peerSwitch.row.toAgentNet' : 'settings.remoteControl.v2.peerSwitch.row.toDeviceLink')
        : protocolLabel(node, t);
      const transport = reconnecting ? null : peerTransport(node);
      const displayName = deviceLabel(node, t);
      const description = [displayName, protocol, linkTransportLabel(transport, t), sub.text].filter(Boolean).join(' · ');
      pills.push(
        <LatencyPill
          key={`${row.id}:pill`}
          at={{ ...row.at, x: row.at.x + group.side * shift }}
          side={group.side}
          maxWidth={Math.min(PILL_W, pillRoom + shift)}
          stacked={stackPills}
          transport={transport}
          ms={node.rttMs}
          strong={emphasis !== 'rest' && emphasis !== 'dim'}
          animate={animate}
        />,
      );
      nodes.push(
        <Popover key={row.id} open={openId === node.id} onOpenChange={setCardOpen(node.id)}>
          <PopoverTrigger asChild>
            {/* 外层按钮只管位置与点击(定位用 transform),里层是看得见的图块 */}
            <button
              type="button"
              ref={tileRef(node.id)}
              // design: intrinsic-geometry — 手机图块是竖着的窄条,外层点击区与看得见的那层(.rcv2-tile[data-form=phone])同一外形
              className={cn('rcv2-hit', phone ? 'rounded-[7px]' : 'rounded-lg')}
              style={placed(p.x, p.y, phone ? PHONE_W : TILE, phone ? PHONE_H : TILE, animate)}
              aria-label={description}
              title={description}
              onPointerEnter={() => setHoverId(node.id)}
              onPointerLeave={() => setHoverId((cur) => (cur === node.id ? null : cur))}
            >
              <span
                className="rcv2-tile relative flex h-full w-full items-center justify-center rounded-lg border"
                data-form={phone ? 'phone' : undefined}
                data-dim={node.status === 'offline' ? 'true' : undefined}
                data-live={node.flow ? 'true' : undefined}
                data-linked={!reconnecting && (node.status === 'direct' || node.status === 'relay') ? 'true' : undefined}
                data-error={node.status === 'attention' ? 'true' : undefined}
              >
                {phone ? <span className="rcv2-island" aria-hidden /> : null}
                {reconnecting ? (
                  <Spinner size={phone ? 12 : 15} aria-hidden />
                ) : (
                  <PlatformGlyph platform={node.platform} isMobile={node.isMobile} size={phone ? 13 : 16} />
                )}
                {/* 忙碌:右上角心动橙的呼吸小圆点,与侧栏「运行中」同一套(DESIGN.md §15.14) */}
                {node.busy && node.status !== 'offline' ? <span className="rcv2-busy session-status-breathing" aria-hidden /> : null}
              </span>
            </button>
          </PopoverTrigger>
          <PopoverContent side={group.side === 1 ? 'right' : 'left'} align="center" className="w-80 p-3.5">
            <DeviceNodePopover
              node={node}
              relayName={model.relay.name}
              selfRelayTransport={model.relay.transport ?? null}
              onRemoteDesktop={onRemoteDesktop}
              onDelete={onDelete && (() => {
                setOpenId(null);
                onDelete(node, () => tiles.current.get(node.id) ?? hubButton.current);
              })}
              switchEntry={switchEntry}
              onSwitch={onSwitch}
              onPathPreferenceChange={onPathPreferenceChange}
              onUpdate={onUpdate}
            />
          </PopoverContent>
        </Popover>,
        <RowText
          key={`${row.id}:text`}
          layout={layout}
          at={p}
          side={group.side}
          name={displayName}
          hint={protocol ?? undefined}
          hintKind={running ? null : protocolKind(node)}
          dim={node.status === 'offline'}
          animate={animate}
        />,
      );
    }
  }

  return (
    <div ref={ref} className="relative w-full select-none" style={{ ...LIVE_STYLE, height: layout.h }}>
      <span
        ref={inlinePillRef}
        className={cn('invisible absolute left-0 top-0 w-max whitespace-nowrap', PILL_TEXT, INLINE_PILL_PADDING)}
        aria-hidden
      >
        {linkTransportLabel('webrtc', t)} · {formatRtt(INLINE_PILL_SAMPLE_RTT_MS, t)}
      </span>
      <span
        ref={trunkPillRef}
        className={cn('invisible absolute left-0 top-0 w-max whitespace-nowrap', PILL_TEXT, INLINE_PILL_PADDING)}
        aria-hidden
      >
        {linkTransportLabel('udp', t)} · {trunkSampleRtt}
      </span>
      <span
        ref={stackedTrunkPillRef}
        className={cn('invisible absolute left-0 top-0 w-max whitespace-nowrap', PILL_TEXT, STACKED_PILL_LAYOUT)}
        aria-hidden
      >
        <span>{linkTransportLabel('udp', t)}</span>
        <span>{trunkSampleRtt}</span>
      </span>
      <svg className="pointer-events-none absolute inset-0" width={layout.w} height={layout.h} aria-hidden>
        {lines}
      </svg>
      {animate ? <TopologyFlowLayer lines={flowing} /> : null}
      {pills}
      {nodes}
      {/* design: intrinsic-geometry —— 圆盘外的细环,线都从这里出发;与圆盘一起移动。和中转连着时是绿色 */}
      <div
        className={cn(
          'pointer-events-none rounded-full border transition-[border-color] duration-[var(--motion-enter)] ease-linear',
          linkStatus === 'online' ? 'border-[var(--rcv2-ok)]' : 'border-[var(--border-default)]',
        )}
        style={placed(hub.x, hub.y, m.ring * 2, m.ring * 2, animate)}
        aria-hidden
      />
      <Popover open={openId === HUB_CARD} onOpenChange={setCardOpen(HUB_CARD)}>
        <PopoverTrigger asChild>
          <button
            type="button"
            className="rcv2-hub flex items-center justify-center rounded-full border"
            ref={hubButton}
            style={placed(hub.x, hub.y, HUB, HUB, animate)}
            aria-label={selfDescription}
          >
            <PlatformGlyph platform={model.self?.platform ?? null} isMobile={false} size={22} />
          </button>
        </PopoverTrigger>
        <PopoverContent side="bottom" align="center" className="w-72 p-3.5">
          <HubNodePopover
            model={model}
            linkStatus={linkStatus}
            issue={issue}
            standby={standby}
            onUpdate={onUpdate}
          />
        </PopoverContent>
      </Popover>
      <div
        className="pointer-events-none flex items-center justify-center"
        style={placed(hub.x, hub.y + m.ring + HUB_NAME_GAP, HUB_TEXT_W, HUB_NAME_H, animate)}
        aria-hidden
      >
        {/* 拓扑示意图的名称与模型标注底色，可能折成两行，4px 是示意图固有几何（DESIGN.md §5 登记） */}
        <span ref={hubNameRef} className="max-w-full truncate rounded bg-[var(--settings-theme-card-bg)] px-1.5 text-12 font-medium leading-[1.5] text-[var(--text-primary)]">
          {selfName}
        </span>
      </div>
      {/* 这台电脑自己用的连接方式，与其它设备名字下面同一个图标 + 名称(用户要求 2026-11-18) */}
      {selfProtocol && selfProtocolLabel ? (
        <div
          className="pointer-events-none flex items-center justify-center"
          style={placed(hub.x, hub.y + m.ring + HUB_NAME_GAP + HUB_NAME_H, HUB_TEXT_W, HUB_PROTOCOL_H, animate)}
          aria-hidden
        >
          {/* 拓扑示意图的名称与模型标注底色，可能折成两行，4px 是示意图固有几何（DESIGN.md §5 登记） */}
          <span ref={hubProtocolRef} className="flex max-w-full rounded bg-[var(--settings-theme-card-bg)] px-1.5">
            <ProtocolMark
              kind={selfProtocol}
              label={selfProtocolLabel}
              className="text-12 leading-[1.3] text-[var(--text-tertiary)]"
            />
          </span>
        </div>
      ) : null}
    </div>
  );
}

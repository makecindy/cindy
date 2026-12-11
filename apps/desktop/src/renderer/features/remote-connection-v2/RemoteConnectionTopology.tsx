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
const PHONE_W = 24;
const PHONE_H = 38;
const HUB_NAME_GAP = 14;
const HUB_NAME_H = 18;
const HUB_PROTOCOL_H = 16;
const HUB_TEXT_W = 180;
const HUB_TEXT_BOTTOM = HUB_NAME_GAP + HUB_NAME_H + HUB_PROTOCOL_H / 2;
const RELAY_LABEL_OUTER = 32;
const RELAY_LABEL_GAP = 6;
const RELAY_LINE_H = 11 * 1.3;

function relayReachTowardHub(m: TopologyLayout['m'], hub: Point, relay: Point, below: boolean, hasRouteLine: boolean): number {
  const dx = Math.abs(hub.x - relay.x);
  const edge = below ? relay.y + m.relayR + RELAY_LABEL_GAP : relay.y - m.relayR - RELAY_LABEL_GAP;
  if (below ? hub.y > edge : hub.y < edge) return Math.max(0, Math.floor((m.relayR + 3 + dx - m.ring) / 2 - 8));
  const nameEdge = below || !hasRouteLine ? edge : edge - RELAY_LINE_H;
  const dy = Math.abs(hub.y - nameEdge);
  const chord = dy < m.ring ? Math.sqrt(m.ring * m.ring - dy * dy) : 0;
  return Math.max(0, Math.floor(dx - chord - 4));
}
const LIVE_STYLE = {
  ['--rcv2-ok' as string]: 'var(--status-success)',
  ['--rcv2-live' as string]: 'var(--status-info)',
  ['--rcv2-error' as string]: 'var(--error-fg)',
} as CSSProperties;

export interface RemoteConnectionTopologyProps {
  model: TopologyModel;
  linkStatus: DeviceLinkLinkStatus;
  issue?: string | null;
  standby?: boolean;
  onToggleOffline: () => void;
  onDelete?: (node: TopologyNode, restoreFocus: () => HTMLElement | null) => void;
  onRemoteDesktop: (node: TopologyNode) => void;
  focusDeviceId?: string | null;
  focusRequestKey?: string | null;
  ready?: boolean;
  switches?: ReadonlyMap<string, RemoteSwitchEntry>;
  onSwitch?: (node: TopologyNode, target: RemoteSwitchTarget) => void;
  onPathPreferenceChange?: (node: TopologyNode, preference: DeviceLinkPeerPathPreference) => Promise<boolean | void> | void;
  onUpdate?: (target: PeerUpdateConfirmTarget) => void;
}

const SETTLE_MS = 600;
const SETTLE_MAX_MS = 2_000;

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

const LINE_TRANSITION =
  'stroke var(--motion-enter) linear, stroke-opacity var(--motion-enter) linear, stroke-width var(--motion-enter) linear';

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
const pillShape = (stacked: boolean) => (stacked ? cn(STACKED_PILL_LAYOUT, 'rounded') : cn(INLINE_PILL_PADDING, 'rounded-full'));
const INLINE_PILL_SAMPLE_RTT_MS = 9_999;
const TRUNK_PILL_SAMPLE_RTT_MS = 999;
const STACKED_PILL_MIN_W = 52;
const PILL_COLUMN_GAP = 4;
const PILL_MAX_SHIFT = LINK_LABEL_TILE_GAP - 2;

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

function pillColumns(layout: TopologyLayout, inlinePillWidth: number) {
  const { m } = layout;
  const relaySide = layout.groups.find((group) => group.relay)?.side;
  const labelReach = m.tile - m.half - LINK_LABEL_TILE_GAP - PILL_COLUMN_GAP;
  const hubPillRoom = labelReach - HUB_TEXT_W / 2;
  const relayPillRoom = Math.min(hubPillRoom, labelReach - m.relay - RELAY_LABEL_OUTER);
  const narrowestPillRoom = relaySide === undefined ? hubPillRoom : relayPillRoom;
  const stackPills = Math.min(PILL_W, narrowestPillRoom + PILL_MAX_SHIFT) < inlinePillWidth;
  return { relaySide, hubPillRoom, relayPillRoom, stackPills, minPillWidth: stackPills ? STACKED_PILL_MIN_W : inlinePillWidth };
}

function clearsHubText(layout: TopologyLayout, at: Point, width: number, height: number, nameWidth: number, protocolWidth: number): boolean {
  const { hub, m } = layout;
  const nameY = hub.y + m.ring + HUB_NAME_GAP;
  const overlaps = (y: number, textWidth: number, textHeight: number) => textWidth > 0
    && Math.abs(at.x - hub.x) < (textWidth + width) / 2 + 2
    && Math.abs(at.y - y) < (textHeight + height) / 2 + 2;
  return !overlaps(nameY, nameWidth, HUB_NAME_H) && !overlaps(nameY + HUB_NAME_H, protocolWidth, HUB_PROTOCOL_H);
}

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
  const animate = !reduced && settled;
  const relayRtt = model.relay.rttMs === null ? null : formatRtt(model.relay.rttMs, t);
  const trunkSampleRtt = formatRtt(Math.max(TRUNK_PILL_SAMPLE_RTT_MS, model.relay.rttMs ?? 0), t);
  const relayPathParts = [relayTransportLabel(model.relay, t), relayRtt].filter((part): part is string => Boolean(part));
  const relayPath = relayPathParts.join(' · ');
  const inlinePillWidth = Math.ceil(measuredInlinePillWidth) || PILL_W;
  const plainLayout = layoutTopology(model.groups, width, model.dense);
  const plainPills = pillColumns(plainLayout, inlinePillWidth);
  let picked: { layout: TopologyLayout; columns: ReturnType<typeof pillColumns>; trunk?: { at: Point; maxWidth: number; stacked: boolean } } = {
    layout: plainLayout, columns: plainPills,
  };
  const relayGroup = model.groups.find((group) => (group.viaRelay ?? group.key === 'relay'));
  const fanGive = plainPills.stackPills ? undefined : plainPills.relayPillRoom + PILL_MAX_SHIFT - inlinePillWidth;
  for (const [stacked, labelW] of [[false, measuredTrunkPillWidth], [true, measuredStackedTrunkPillWidth]] as const) {
    if (!relayGroup || !relayPath || labelW <= 0) continue;
    const maxWidth = Math.ceil(labelW);
    const trunkLayout = layoutTopology(model.groups, width, model.dense, { trunkLabelW: maxWidth, fanGive });
    if (!trunkLayout.trunkLabel) continue;
    const columns = pillColumns(trunkLayout, inlinePillWidth);
    if (stacked ? columns.stackPills && !plainPills.stackPills : columns.stackPills) continue;
    const { toRelay } = groupLines(trunkLayout, relayGroup);
    if (!toRelay) continue;
    const height = stacked ? STACKED_PILL_H : PILL_H;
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
  const focusId = hoverId ?? openId;
  const setCardOpen = (id: string) => (open: boolean) => setOpenId((cur) => (open ? id : cur === id ? null : cur));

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
            transform: `translate3d(${Math.round(g.relay.x)}px, ${Math.round(labelBelow ? g.relay.y + m.relayR + RELAY_LABEL_GAP : g.relay.y - m.relayR - RELAY_LABEL_GAP)}px, 0) translate(clamp(${-leftRoom}px, -50%, calc(${rightRoom}px - 100%)), ${labelBelow ? '0' : '-100%'})`,
            transition: animate ? 'transform var(--motion-base) var(--motion-ease-move)' : undefined,
          }}
          aria-hidden
        >
          <span className="line-clamp-2 max-w-full break-words rounded bg-[var(--settings-theme-card-bg)] px-1">{model.relay.name}</span>
          {model.relay.protocol && relayProtocol ? (
            <span className="flex max-w-full rounded bg-[var(--settings-theme-card-bg)] px-1">
              <ProtocolMark kind={model.relay.protocol} label={relayProtocol} className="text-11 leading-[1.3] text-[var(--text-tertiary)]" />
            </span>
          ) : null}
          {relayPath && !pathOnTrunk ? (
            <span
              className={cn(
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
        <span ref={hubNameRef} className="max-w-full truncate rounded bg-[var(--settings-theme-card-bg)] px-1.5 text-12 font-medium leading-[1.5] text-[var(--text-primary)]">
          {selfName}
        </span>
      </div>
      {selfProtocol && selfProtocolLabel ? (
        <div
          className="pointer-events-none flex items-center justify-center"
          style={placed(hub.x, hub.y + m.ring + HUB_NAME_GAP + HUB_NAME_H, HUB_TEXT_W, HUB_PROTOCOL_H, animate)}
          aria-hidden
        >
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

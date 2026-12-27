import { useLayoutEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatRtt } from '@/features/remote-connection-v2/topologyPresentation';
import { cn } from '@/lib/utils';
import { DeviceIcon } from '../DeviceIcon';
import {
  GRAPH_LEAF_HEIGHT,
  GRAPH_MIN_BOXES,
  GRAPH_PADDING,
  GRAPH_RELAY_GAP,
  GRAPH_WIDTH,
  layoutGraph,
  relayGapIndex,
  type GraphLeaf,
} from './graphLayout';
import { DeviceGlyph, FOCUS_RING } from './parts';
import { useStatus } from './statusContext';

const NODE =
  'absolute flex -translate-y-1/2 items-center gap-2 whitespace-nowrap rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] py-1.5 pl-2.5 pr-3 text-13 font-medium text-[var(--text-primary)]';

function useBoxWidth(minimum: number): [number, (box: HTMLElement | null) => void] {
  const [box, setBox] = useState<HTMLElement | null>(null);
  const [width, setWidth] = useState(minimum);
  useLayoutEffect(() => {
    if (!box || typeof ResizeObserver === 'undefined') return;
    const measure = () => {
      if (box.offsetWidth > 0) setWidth(box.offsetWidth);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);
  return [width, setBox];
}

function Leaf({ leaf, afterGap }: { leaf: GraphLeaf; afterGap: boolean }) {
  const { t } = useTranslation();
  const { actions: go } = useStatus();
  const { device, kind } = leaf;
  const { node, problem } = device;
  const linked = kind === 'direct' || kind === 'relay';
  const rttMs = node?.rttMs ?? null;
  const value = problem
    ? t(`statusDevices.network.graph.${problem}`)
    : linked
      ? rttMs === null ? '' : formatRtt(rttMs, t)
      : t(`statusDevices.network.graph.${node?.status === 'connecting' ? 'connecting' : 'unlinked'}`);
  return (
    <li style={afterGap ? { marginTop: GRAPH_RELAY_GAP } : undefined}>
      <button
        type="button"
        onClick={() => go.select('devices', device.id)}
        style={{ height: GRAPH_LEAF_HEIGHT }}
        className={cn(
          'flex w-full items-center gap-2.5 rounded-lg px-2 text-left text-13 transition-colors hover:bg-[var(--surface-hover)]',
          FOCUS_RING,
        )}
      >
        <DeviceGlyph device={device} size={16} />
        <span className="min-w-0 flex-1 truncate text-[var(--text-primary)]" title={device.actionName}>
          {device.actionName}
        </span>
        {linked ? (
          <span className="status-devices-graph-kind text-12 text-[var(--text-tertiary)]">
            {t(kind === 'direct' ? 'settings.remoteControl.v2.path.direct' : 'statusDevices.link.viaRelay')}
          </span>
        ) : null}
        <span
          className={cn(
            'shrink-0 text-12 tabular-nums',
            kind === 'broken' ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
          )}
        >
          {value}
        </span>
      </button>
    </li>
  );
}

export function ConnectionGraph({ leaves }: { leaves: readonly GraphLeaf[] }) {
  const { t } = useTranslation();
  const { self, peerLinks } = useStatus();
  const [root, setRootBox] = useBoxWidth(GRAPH_MIN_BOXES.root);
  const [relay, setRelayBox] = useBoxWidth(GRAPH_MIN_BOXES.relay);
  const { height, rootY, relayX, relayY, wires } = layoutGraph(leaves, { root, relay });
  const gapIndex = relayGapIndex(leaves);
  const relayDown = leaves.some(({ kind }) => kind === 'cut');
  const { relayRttMs } = peerLinks;
  const relayText = relayDown
    ? t('statusDevices.network.graph.unresponsive')
    : relayRttMs === null ? null : formatRtt(relayRttMs, t);
  const { device } = self;
  return (
    <div className="mt-1 flex">
      <div aria-hidden className="status-devices-wires relative shrink-0" style={{ width: GRAPH_WIDTH, height }}>
        <svg width={GRAPH_WIDTH} height={height} className="absolute inset-0">
          {wires.map(({ d, kind }) => (
            <path key={d} d={d} data-kind={kind} className="status-devices-wire" />
          ))}
        </svg>
        <span ref={setRootBox} className={cn(NODE, 'left-0')} style={{ top: rootY, minWidth: GRAPH_MIN_BOXES.root }}>
          <DeviceIcon
            deviceId={device?.deviceId}
            platform={device?.platform ?? null}
            isMobile={false}
            modelLabel={device?.deviceInfo?.modelLabel}
            osVersion={device?.deviceInfo?.osVersion}
            name={self.name}
            app={device?.app}
            size={18}
          />
          {t('settings.devices.thisDevice')}
        </span>
        {relayY !== null ? (
          <span
            ref={setRelayBox}
            className={NODE}
            style={{ top: relayY, left: relayX, minWidth: GRAPH_MIN_BOXES.relay }}
          >
            <span>
              <span className="block">{t('statusDevices.network.relay')}</span>
              {relayText ? (
                <span
                  className={cn(
                    'block text-11 font-normal leading-[1.273] tabular-nums',
                    relayDown ? 'text-[var(--error-fg)]' : 'text-[var(--text-secondary)]',
                  )}
                >
                  {relayText}
                </span>
              ) : null}
            </span>
          </span>
        ) : null}
      </div>
      <ul className="min-w-0 flex-1" style={{ paddingBlock: GRAPH_PADDING }}>
        {leaves.map((leaf, index) => (
          <Leaf key={leaf.device.id} leaf={leaf} afterGap={index === gapIndex} />
        ))}
      </ul>
    </div>
  );
}

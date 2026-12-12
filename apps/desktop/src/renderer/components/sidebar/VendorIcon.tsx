import { ANTIGRAVITY_MARK_DATA_URL } from '@cindy/maker-shared/branding';
import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { cn } from '@/lib/utils';
import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { RemoteSignalOverlay } from '@/components/icons/RemoteSourceMark';
import { Puzzle } from 'lucide-react';
import { usePluginIconSilhouette } from '@/components/icons/pluginIconSilhouette';
import { isPluginEngineKind } from '../../../shared/pluginEngines';

export type VendorIconKind = 'cc' | 'codex' | 'pi';

export type EngineIconKind = VendorIconKind | 'acp';

const REMOTE_SIGNAL_ANCHOR: Record<EngineIconKind, { x: number; y: number }> = {
  cc: { x: 0.95, y: 0.13 },
  codex: { x: 0.9, y: 0.1 },
  pi: { x: 0.83, y: 0.36 },
  acp: { x: 0.9, y: 0.12 },
};

export function agentKindToVendor(kind: string | null | undefined): VendorIconKind {
  return kind === 'codex' ? 'codex' : kind === 'pi' ? 'pi' : 'cc';
}

export function engineIconKindOf(kind: string | null | undefined): EngineIconKind {
  return isPluginEngineKind(kind) ? 'acp' : agentKindToVendor(kind);
}

interface VendorIconProps {
  vendor: EngineIconKind;
  size?: number;
  running?: boolean;
  className?: string;
  colorClassName?: string;
  remote?: boolean;
  title?: string;
  accessibleName?: string;
  iconDataUrl?: string;
}

function PluginIdentityMark({
  iconDataUrl,
  size,
  running,
}: {
  iconDataUrl: string;
  size: number;
  running: boolean;
}) {
  const silhouette = usePluginIconSilhouette(iconDataUrl);
  if (running) {
    return (
      <img
        src={iconDataUrl}
        alt=""
        aria-hidden
        draggable={false}
        width={size}
        height={size}
        data-plugin-icon="original"
        style={{ width: size, height: size }}
        className="shrink-0 object-contain"
      />
    );
  }
  if (silhouette) {
    const mask = `url("${iconDataUrl}")`;
    return (
      <span
        aria-hidden
        data-plugin-icon="silhouette"
        className="inline-block shrink-0"
        style={{
          width: size,
          height: size,
          backgroundColor: 'currentColor',
          WebkitMaskImage: mask,
          maskImage: mask,
          WebkitMaskSize: 'contain',
          maskSize: 'contain',
          WebkitMaskRepeat: 'no-repeat',
          maskRepeat: 'no-repeat',
          WebkitMaskPosition: 'center',
          maskPosition: 'center',
        }}
      />
    );
  }
  return (
    <img
      src={iconDataUrl}
      alt=""
      aria-hidden
      draggable={false}
      width={size}
      height={size}
      data-plugin-icon="greyscale"
      style={{ width: size, height: size }}
      className="shrink-0 object-contain opacity-80 grayscale"
    />
  );
}

export function VendorIcon({
  vendor,
  size = 12,
  running = false,
  className,
  colorClassName,
  remote = false,
  title,
  accessibleName,
  iconDataUrl,
}: VendorIconProps) {
  const anchor = REMOTE_SIGNAL_ANCHOR[vendor];
  const wrapperClassName = cn(
    'inline-flex shrink-0',
    remote && 'relative',
    running && 'session-status-breathing',
    running ? 'text-[var(--warning-accent)]' : (colorClassName ?? 'text-[hsl(var(--sidebar-muted))]'),
    className,
  );

  return (
    <span className={wrapperClassName} title={title ?? accessibleName}
      role={accessibleName ? 'img' : undefined} aria-label={accessibleName}>
      {vendor === 'acp' ? (
        iconDataUrl === ANTIGRAVITY_MARK_DATA_URL ? (
          <PluginEngineIcon size={size} iconDataUrl={iconDataUrl} />
        ) : iconDataUrl ? (
          <PluginIdentityMark iconDataUrl={iconDataUrl} size={size} running={running} />
        ) : (
          <Puzzle size={size} aria-hidden strokeWidth={1.75} />
        )
      ) : vendor === 'codex' ? (
        <CodexMark size={size} />
      ) : vendor === 'pi' ? (
        <span
          aria-hidden
          style={{ fontSize: size * 0.86, lineHeight: `${size}px`, width: size, height: size }}
          className="inline-flex items-center justify-center font-semibold"
        >
          π
        </span>
      ) : (
        <ClaudeMark size={size} />
      )}
      {remote && <RemoteSignalOverlay markSize={size} anchorX={anchor.x} anchorY={anchor.y} />}
    </span>
  );
}

import type { RemoteDesktopCapabilities } from '@cindy/device-link';

export type Size = { width: number; height: number };

export function supportsWindowDisplay(caps?: RemoteDesktopCapabilities | null): boolean {
  return caps?.viewerDisplay === true && caps.viewerDisplayRestore === true;
}

export function windowDisplaySize(width: number, height: number): Size | null {
  if (![width, height].every((value) => Number.isFinite(value) && value > 0)) return null;
  const scale = Math.min(
    2560 / Math.max(width, height),
    Math.max(1, 320 / Math.min(width, height)),
  );
  const edge = (value: number) => Math.max(320, Math.round(value * scale));
  return { width: edge(width), height: edge(height) };
}

const GENERIC_DISPLAY_LABEL =
  /^(?:display|screen|monitor|显示器|显示屏|顯示器|ディスプレイ|디스플레이|bildschirm|pantalla|écran|tela|ecrã)\s*#?\d+$/i;

function stripDuplicateDisplaySuffix(
  displays: readonly { name?: string }[],
  rawName: string,
): string {
  const match = /^(.*)\s+\((\d+)\)$/.exec(rawName);
  if (!match) return rawName;
  const candidate = match[1]?.trim() ?? '';
  if (!candidate) return rawName;
  const matchingCount = displays.filter((item) => {
    const trimmed = item.name?.trim() ?? '';
    if (trimmed === candidate) return true;
    const other = /^(.*)\s+\(\d+\)$/.exec(trimmed);
    return (other?.[1]?.trim() ?? '') === candidate;
  }).length;
  return matchingCount > 1 ? candidate : rawName;
}

export function formatRemoteDisplayLabel(
  displays: readonly { id: string; name?: string }[],
  index: number,
  translate: (
    key: 'remoteDesktop.displayNumber' | 'remoteDesktop.displayNamed',
    params: { number: number; name?: string },
  ) => string,
): string {
  const number = index + 1;
  const rawName = displays[index]?.name?.trim() ?? '';
  const cleanedName = stripDuplicateDisplaySuffix(displays, rawName);
  const numbered = translate('remoteDesktop.displayNumber', { number });
  if (
    !cleanedName ||
    cleanedName.toLowerCase() === numbered.toLowerCase() ||
    GENERIC_DISPLAY_LABEL.test(cleanedName)
  ) {
    return numbered;
  }
  return translate('remoteDesktop.displayNamed', { number, name: cleanedName });
}

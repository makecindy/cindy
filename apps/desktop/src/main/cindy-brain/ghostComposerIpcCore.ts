import { createHash } from 'node:crypto';
import type { InstalledGhost } from '../../shared/ghost.js';
import {
  COMPOSER_ICON_REF_RE,
  GHOST_COMPOSER_LIST_CHANNEL,
  MAX_COMPOSER_KNOWN_ICONS,
  projectGhostComposerEntries,
  type GhostComposerEntry,
  type GhostComposerOrderHints,
} from '../../shared/ghostComposer.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export const MAX_REMOTE_COMPOSER_CATALOG_BYTES = 1024 * 1024;

export function composerIconRef(iconDataUrl: string): string {
  return createHash('sha256').update(iconDataUrl).digest('hex').slice(0, 32);
}

interface RemoteIconOptions {
  known: ReadonlySet<string>;
  omitIcons: boolean;
}

function parseRemoteIconOptions(value: unknown): RemoteIconOptions | null {
  if (value === undefined) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throwIpcError('INVALID_PARAMS', 'Invalid plugin catalog options');
  }
  const { iconRefs, knownIcons, omitIcons } = value as Record<string, unknown>;
  if (iconRefs !== 1) throwIpcError('INVALID_PARAMS', 'Invalid plugin catalog options');
  if (omitIcons !== undefined && typeof omitIcons !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'Invalid plugin catalog options');
  }
  if (knownIcons === undefined) return { known: new Set(), omitIcons: omitIcons === true };
  if (
    !Array.isArray(knownIcons) ||
    knownIcons.length > MAX_COMPOSER_KNOWN_ICONS ||
    !knownIcons.every((ref) => typeof ref === 'string' && COMPOSER_ICON_REF_RE.test(ref))
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid plugin catalog options');
  }
  return { known: new Set(knownIcons as string[]), omitIcons: omitIcons === true };
}

function boundRemoteCatalog(
  entries: GhostComposerEntry[],
  iconOptions: RemoteIconOptions | null,
): GhostComposerEntry[] {
  const iconRefs = iconOptions
    ? entries.map((entry) => (entry.iconDataUrl ? composerIconRef(entry.iconDataUrl) : undefined))
    : [];
  const result = entries.map<GhostComposerEntry>(
    ({ manifest: { tools: _tools, ...manifest }, iconDataUrl: _icon, ...entry }, index) => ({
      ...entry,
      manifest,
      ...(iconRefs[index] ? { iconRef: iconRefs[index] } : {}),
    }),
  );
  let bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  if (bytes > MAX_REMOTE_COMPOSER_CATALOG_BYTES) {
    throwIpcError('PRECONDITION_FAILED', 'Plugin catalog metadata exceeds the response size limit');
  }

  for (const field of ['tools', 'iconDataUrl'] as const) {
    entries.forEach((entry, index) => {
      const value = field === 'tools' ? entry.manifest.tools : entry.iconDataUrl;
      if (value === undefined) return;
      if (field === 'iconDataUrl' && (iconOptions?.omitIcons || iconOptions?.known.has(iconRefs[index]!))) return;
      const addedBytes = Buffer.byteLength(JSON.stringify({ [field]: value }), 'utf8') - 1;
      if (bytes + addedBytes > MAX_REMOTE_COMPOSER_CATALOG_BYTES) return;
      if (field === 'tools') result[index].manifest.tools = entry.manifest.tools;
      else result[index].iconDataUrl = entry.iconDataUrl;
      bytes += addedBytes;
    });
  }
  return result;
}

function assertWorkingDirParam(workingDir: unknown): string | undefined {
  if (
    workingDir !== undefined &&
    (typeof workingDir !== 'string' || workingDir.length > 32_768 || workingDir.includes('\0'))
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid working directory');
  }
  return workingDir;
}

export function prepareRemoteGhostComposerListRequest(workingDir?: unknown, options?: unknown): {
  workingDir?: string;
  iconOptions: RemoteIconOptions | null;
} {
  const context = getDeviceLinkInvokeContext();
  if (!context || context.channel !== GHOST_COMPOSER_LIST_CHANNEL || context.sharedTask) {
    throwIpcError('PERMISSION_DENIED', 'Plugin catalog requires a same-account controller');
  }
  return {
    workingDir: assertWorkingDirParam(workingDir),
    iconOptions: parseRemoteIconOptions(options),
  };
}

export function finishRemoteGhostComposerList(
  ghosts: InstalledGhost[],
  request: { workingDir?: string; iconOptions: RemoteIconOptions | null },
  disabledIds: (workingDir: string) => string[],
  order?: GhostComposerOrderHints,
): GhostComposerEntry[] {
  const entries = projectGhostComposerEntries(
    ghosts,
    typeof request.workingDir === 'string' && request.workingDir.trim()
      ? disabledIds(request.workingDir)
      : [],
    order,
  );
  return boundRemoteCatalog(entries, request.iconOptions);
}

export function createGhostComposerListHandlerCore(deps: {
  list: () => InstalledGhost[];
  disabledIds: (workingDir: string) => string[];
  order?: (ghosts: readonly InstalledGhost[]) => GhostComposerOrderHints;
  assertTrustedLocalEvent: (event: unknown) => void;
}) {
  return (event: unknown, workingDir?: unknown, options?: unknown): GhostComposerEntry[] => {
    const context = getDeviceLinkInvokeContext();
    if (context) {
      if (context.channel !== GHOST_COMPOSER_LIST_CHANNEL || context.sharedTask) {
        throwIpcError('PERMISSION_DENIED', 'Plugin catalog requires a same-account controller');
      }
    } else {
      deps.assertTrustedLocalEvent(event);
    }
    const validWorkingDir = assertWorkingDirParam(workingDir);
    const iconOptions = context ? parseRemoteIconOptions(options) : null;
    const ghosts = deps.list();
    const entries = projectGhostComposerEntries(
      ghosts,
      typeof validWorkingDir === 'string' && validWorkingDir.trim()
        ? deps.disabledIds(validWorkingDir)
        : [],
      deps.order?.(ghosts),
    );
    return context ? boundRemoteCatalog(entries, iconOptions) : entries;
  };
}

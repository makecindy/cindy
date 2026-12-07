import { createHash } from 'node:crypto';
import type { InstalledGhost } from '../../shared/ghost.js';
import {
  COMPOSER_ICON_REF_RE,
  GHOST_COMPOSER_LIST_CHANNEL,
  MAX_COMPOSER_KNOWN_ICONS,
  projectGhostComposerEntries,
  type GhostComposerEntry,
} from '../../shared/ghostComposer.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { throwIpcError } from '../utils/ipcValidate.js';

// Leave room for the invoke envelope below the transport's 4 MiB message limit.
export const MAX_REMOTE_COMPOSER_CATALOG_BYTES = 1024 * 1024;

/** Content tag of one icon; the controller caches icons by it across reads. */
export function composerIconRef(iconDataUrl: string): string {
  return createHash('sha256').update(iconDataUrl).digest('hex').slice(0, 32);
}

interface RemoteIconOptions {
  /** Icon tags the controller already holds; their icons are omitted. */
  known: ReadonlySet<string>;
  /** Skip all inline iconDataUrl bytes (e.g. send-time command expansion). */
  omitIcons: boolean;
}

/**
 * The optional second argument is new: old controllers never send it and keep receiving
 * every icon inline. A malformed value is rejected rather than read as "no icons known".
 */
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

  // Keep every menu entry. Optional schemas and icons fall back to discovery and
  // the generic icon when they do not fit; never truncate a tool declaration.
  // Icons the controller already holds are not sent again.
  for (const field of ['tools', 'iconDataUrl'] as const) {
    entries.forEach((entry, index) => {
      const value = field === 'tools' ? entry.manifest.tools : entry.iconDataUrl;
      if (value === undefined) return;
      if (field === 'iconDataUrl' && (iconOptions?.omitIcons || iconOptions?.known.has(iconRefs[index]!))) return;
      // Both destination objects already have fields, so account for the comma
      // plus the JSON-escaped key/value, measured in UTF-8 bytes.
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

/** Validate remote Device Link caller and arguments before async plugin listing on Node Host. */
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

/** Project and bound an already-fetched plugin list for a validated Device Link request. */
export function finishRemoteGhostComposerList(
  ghosts: InstalledGhost[],
  request: { workingDir?: string; iconOptions: RemoteIconOptions | null },
  disabledIds: (workingDir: string) => string[],
): GhostComposerEntry[] {
  const entries = projectGhostComposerEntries(
    ghosts,
    typeof request.workingDir === 'string' && request.workingDir.trim()
      ? disabledIds(request.workingDir)
      : [],
  );
  return boundRemoteCatalog(entries, request.iconOptions);
}

/** Read-only projection for same-account controllers and trusted local UI. */
export function createGhostComposerListHandlerCore(deps: {
  list: () => InstalledGhost[];
  disabledIds: (workingDir: string) => string[];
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
    const entries = projectGhostComposerEntries(
      deps.list(),
      typeof validWorkingDir === 'string' && validWorkingDir.trim()
        ? deps.disabledIds(validWorkingDir)
        : [],
    );
    return context ? boundRemoteCatalog(entries, iconOptions) : entries;
  };
}

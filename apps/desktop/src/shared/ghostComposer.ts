import { z } from 'zod';
import type { InstalledGhost } from './ghost';
import { installedGhostStoragePart } from './pluginIdentity';

export const GHOST_COMPOSER_LIST_CHANNEL = 'ghosts:composer-list';

export const COMPOSER_ICON_REF_RE = /^[0-9a-f]{32}$/;
export const MAX_COMPOSER_KNOWN_ICONS = 512;

const ghostComposerEntrySchema = z.object({
  manifest: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    command: z.string().min(1).max(32).regex(/^\S+$/u).optional(),
    tools: z
      .array(
        z.object({
          name: z.string(),
          description: z.string(),
          parameters: z.record(z.string(), z.unknown()).optional(),
        }),
      )
      .optional(),
  }),
  enabled: z.boolean(),
  namespace: z.string().min(1).nullable().optional(),
  instanceKey: z.string().min(1).max(167).optional(),
  hasSkill: z.boolean().optional(),
  iconDataUrl: z.string().optional(),
  iconRef: z.string().regex(COMPOSER_ICON_REF_RE).optional(),
});

export interface GhostComposerListOptions {
  iconRefs: 1;
  knownIcons?: string[];
  omitIcons?: boolean;
}

export const ghostComposerListSchema = z.array(ghostComposerEntrySchema);
export type GhostComposerEntry = z.infer<typeof ghostComposerEntrySchema>;

export type GhostCommandSource = Pick<GhostComposerEntry, 'manifest' | 'enabled' | 'iconDataUrl' | 'namespace' | 'instanceKey'>;

export interface GhostComposerOrderHints {
  recentIds?: readonly string[];
  updatedAtById?: Readonly<Record<string, number>> | ReadonlyMap<string, number>;
}

function readTimestampHint(
  updatedAtById: GhostComposerOrderHints['updatedAtById'],
  id: string,
): number {
  if (!updatedAtById) return 0;
  const raw = updatedAtById instanceof Map
    ? updatedAtById.get(id)
    : (updatedAtById as Readonly<Record<string, number>>)[id];
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0;
}

export function sortGhostComposerEntries<
  T extends Pick<GhostComposerEntry, 'manifest' | 'namespace' | 'instanceKey'>,
>(
  entries: readonly T[],
  order?: GhostComposerOrderHints,
): T[] {
  if (!order) return entries.slice();
  const recentIndex = new Map((order.recentIds ?? []).map((id, index) => [id, index]));
  return entries
    .map((entry, index) => ({
      entry,
      index,
      id: installedGhostStoragePart(entry),
    }))
    .sort((a, b) => {
      const aRecent = recentIndex.get(a.id);
      const bRecent = recentIndex.get(b.id);
      if (aRecent !== undefined || bRecent !== undefined) {
        if (aRecent === undefined) return 1;
        if (bRecent === undefined) return -1;
        if (aRecent !== bRecent) return aRecent - bRecent;
      }
      const aUpdated = readTimestampHint(order.updatedAtById, a.id);
      const bUpdated = readTimestampHint(order.updatedAtById, b.id);
      if (aUpdated !== bUpdated) return bUpdated - aUpdated;
      return a.index - b.index;
    })
    .map(({ entry }) => entry);
}

export function projectGhostComposerEntries(
  ghosts: readonly InstalledGhost[],
  disabledIds: readonly string[] = [],
  order?: GhostComposerOrderHints,
): GhostComposerEntry[] {
  const disabled = new Set(disabledIds);
  const projected = ghosts
    .filter(
      (ghost) =>
        !ghost.retirement &&
        (ghost.manifest.id !== 'cindy-mivo' ||
          !ghosts.some((item) => item.manifest.id === 'xd-mivo')),
    )
    .map((ghost) => {
      const { manifest, enabled, iconDataUrl, namespace } = ghost;
      const instanceKey = installedGhostStoragePart(ghost);
      return {
        manifest: {
          id: manifest.id,
          name: manifest.name,
          ...(manifest.command ? { command: manifest.command } : {}),
          ...(manifest.tools
            ? {
                tools: manifest.tools.map(({ name, description, parameters }) => ({
                  name,
                  description,
                  ...(parameters ? { parameters } : {}),
                })),
              }
            : {}),
        },
        enabled: enabled && !disabled.has(instanceKey),
        instanceKey,
        hasSkill: !!manifest.skill,
        ...(namespace !== undefined ? { namespace } : {}),
        ...(iconDataUrl ? { iconDataUrl } : {}),
      };
    });
  return order ? sortGhostComposerEntries(projected, order) : projected;
}

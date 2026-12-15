import { z } from 'zod';
import { getApprovedGhostHostUi, type InstalledGhost } from './ghost';
import { installedGhostStoragePart } from './pluginIdentity';

export const GHOST_COMPOSER_LIST_CHANNEL = 'ghosts:composer-list';

export const COMPOSER_ICON_REF_RE = /^[0-9a-f]{32}$/;
export const MAX_COMPOSER_KNOWN_ICONS = 512;
const MAX_TASK_UI_ARGUMENTS_BYTES = 4096;

const ghostComposerTaskUiViewSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  readyWhen: z.literal('document-load').optional(),
});

const ghostComposerTaskUiContributionSchema = z.object({
  id: z.string().min(1).max(64),
  title: z.string().min(1).max(200),
  position: z.enum(['session.header', 'message.menu']),
  view: z.string().min(1).max(64),
  arguments: z.record(z.string(), z.unknown()).optional(),
  roles: z.array(z.enum(['user', 'assistant'])).min(1).max(2).optional(),
});

export const ghostComposerTaskUiSchema = z.object({
  views: z.array(ghostComposerTaskUiViewSchema).max(32),
  contributions: z.array(ghostComposerTaskUiContributionSchema).max(64),
});
export type GhostComposerTaskUi = z.infer<typeof ghostComposerTaskUiSchema>;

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
  taskUi: ghostComposerTaskUiSchema.optional(),
});

export interface GhostComposerListOptions {
  iconRefs: 1;
  knownIcons?: string[];
  omitIcons?: boolean;
}

export const ghostComposerListSchema = z.array(ghostComposerEntrySchema);
export type GhostComposerEntry = z.infer<typeof ghostComposerEntrySchema>;

export type GhostCommandSource = Pick<GhostComposerEntry, 'manifest' | 'enabled' | 'iconDataUrl' | 'namespace' | 'instanceKey'>;

function boundedContributionArguments(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized.length > MAX_TASK_UI_ARGUMENTS_BYTES) return undefined;
    return JSON.parse(serialized) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function projectTaskUi(ghost: InstalledGhost, isEnabled: boolean): GhostComposerTaskUi | undefined {
  if (!isEnabled) return undefined;
  const host = getApprovedGhostHostUi(ghost);
  if (!host?.views?.length) return undefined;
  const views = host.views
    .filter((view) => view.scope === 'task' && view.id !== host.composerPet?.view)
    .slice(0, 32)
    .map((view) => ({
      id: view.id,
      title: view.title,
      ...(view.readyWhen === 'document-load' ? { readyWhen: 'document-load' as const } : {}),
    }));
  if (!views.length) return undefined;
  const viewIds = new Set(views.map((view) => view.id));
  const contributions: GhostComposerTaskUi['contributions'] = [];
  for (const item of host.contributions ?? []) {
    if (contributions.length >= 64) break;
    if (item.position !== 'session.header' && item.position !== 'message.menu') continue;
    if (item.visible === false || item.dynamicItems === true || item.composerAction) continue;
    if (typeof item.view !== 'string' || !viewIds.has(item.view)) continue;
    if (item.position === 'message.menu' && (item.match?.tools?.length || item.match?.plugins?.length)) continue;
    const args = boundedContributionArguments(item.arguments);
    const roles = item.position === 'message.menu' && item.match?.roles?.length
      ? item.match.roles.filter((role): role is 'user' | 'assistant' => role === 'user' || role === 'assistant')
      : undefined;
    contributions.push({
      id: item.id,
      title: item.title,
      position: item.position,
      view: item.view,
      ...(args ? { arguments: args } : {}),
      ...(roles?.length ? { roles } : {}),
    });
  }
  return { views, contributions };
}

export function projectGhostComposerEntries(
  ghosts: readonly InstalledGhost[],
  disabledIds: readonly string[] = [],
): GhostComposerEntry[] {
  const disabled = new Set(disabledIds);
  return ghosts
    .filter(
      (ghost) =>
        !ghost.retirement &&
        (ghost.manifest.id !== 'cindy-mivo' ||
          !ghosts.some((item) => item.manifest.id === 'xd-mivo')),
    )
    .map((ghost) => {
      const { manifest, enabled, iconDataUrl, namespace } = ghost;
      const instanceKey = installedGhostStoragePart(ghost);
      const isEnabled = enabled && !disabled.has(instanceKey);
      const taskUi = projectTaskUi(ghost, isEnabled);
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
        enabled: isEnabled,
        instanceKey,
        hasSkill: !!manifest.skill,
        ...(namespace !== undefined ? { namespace } : {}),
        ...(iconDataUrl ? { iconDataUrl } : {}),
        ...(taskUi ? { taskUi } : {}),
      };
    });
}

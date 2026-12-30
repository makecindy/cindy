import { getPluginToolUi } from '@cindy/plugin-protocol';
import {
  ghostContentKeys,
  ghostFallbackDisplayAuthor,
  ghostPermissionItems,
  type GhostInstallApproval,
  type GhostManifest,
  type GhostPermissionItem,
  type GhostTrustInfo,
  type GhostToolDecl,
  type DesktopInstalledGhost,
  type InstalledGhost,
} from '../../../../shared/ghost';
import { installedGhostStoragePart } from '../../../../shared/pluginIdentity';
import type { PluginMarketItem } from '../../../../shared/pluginMarket';
import { marketItemMatchesInstalledGhost, type PluginPresentationOrigin } from './pluginMarketPresentation';

export interface GhostPluginListItem {
  byokManagedBy?: string[];
  id: string;
  ghostId: string;
  installationLabelKey?: 'localDevelopment' | 'publicInstall' | 'organizationInstall';
  installationNamespace?: string;
  name: string;
  description: string;
  publisherKind?: PluginMarketItem['publisherKind'];
  origin?: PluginPresentationOrigin;
  organizationAdopted?: boolean;
  version: string;
  enabled: boolean;
  canUse: boolean;
  approvalState: GhostInstallApproval['state'];
  builtin: boolean;
  tabPanel: boolean;
  hasMainView: boolean;
  mainViewTitle: string | null;
  retirement?: InstalledGhost['retirement'];
  restartRequired?: true;
  oauthAuthorizationExpired?: boolean;
  oauthReauthorizationSuggested?: InstalledGhost['oauthReauthorizationSuggested'];
  installedAt?: number;
  updatedAt?: number;
  trust?: GhostTrustInfo;
  installationSource?: InstalledGhost['installationSource'];
  iconDataUrl?: string;
}

export type GhostPrimaryAction = 'panel' | 'command' | 'manage';

export function ghostPrimaryAction(
  item: Pick<GhostPluginListItem, 'tabPanel' | 'canUse'>,
): GhostPrimaryAction {
  if (item.tabPanel) return 'panel';
  if (item.canUse) return 'command';
  return 'manage';
}
export interface GhostPluginDetail extends GhostPluginListItem {
  releaseNotes?: string;
  byokBindingRequired?: true;
  trust: GhostTrustInfo;
  author: string | null;
  contents: readonly string[];
  permissions: GhostPermissionItem[];
  tools: readonly GhostToolDecl[];
  hasSettingsUi: boolean;
  hasTaskPreferences: boolean;
  hasPluginTasks: boolean;
  panelMinWidth: number | null;
  installDir: string | null;
}

export interface GhostPluginMarketPresentation {
  name: string;
  description: string;
  author: string | null;
  publisherKind?: PluginMarketItem['publisherKind'];
  iconDataUrl: string | undefined;
}

export function marketPresentationForInstalledGhost(
  ghost: Pick<InstalledGhost, 'manifest' | 'iconDataUrl'>,
  marketItem:
    | (Pick<
        PluginMarketItem,
        | 'ghostId'
        | 'installState'
        | 'version'
        | 'name'
        | 'description'
        | 'author'
        | 'installedAuthor'
        | 'icon'
        | 'sourceType'
      > &
        Pick<PluginMarketItem, 'namespace'> &
        Partial<Pick<PluginMarketItem, 'scope' | 'publisherKind'>>)
    | null
    | undefined,
): GhostPluginMarketPresentation | null {
  if (
    !marketItem ||
    !marketItemMatchesInstalledGhost(marketItem, ghost)
  ) return null;
  const publisherKind = marketItem.sourceType === 'server' && marketItem.scope === 'public'
    ? marketItem.publisherKind : undefined;
  const publicAnonymous = marketItem.sourceType === 'server' && marketItem.scope === 'public'
    && publisherKind !== 'official';
  if (marketItem.sourceType === 'server' && marketItem.installState === 'update-available'
    && marketItem.installedAuthor !== undefined) {
    return { name: ghost.manifest.name, description: ghost.manifest.description ?? '',
      iconDataUrl: ghost.iconDataUrl, author: publicAnonymous ? null : marketItem.installedAuthor, publisherKind };
  }
  if (
    marketItem.installState !== 'installed' ||
    marketItem.version !== ghost.manifest.version
  ) {
    return null;
  }
  return {
    name: marketItem.name,
    description: marketItem.description ?? '',
    author: publicAnonymous ? null : marketItem.author,
    publisherKind,
    iconDataUrl:
      (marketItem.sourceType === 'git-market' || marketItem.sourceType === 'local-market') && !marketItem.icon
        ? ghostPluginIconSource(ghost.iconDataUrl)
        : ghostPluginIconSource(marketItem.icon?.url, marketItem.icon?.sha256),
  };
}

const LEGACY_SCAFFOLD_ICON_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAYAAADDPmHLAAABEElEQVR42u3SMREAIAwAsfpFAAsKOETgtCyYgGZ4A3+J1leqbmECAEYAIABuY259HAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJgEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQAAIAAEgAASAABAAAkAACAABIAAEgAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAmASAABAAAkAACAABIAAEgAAQAAJAAAgAASAABIAAEAACQADodQCqFQAAmACAynYAQtWXyojiIUQAAAAASUVORK5CYII=';
const LEGACY_SCAFFOLD_ICON_SHA256 =
  'd4b6d2997b1472f9bdfd48a034aec12d341b5a0d541a9d19122dcb79015bf3ee';

export function isLegacyScaffoldIcon(source?: string, sha256?: string): boolean {
  return source === LEGACY_SCAFFOLD_ICON_DATA_URL || sha256 === LEGACY_SCAFFOLD_ICON_SHA256;
}

export function ghostPluginIconSource(source?: string, sha256?: string): string | undefined {
  if (isLegacyScaffoldIcon(source, sha256)) {
    return undefined;
  }
  return source;
}

export type GhostFallbackIconKind =
  'diagram' | 'media' | 'search' | 'communication' | 'code' | 'calendar' | 'generic';

export function ghostFallbackIconKind(name: string, id: string): GhostFallbackIconKind {
  const identity = `${id} ${name}`.toLocaleLowerCase();
  if (/mermaid|diagram|flow|chart|draw|绘图|流程|图表/u.test(identity)) return 'diagram';
  if (/mivo|art|image|video|media|photo|图片|图像|视频/u.test(identity)) return 'media';
  if (/search|browser|web|网页|搜索/u.test(identity)) return 'search';
  if (/feishu|lark|slack|chat|message|mail|飞书|消息/u.test(identity)) return 'communication';
  if (/github|gitlab|git|code|dev|代码/u.test(identity)) return 'code';
  if (/calendar|schedule|日历|日程/u.test(identity)) return 'calendar';
  return 'generic';
}

export function filterGhostPluginItems<T extends GhostPluginListItem>(
  items: readonly T[],
  query: string,
): T[] {
  const normalizedQuery = query.trim().toLocaleLowerCase();
  return items.filter((item) =>
    `${item.name} ${item.description} ${item.ghostId} ${item.id}`.toLocaleLowerCase().includes(normalizedQuery),
  );
}

export function sortGhostPluginItemsByRecentUse<T extends Pick<GhostPluginListItem, 'id' | 'retirement'>>(
  items: readonly T[],
  recentIds: readonly string[],
): T[] {
  const recentIndex = new Map(recentIds.map((id, index) => [id, index]));
  return items
    .map((item, stableIndex) => ({ item, stableIndex }))
    .sort((a, b) => {
      const aRecent = recentIndex.get(a.item.id);
      const bRecent = recentIndex.get(b.item.id);
      if (aRecent !== undefined || bRecent !== undefined) {
        if (aRecent === undefined) return 1;
        if (bRecent === undefined) return -1;
        if (aRecent !== bRecent) return aRecent - bRecent;
      }
      return a.stableIndex - b.stableIndex;
    })
    .map(({ item }) => item);
}

const INSTALLED_ORIGIN_ORDER: Record<string, number> = {
  local: 0,
  organization: 1,
  public: 2,
};

function validActivityTimestamp(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function latestActivityTimestamp(
  item: Partial<Pick<GhostPluginListItem, 'installedAt' | 'updatedAt'>>,
): number {
  return Math.max(validActivityTimestamp(item.updatedAt), validActivityTimestamp(item.installedAt));
}

function createInstalledNameComparator(locale?: string): (a: string, b: string) => number {
  try {
    const collator = new Intl.Collator(locale, {
      usage: 'sort',
      sensitivity: 'base',
      numeric: true,
    });
    return (a, b) => collator.compare(a, b);
  } catch {
    return (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
  }
}

export function sortInstalledForDisplay<
  T extends Pick<GhostPluginListItem, 'id'> &
    Partial<Pick<GhostPluginListItem, 'installedAt' | 'updatedAt' | 'name' | 'origin'>>,
>(
  items: readonly T[],
  options?: { locale?: string },
): T[] {
  const compareName = createInstalledNameComparator(options?.locale);
  return items
    .map((item, stableIndex) => ({
      item,
      stableIndex,
      latestAt: latestActivityTimestamp(item),
    }))
    .sort((a, b) => {
      if (a.latestAt !== b.latestAt) return b.latestAt - a.latestAt;
      const aName = (a.item.name ?? '').trim();
      const bName = (b.item.name ?? '').trim();
      if (aName !== '' || bName !== '') {
        const nameDiff = compareName(aName || a.item.id, bName || b.item.id);
        if (nameDiff !== 0) return nameDiff;
      }
      const aOrigin = a.item.origin ? (INSTALLED_ORIGIN_ORDER[a.item.origin] ?? 3) : 3;
      const bOrigin = b.item.origin ? (INSTALLED_ORIGIN_ORDER[b.item.origin] ?? 3) : 3;
      if (aOrigin !== bOrigin) return aOrigin - bOrigin;
      return a.stableIndex - b.stableIndex;
    })
    .map(({ item }) => item);
}

export function installedVisibleCount<T extends Pick<GhostPluginListItem, 'id' | 'retirement'>>(
  items: readonly T[],
  unreadAtById: ReadonlyMap<string, number>,
  cap: number,
): number {
  const unreadCount = items.reduce((count, item) => count + ((item.retirement?.unread || unreadAtById.has(item.id)) ? 1 : 0), 0);
  return Math.max(cap, unreadCount);
}

export function toGhostPluginListItem(
  ghost: DesktopInstalledGhost,
  presentation?: GhostPluginMarketPresentation | null,
): GhostPluginListItem {
  const { manifest } = ghost;
  const display = presentation ?? {
    name: manifest.name,
    description: manifest.description ?? '',
    iconDataUrl: ghost.iconDataUrl,
  };
  return {
    id: installedGhostStoragePart(ghost),
    ...(ghost.byokManagedBy ? { byokManagedBy: ghost.byokManagedBy } : {}),
    ghostId: manifest.id,
    ...(ghost.namespaceState === 'confirmed' ? {
      installationLabelKey: ghost.namespace === 'local' || ghost.publishingSource?.kind === 'local'
        ? 'localDevelopment' as const : typeof ghost.namespace === 'string'
          ? 'organizationInstall' as const : ghost.publishingSource?.kind === 'public-market'
            ? 'publicInstall' as const : undefined,
      installationNamespace: typeof ghost.namespace === 'string' ? ghost.namespace : undefined,
    } : {}),
    name: display.name,
    description: display.description,
    publisherKind: presentation?.publisherKind,
    origin: ghost.publishingSource?.kind === 'public-market' ? 'public'
      : ghost.publishingSource?.kind === 'local' || (ghost.namespaceState === 'confirmed' && ghost.namespace === 'local') ? 'local'
        : ghost.namespaceState === 'confirmed' && ghost.namespace && ghost.namespace !== 'local'
          ? 'organization' : undefined,
    ...(ghost.organizationAdopted === true && (ghost.publishingSource === undefined || ghost.publishingSource.kind === 'public-market')
      ? { organizationAdopted: true } : {}),
    version: manifest.version,
    enabled: ghost.enabled,
    canUse: Boolean(manifest.command),
    approvalState: ghost.approval.state,
    builtin: ghost.builtin === true,
    tabPanel: manifest.panel?.position === 'tab',
    hasMainView: manifest.mainView !== undefined,
    mainViewTitle: manifest.mainView ? (manifest.mainView.title ?? manifest.name) : null,
    retirement: ghost.retirement,
    restartRequired: ghost.restartRequired,
    oauthAuthorizationExpired: ghost.oauthAuthorizationExpired !== undefined,
    ...(ghost.oauthReauthorizationSuggested && ghost.oauthAuthorizationExpired === undefined
      ? { oauthReauthorizationSuggested: ghost.oauthReauthorizationSuggested } : {}),
    ...(ghost.installedAt !== undefined ? { installedAt: ghost.installedAt } : {}),
    ...(ghost.updatedAt !== undefined ? { updatedAt: ghost.updatedAt } : {}),
    installationSource: ghost.installationSource,
    trust: ghost.trust ?? {
      level: 'unverified',
      publisherSigned: false,
      publisherVerified: false,
      reviewed: false,
    },
    ...(display.iconDataUrl !== undefined ? { iconDataUrl: display.iconDataUrl } : {}),
  };
}

export function pluginDetailTools(manifest: GhostManifest): GhostToolDecl[] {
  const pageTools = getPluginToolUi(manifest)?.tools;
  return (manifest.tools ?? []).filter(tool => pageTools?.[tool.name]?.visibility?.includes('model') !== false);
}

export function toGhostPluginDetail(
  ghost: DesktopInstalledGhost,
  presentation?: GhostPluginMarketPresentation | null,
): GhostPluginDetail {
  const listItem = toGhostPluginListItem(ghost, presentation);
  const { manifest } = ghost;
  const hasPluginTasks =
    !!manifest.workspace || manifest.agent?.errand === true || manifest.agent?.tasks === true;
  return {
    ...listItem,
    trust: listItem.trust!,
    releaseNotes: manifest.releaseNotes,
    ...(ghost.byokBindingRequired ? { byokBindingRequired: true as const } : {}),
    author: listItem.origin === 'public' && listItem.publisherKind !== 'official'
      ? null : presentation ? presentation.author : ghostFallbackDisplayAuthor(ghost),
    contents: ghostContentKeys(manifest),
    permissions: [
      ...ghostPermissionItems(manifest),
      ...(ghost.deferredDownloadHosts ?? []).map(host => ({
        key: `network:download:${host}`, kind: 'network' as const, labelKey: 'downloadHost', labelArgs: { host },
        detailKey: 'downloadHostApproval',
      })),
    ],
    tools: pluginDetailTools(manifest),
    hasSettingsUi: Boolean(manifest.settingsHtml),
    hasTaskPreferences:
      manifest.showTaskPreferences !== false &&
      (hasPluginTasks || (manifest.cindy?.text ?? []).includes('oneshot')),
    hasPluginTasks,
    panelMinWidth: manifest.panel ? (manifest.panel.minWidth ?? 280) : null,
    installDir: ghost.dir,
  };
}

export function ghostWebviewOwnerKey(
  mode: 'signed-out' | 'local' | 'cloud',
  dataOwnerId: string | null,
): string {
  return `${mode}:${dataOwnerId ?? ''}`;
}

export function nextOpenPanelIdForOwner(
  previousOwnerKey: string,
  nextOwnerKey: string,
  currentOpenPanelId: string | null,
): string | null {
  return previousOwnerKey === nextOwnerKey ? currentOpenPanelId : null;
}

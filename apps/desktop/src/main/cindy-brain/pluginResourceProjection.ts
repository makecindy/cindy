import { createHash } from 'node:crypto';
import { parsePluginInstallationSource } from '@cindy/maker-shared/mcp-apps';
import { PLUGIN_COLLECTION, parsePluginMobileDeclaration, type PluginConfigurationSummary, type RemoteCollectionItem, type RemoteCollectionDescriptor } from '@cindy/device-link';
import { ghostContentKeys, ghostFallbackDisplayAuthor, ghostPermissionItems, ghostTrustLabelKey, type GhostSetupAssessment, type InstalledGhost } from '../../shared/ghost.js';
import {
  installedPluginIdentitySource,
  pageBrowserFeatureLines,
  permissionItemTitle,
} from '../../shared/ghostPermissionDetail.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { resolvePreferredSystemLocale } from '../../shared/locale.js';
import { RemoteResourceRegistryError, type RemoteResourceProvider } from '../device-link/remoteResourceRegistry.js';
import { compactIconDataUrlForRemote, compactIconDataUrlForRemoteList } from './ghostIconCompaction.js';
import { mobilePluginConfiguration } from './mobilePluginConfiguration.js';
import { mobilePluginUsage } from './mobilePluginUsage.js';
import { remoteAccountReconnect, type ReconnectSuggestionLookup } from './remoteAccountReconnect.js';

interface PluginResourceProjection {
  list(): InstalledGhost[] | Promise<InstalledGhost[]>;
  find(id: string): InstalledGhost | undefined;
  listOrder?(): ReadonlyMap<string, NonNullable<RemoteCollectionItem['pluginOrder']>>;
  revision(ghost: InstalledGhost): string;
  unread(id: string): { at: number; summary?: string } | null;
  setupAssessment?(id: string): GhostSetupAssessment;
  configuration?(id: string, assessment?: GhostSetupAssessment): PluginConfigurationSummary;
  runtimeState?(id: string): string;
  reconnectSuggestion?: ReconnectSuggestionLookup;
  translate(key: string, locale: ReturnType<typeof resolvePreferredSystemLocale>): string;
  pages: boolean;
  taskSettings?: boolean;
  showLocation: boolean;
}

export function createPluginResourceProjection(deps: PluginResourceProjection, actions?: RemoteCollectionDescriptor['actions']): Required<Pick<RemoteResourceProvider, 'collection' | 'list' | 'get'>> {
  const t = deps.translate;
  const projectItem = (
    ghost: InstalledGhost,
    order: RemoteCollectionItem['pluginOrder'] | undefined,
    iconDataUrl: string | undefined,
  ): RemoteCollectionItem => {
    const m = ghost.manifest;
    const id = installedGhostStoragePart(ghost);
    const mobile = deps.pages ? parsePluginMobileDeclaration(m.mobile) : null;
    const unread = ghost.enabled ? deps.unread(id) : null;
    return {
      ref: { collectionId: PLUGIN_COLLECTION, kind: 'plugin', id },
      revision: deps.revision(ghost),
      ...(order ? { pluginOrder: order } : {}),
      display: {
        title: m.name,
        subtitle: m.description ?? '',
        preview: unread?.summary,
        ...(unread
          ? { timestamp: unread.at, badges: [{ accessibilityLabel: 'Unread', tone: 'positive' }] }
          : {}),
        ...(iconDataUrl
          ? {
              avatar: { kind: 'asset', value: iconDataUrl, fallbackText: m.name.slice(0, 1) },
            }
          : {}),
        status: { label: ghost.enabled ? 'enabled' : 'disabled', tone: 'neutral' },
      },
      links: [],
      actions: [
        ...(['panel', 'mainView', 'settings'] as const).flatMap((surface) => {
          const declared =
            surface === 'panel'
              ? m.panel?.html
              : surface === 'mainView'
                ? m.mainView?.html
                : m.settingsHtml;
          const entry = declared ? (mobile?.[surface] ?? declared) : undefined;
          return mobile && entry
            ? [{ id: `open:${surface}`, label: surface, disabled: !ghost.enabled }]
            : [];
        }),
        {
          id: ghost.enabled ? 'disable' : 'enable',
          label: ghost.enabled ? 'Disable' : 'Enable',
          ...(!ghost.enabled && (ghost.approval.state !== 'approved' || ghost.retirement)
            ? { disabled: true }
            : {}),
        },
      ],
    };
  };
  return {
    collection: {
      id: PLUGIN_COLLECTION,
      resourceKind: 'plugin',
      title: { fallback: 'Plugins', translations: { 'zh-CN': '插件', 'zh-TW': '插件', ja: 'プラグイン', ko: '플러그인', es: 'Complementos', fr: 'Plugins', de: 'Plugins', 'pt-PT': 'Plugins', 'pt-BR': 'Plugins', 'id': 'Plugin', 'zh-Hant-x-lzh': '法器', 'zh-Hans-x-lzh': '法器' } },
      icon: { name: 'puzzle', fallbackText: 'P' },
      ...(actions ? { actions } : {}),
    },
    list: async (_ctx, request) => {
      let order: ReturnType<NonNullable<PluginResourceProjection['listOrder']>> | undefined;
      try {
        order = deps.listOrder?.();
      } catch {
      }
      const q = request.query?.toLocaleLowerCase();
      const filtered = (await deps.list()).filter(
        (g) =>
          !q ||
          `${g.manifest.name} ${g.manifest.description ?? ''}`.toLocaleLowerCase().includes(q),
      );
      const items = await Promise.all(
        filtered.map(async (g) =>
          projectItem(
            g,
            order?.get(installedGhostStoragePart(g)),
            await compactIconDataUrlForRemoteList(g.iconDataUrl),
          ),
        ),
      );
      return {
        collectionId: PLUGIN_COLLECTION,
        revision: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
        items,
      };
    },
    get: async (_ctx, request) => {
      const ghost = deps.find(request.ref.id);
      if (!ghost) throw new RemoteResourceRegistryError('NOT_FOUND', 'Plugin page is no longer available');
      const item = projectItem(ghost, undefined, await compactIconDataUrlForRemote(ghost.iconDataUrl));
      const locale = resolvePreferredSystemLocale([request.client.locale ?? 'en']);
      const localizedText = (key: string, args?: Record<string, string>) =>
        t(key, locale).replace(
          /\{\{(\w+)\}\}/g,
          (match, name: string) => args?.[name] ?? match,
        );
      const permissionText = (key: string, args?: Record<string, string>) => localizedText(`settings.ghosts.perm.${key}`, args);
      const permissions = ghostPermissionItems(ghost.manifest)
        .filter((permission) => permission.kind !== 'tool')
        .map((permission) => ({
          kind: permission.kind,
          labelKey: permission.labelKey,
          title: permissionItemTitle(
            permission,
            (key, args) => localizedText(key, args as Record<string, string> | undefined),
            installedPluginIdentitySource(ghost),
          ),
          description: [
            permission.detailKey
              ? permissionText(permission.detailKey, permission.detailArgs)
              : '',
            permission.detail ?? '',
            ...(permission.key === 'ui:pages' ? pageBrowserFeatureLines(permission.pageBrowserFeatures, localizedText) : []),
          ]
            .filter(Boolean)
            .join('\n\n'),
        }));
      const author = ghostFallbackDisplayAuthor(ghost);
      const detailFacts = [
        {
          key: 'version',
          title: t('settings.ghosts.detail.infoVersion', locale),
          value: 'v' + ghost.manifest.version,
        },
        ...(author
          ? [
              {
                key: 'author',
                title: t('settings.ghosts.detail.infoAuthor', locale),
                value: author,
              },
            ]
          : []),
        {
          key: 'source',
          title: t('mcpApps.sourceLabel', locale),
          value: t('mcpApps.source.' + parsePluginInstallationSource(ghost.installationSource).kind, locale).replaceAll('{{namespace}}', ghost.installationSource?.namespace ?? ''),
        },
        {
          key: 'trust',
          title: t('mcpApps.signatureLabel', locale),
          value: t('settings.ghosts.trust.' + ghostTrustLabelKey(ghost.trust), locale).replaceAll(
            '{{publisher}}',
            ghost.trust?.publisherName ?? t('settings.ghosts.trust.unknownPublisher', locale),
          ),
        },
        {
          key: 'identifier',
          title: t('settings.ghosts.detail.infoId', locale),
          value: ghost.manifest.id,
        },
        {
          key: 'contents',
          title: t('settings.ghosts.detail.infoContents', locale),
          value: ghostContentKeys(ghost.manifest)
            .map((key) => t('settings.ghosts.contents.' + key, locale))
            .join(' · '),
        },
        {
          key: 'panel',
          title: t('settings.ghosts.detail.infoPanel', locale),
          value: t(
            ghost.manifest.panel
              ? 'settings.ghosts.contents.panel'
              : 'settings.ghosts.detail.panelNone',
            locale,
          ),
        },
        ...(deps.showLocation && ghost.dir
          ? [
              {
                key: 'location',
                title: t('settings.ghosts.detail.infoLocation', locale),
                value: ghost.dir,
              },
            ]
          : []),
      ];
      let assessment: GhostSetupAssessment | undefined;
      try {
        assessment = deps.setupAssessment?.(installedGhostStoragePart(ghost));
      } catch {
      }
      let configuration = mobilePluginConfiguration(ghost.manifest, undefined, assessment);
      try {
        configuration =
          deps.configuration?.(installedGhostStoragePart(ghost), assessment) ??
          configuration;
      } catch {
      }
      return {
        ...item,
        blocks: [
          {
            id: 'about',
            primitive: 'markdown',
            fallbackMarkdown: ghost.manifest.description ?? '',
          },
          { id: 'version', primitive: 'status', fallbackMarkdown: ghost.manifest.version },
          {
            id: 'capabilities',
            primitive: 'plugin-capabilities',
            fallbackMarkdown: '',
            data: {
              tools:
                ghost.manifest.tools?.map((tool) => ({
                  name: tool.name,
                  description: tool.description ?? '',
                })) ?? [],
              permissions,
              details: detailFacts,
              tasks: (deps.taskSettings ?? deps.pages) && ghost.manifest.showTaskPreferences !== false && Boolean(ghost.manifest.agent?.tasks || ghost.manifest.agent?.errand || ghost.manifest.workspace),
              ...(deps.pages && ghost.manifest.readme ? { readme: true } : {}),
              mobile: deps.pages && parsePluginMobileDeclaration(ghost.manifest.mobile) !== null,
              usage: mobilePluginUsage(
                ghost,
                assessment,
                deps.runtimeState?.(installedGhostStoragePart(ghost)),
                configuration,
                remoteAccountReconnect(ghost, deps.reconnectSuggestion),
              ),
            },
          },
        ],
      };
    },
  };
}

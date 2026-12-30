import type { GhostPermissionItem } from './ghost.js';
import { LOCAL_PLUGIN_NAMESPACE } from './pluginIdentity.js';

type PageFeatures = NonNullable<GhostPermissionItem['pageBrowserFeatures']>;
type Translate = (key: string, args?: Record<string, string>) => string;

function pageFeatureNames(features: PageFeatures[number]['features'], t: Translate): string {
  return features.map(feature => t('settings.ghosts.perm.' + (feature === 'worker' ? 'pageWorker' : 'pageWasm')))
    .join(t('settings.ghosts.installConsent.valueSeparator'));
}

export function pageBrowserFeatureSummary(pages: PageFeatures | undefined, t: Translate): string | undefined {
  const features = [...new Set(pages?.flatMap(page => page.features))];
  if (features.length) return t('settings.ghosts.perm.pageBrowserFeatureSummary', { features: pageFeatureNames(features, t) });
}

export function pageBrowserFeatureLines(pages: PageFeatures | undefined, t: Translate): string[] {
  return (pages ?? []).map(({ uri, features }) => t('settings.ghosts.perm.pageBrowserFeatures', {
    page: uri, features: pageFeatureNames(features, t),
  }));
}

export type PluginIdentitySource = 'public' | 'organization';

export interface PluginIdentityConsentFacts {
  origin?: string;
  pluginScope?: PluginIdentitySource;
  installationSource?: { kind?: string };
}

export function consentPluginIdentitySource(request: PluginIdentityConsentFacts): PluginIdentitySource | undefined {
  if (request.pluginScope === 'public' || request.pluginScope === 'organization') return request.pluginScope;
  if (request.origin === 'market' || request.origin === 'forge') return 'organization';
  const kind = request.installationSource?.kind;
  if (kind === 'market') return 'public';
  return kind === 'official' || kind === 'unknown' || kind === undefined ? undefined : 'organization';
}

export function installedPluginIdentitySource(ghost: {
  installationSource?: { kind?: string };
  namespace?: string | null;
  publishingSource?: { kind: string; source?: string };
}, membershipKind?: 'personal' | 'org' | null): PluginIdentitySource {
  if (ghost.installationSource?.kind === 'market' || ghost.publishingSource?.kind === 'public-market') return 'public';
  return membershipKind === 'personal' && ghost.namespace === LOCAL_PLUGIN_NAMESPACE
    && ghost.publishingSource?.kind === 'local' && ghost.publishingSource.source === 'agent-forge' ? 'public' : 'organization';
}

function isIdentityPermissionItem(item: GhostPermissionItem): boolean {
  return item.labelKey === 'networkSecretOrganizationIdentity';
}

export function permissionItemTitle(
  item: GhostPermissionItem,
  t: (key: string, args?: Record<string, unknown>) => string,
  identitySource?: PluginIdentitySource,
): string {
  const labelKey = isIdentityPermissionItem(item) && identitySource === 'public' ? 'networkSecretPublicIdentity' : item.labelKey;
  return t('settings.ghosts.perm.' + labelKey, item.labelArgs);
}

export function permissionItemDetail(item: GhostPermissionItem, t: (key: string, args?: Record<string, unknown>) => string, summary = false): string | undefined {
  if (item.detailKey !== 'uiHostAccess') {
    return item.detailKey ? t(`settings.ghosts.perm.${item.detailKey}`, item.detailArgs) : undefined;
  }
  const prefix = 'settings.ghosts.perm.hostUi';
  const [subject, id] = (item.detailArgs?.subject ?? '').split(':');
  if (subject === 'composerPet') return t(`${prefix}.composerPet`);
  if (subject === 'messageAccess') return t(`${prefix}.messageAccess.${id}`);
  if (subject === 'capability') return t(`${prefix}.capabilities.${id}`);
  if (subject === 'appearance') return t(`${prefix}.fields.${id}`);
  let detail: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(item.detailArgs?.access ?? 'null');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return t(`${prefix}.unavailable`);
    detail = parsed as Record<string, unknown>;
  } catch { return t(`${prefix}.unavailable`); }
  const value = (input: unknown): string => {
    if (typeof input === 'string') return `“${JSON.stringify(input).slice(1, -1).replace(/[“”]/g, '\\$&')}”`;
    if (Array.isArray(input)) return t(`${prefix}.listValue`, { value: input.map(value).join(', ') });
    if (input && typeof input === 'object') return t(`${prefix}.fieldsValue`, {
      value: Object.entries(input).map(([key, entry]) => `${value(key)}: ${value(entry)}`).join('; '),
    });
    if (typeof input === 'boolean') return t(`${prefix}.${input ? 'yes' : 'no'}`);
    return input === null ? t(`${prefix}.nullValue`) : String(input);
  };
  const named = (details: string) => t(`${prefix}.namedAccess`, { name: id, details });
  if (subject === 'contribution' && detail.composerAction === 'append-text') {
    const description = t(prefix + (detail.dynamicItems ? '.appendDynamic' : '.appendFixed'));
    return summary ? description : named(detail.dynamicItems ? description : description + ' ' + value(detail.appendText));
  }
  if (subject === 'view') {
    const scope = t(`${prefix}.scopes.${detail.scope}`);
    return summary ? t(`${prefix}.viewScope`, { scope }) : named(t(`${prefix}.view`, { scope, name: detail.resource }));
  }
  if (subject === 'appearance-resource') return summary ? undefined : named(t(`${prefix}.resource`, {
    kind: t(`${prefix}.resources.${detail.kind}`), name: detail.path,
  }));
  const parts = [subject === 'setting' ? t(`${prefix}.setting`, { type: t(`${prefix}.settingTypes.${detail.type}`) }) :
    subject === 'contribution' ? t(`${prefix}.contribution`, {
    kind: t(`${prefix}.kinds.${detail.kind}`),
    position: t(`${prefix}.positions.${String(detail.position).replace('.', '_')}`),
  }) : t(`${prefix}.command`)];
  if (summary) return parts[0];
  if (detail.view) parts.push(t(`${prefix}.openView`, { name: detail.view }));
  if (detail.tool) parts.push(t(`${prefix}.tool`, { name: detail.tool }));
  if (detail.arguments) parts.push(t(`${prefix}.arguments`, { value: value(detail.arguments) }));
  if (detail.shortcut) parts.push(t(`${prefix}.shortcut`, { value: detail.shortcut }));
  if (detail.presentation === 'popover') parts.push(t(`${prefix}.popover`));
  if (subject === 'setting') {
    for (const [field, label] of [['min', 'minimum'], ['max', 'maximum'], ['maxLength', 'maxLength']] as const) {
      if (detail[field] !== undefined) parts.push(t(`${prefix}.${label}`, { value: value(detail[field]) }));
    }
  }
  if (detail.trigger) parts.push(t(`${prefix}.trigger`, { value: value(detail.trigger) }));
  const accept = detail.accept as Record<string, unknown> | undefined;
  for (const field of ['extensions', 'mimeTypes'] as const) {
    if (accept && Array.isArray(accept[field])) parts.push(t(`${prefix}.${field}`, { value: value(accept[field]) }));
  }
  const match = detail.match as Record<string, unknown> | undefined;
  if (Array.isArray(match?.roles)) parts.push(t(`${prefix}.roles`, {
    value: match.roles.map(role => t(`${prefix}.speakers.${role}`)).join(', '),
  }));
  for (const kind of ['tools', 'plugins'] as const) {
    if (match?.[kind]) parts.push(t(`${prefix}.${kind}`, { value: value(match[kind]) }));
  }
  if (detail.options) parts.push(t(`${prefix}.options`, { value: value(detail.options) }));
  return named(parts.join(' · '));
}

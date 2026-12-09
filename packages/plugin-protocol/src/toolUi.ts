import { isSafeGhostRelativePath } from './internal/ghostPath.js';
import { validateCspDomains } from './appCsp.js';
import { parseGhostHostUi, parseStoredGhostHostUi, type GhostHostUi } from './hostUi.js';
import { GHOST_TOOLS_MAX } from './internal/toolsLimit.js';
export const PLUGIN_UI_MIN_CINDY_VERSION = '0.1.122-beta';
export type GhostUiBrowserFeature = 'worker' | 'wasm';
export interface GhostUiResource {
  uri: string;
  file: string;
  assetRoot?: string;
  csp?: { connectDomains?: string[]; resourceDomains?: string[]; frameDomains?: string[]; baseUriDomains?: string[] };
  browserFeatures?: GhostUiBrowserFeature[];
  prefersBorder?: boolean;
  hostFullscreenButton?: boolean;
  initialHeight?: number;
  domain?: string;
  permissions?: { camera?: Record<string, never>; microphone?: Record<string, never>; geolocation?: Record<string, never>; clipboardWrite?: Record<string, never> };
}
export interface GhostUiTool { resourceUri?: string; visibility?: ('model' | 'app')[]; [key: string]: unknown }
export interface GhostUiNeeds { resources: GhostUiResource[]; tools: Record<string, GhostUiTool> }
export interface GhostMcpApps { ui?: GhostUiNeeds; host?: GhostHostUi; [key: string]: unknown }
type UiManifest = { schemaVersion?: unknown; mcpApps?: unknown; tools?: unknown; network?: unknown };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function firstViewDifference(interactiveViews: unknown, mcpApps: unknown): string | undefined {
  const missing = Symbol('missing');
  const pending: [unknown, unknown, string][] = [[interactiveViews, mcpApps, '']];
  while (pending.length) {
    const [current, legacy, path] = pending.pop()!;
    if (current === legacy) continue;
    if (legacy === missing) return `interactiveViews${path} 仅在 interactiveViews 中存在`;
    if (current === missing) return `mcpApps${path} 仅在 mcpApps 中存在`;
    if (Array.isArray(current) && Array.isArray(legacy)) {
      const shared = Math.min(current.length, legacy.length);
      if (current.length !== legacy.length) {
        pending.push([
          shared < current.length ? current[shared] : missing,
          shared < legacy.length ? legacy[shared] : missing,
          `${path}[${shared}]`,
        ]);
      }
      for (let i = shared - 1; i >= 0; i--) pending.push([current[i], legacy[i], `${path}[${i}]`]);
    } else if (object(current) && object(legacy)) {
      const keys = new Set([...Object.keys(current), ...Object.keys(legacy)]);
      for (const key of Array.from(keys).reverse()) {
        const field = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`;
        pending.push([
          Object.hasOwn(current, key) ? current[key] : missing,
          Object.hasOwn(legacy, key) ? legacy[key] : missing,
          path + field,
        ]);
      }
    } else {
      return `interactiveViews${path} 在两边的取值不同`;
    }
  }
}

export function normalizeInteractiveViewManifest(value: unknown):
  { ok: true; value: unknown } | { ok: false; reason: string } {
  if (!object(value) || !Object.hasOwn(value, 'interactiveViews')) return { ok: true, value };
  const { interactiveViews, ...manifest } = value;
  if (Object.hasOwn(manifest, 'mcpApps')) {
    const difference = firstViewDifference(interactiveViews, manifest.mcpApps);
    if (difference) return { ok: false, reason: `interactiveViews 与 mcpApps 同时声明时内容必须一致：${difference}` };
  }
  return { ok: true, value: { ...manifest, mcpApps: interactiveViews } };
}

const safeKey = (key: string) => /^[a-z][a-z0-9_-]{0,63}$/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
const cspKeys = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'] as const;
const invalidInitialHeight = (value: unknown) => value !== undefined && !Number.isFinite(value);
export function ghostMcpAppsValidationError(raw: unknown): string {
  if (object(raw) && object(raw.ui) && Array.isArray(raw.ui.resources) && raw.ui.resources.length <= 16) {
    const index = raw.ui.resources.findIndex(resource => object(resource) && invalidInitialHeight(resource.initialHeight));
    if (index >= 0) return `mcpApps.ui.resources[${index}].initialHeight 必须是有限数字（CSS px）`;
  }
  return 'mcpApps.ui 页面或工具声明无效，页面域名必须在 network.hosts 内';
}
export function parseGhostMcpApps(raw: unknown, tools: readonly { name: string }[], hosts: readonly string[], safePath: (value: unknown) => boolean): GhostMcpApps | null {
  if (!object(raw)) return null;
  const ui = raw.ui === undefined ? undefined : parseGhostUi(raw.ui, tools, hosts, safePath);
  if (raw.ui !== undefined && !ui) return null;
  if (raw.host !== undefined && !parseGhostHostUi(raw.host,
    new Set(ui?.resources.map(resource => resource.uri) ?? []), new Set(tools.map(tool => tool.name)))) return null;
  return raw as GhostMcpApps;
}
export function parseGhostUi(
  raw: unknown, tools: readonly { name: string }[], hosts: readonly string[], safePath: (value: unknown) => boolean,
  source: 'package' | 'installed' = 'package',
): GhostUiNeeds | null {
  if (!object(raw) || !Array.isArray(raw.resources) || !object(raw.tools) || (!raw.resources.length && !Object.keys(raw.tools).length) ||
      raw.resources.length > 16 || Object.keys(raw.tools).length > GHOST_TOOLS_MAX) return null;
  const uris = new Set<string>();
  let resources = raw.resources;
  for (const [index, resource] of raw.resources.entries()) {
    if (!object(resource) || typeof resource.uri !== 'string' || !resource.uri.startsWith('ui://') ||
        resource.uri.length <= 5 || /[\s\x00-\x1f\x7f]/.test(resource.uri) || uris.has(resource.uri) ||
        !safePath(resource.file) || typeof resource.file !== 'string' || !/\.html?$/i.test(resource.file) ||
        (resource.prefersBorder !== undefined && typeof resource.prefersBorder !== 'boolean') ||
        (resource.hostFullscreenButton !== undefined && typeof resource.hostFullscreenButton !== 'boolean') ||
        (resource.domain !== undefined && typeof resource.domain !== 'string')) return null;
    if (resource.assetRoot !== undefined && (typeof resource.assetRoot !== 'string' ||
        !isSafeGhostRelativePath(resource.assetRoot) || !resource.file.startsWith(resource.assetRoot + '/') ||
        resource.assetRoot.split('/').some(segment => segment.endsWith('.')))) {
      if (source === 'package') return null;
      if (resources === raw.resources) resources = raw.resources.slice();
      const { assetRoot: _ignored, ...page } = resource;
      resources[index] = page;
    }
    if (invalidInitialHeight(resource.initialHeight)) {
      if (source === 'package') return null;
      if (resources === raw.resources) resources = raw.resources.slice();
      const { initialHeight: _ignored, ...page } = resources[index];
      resources[index] = page;
    }
    const features = resource.browserFeatures;
    if (features !== undefined && (!Array.isArray(features) || features.length > 2 ||
        features.some(feature => feature !== 'worker' && feature !== 'wasm') || new Set(features).size !== features.length)) {
      if (source === 'package') return null;
      if (resources === raw.resources) resources = raw.resources.slice();
      const { browserFeatures: _ignored, ...page } = resources[index];
      resources[index] = page;
    }
    uris.add(resource.uri);
    if (resource.permissions !== undefined && (!object(resource.permissions) ||
        Object.entries(resource.permissions).some(([key, value]) =>
          !['camera', 'microphone', 'geolocation', 'clipboardWrite'].includes(key) || !object(value) || Object.keys(value).length))) return null;
    if (resource.csp !== undefined) {
      if (!object(resource.csp)) return null;
      for (const key of cspKeys) {
        const domains = resource.csp[key];
        if (domains !== undefined && (!Array.isArray(domains) || domains.some(value => typeof value !== 'string'))) return null;
        try {
          const origins = validateCspDomains(resource.csp[key] as string[] | undefined);
          for (const origin of origins) {
            const wildcardPort = /:\*\/?$/.test(origin);
            const url = new URL(origin.replace(/:\*(\/?)$/, ':443$1'));
            const hostname = url.hostname.toLowerCase();
            if (!hosts.some(pattern => {
              if (pattern.includes('://')) return !wildcardPort && !hostname.includes('*') && pattern === url.origin;
              return hostname === pattern || (pattern.startsWith('*.') && hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1);
            })) return null;
          }
        } catch { return null; }
      }
    }
  }
  const names = new Set(tools.map(tool => tool.name));
  for (const [name, link] of Object.entries(raw.tools)) {
    if (!safeKey(name) || !names.has(name) || !object(link) ||
        (link.resourceUri !== undefined && (typeof link.resourceUri !== 'string' || !uris.has(link.resourceUri))) ||
        (link.visibility !== undefined && (!Array.isArray(link.visibility) || !link.visibility.length || link.visibility.some(v => v !== 'model' && v !== 'app')))) return null;
  }
  return (resources === raw.resources ? raw : { ...raw, resources }) as unknown as GhostUiNeeds;
}
export function getPluginToolUi(manifest: UiManifest): GhostUiNeeds | undefined {
  if ((manifest.schemaVersion !== undefined && manifest.schemaVersion !== 3) || !object(manifest.mcpApps)) return;
  const tools = manifest.tools ?? [];
  const hosts = object(manifest.network) ? manifest.network.hosts ?? [] : [];
  if (!Array.isArray(tools) || tools.some(tool => !object(tool) || typeof tool.name !== 'string') ||
      !Array.isArray(hosts) || hosts.some(host => typeof host !== 'string')) return;
  return parseGhostUi(manifest.mcpApps.ui, tools, hosts, isSafeGhostRelativePath, 'installed') ?? undefined;
}
export function getPluginHostUi(manifest: UiManifest): GhostHostUi | undefined {
  if ((manifest.schemaVersion !== undefined && manifest.schemaVersion !== 3) || !object(manifest.mcpApps)) return;
  const tools = manifest.tools ?? [];
  if (!Array.isArray(tools) || tools.some(tool => !object(tool) || typeof tool.name !== 'string')) return;
  return parseStoredGhostHostUi(manifest.mcpApps.host,
    new Set(getPluginToolUi(manifest)?.resources.map(resource => resource.uri) ?? []),
    new Set(tools.map(tool => (tool as { name: string }).name))) ?? undefined;
}

export function validateWithStoredMcpApps<R extends { ok: boolean; manifest?: { mcpApps?: unknown } }>(
  value: unknown, validate: (value: unknown) => R,
): R {
  const strict = validate(value);
  if (strict.ok || !object(value) || !Object.prototype.hasOwnProperty.call(value, 'mcpApps')) return strict;
  const rest = { ...value };
  delete rest.mcpApps;
  const compatible = validate(rest);
  if (!compatible.ok) return compatible;
  return { ...compatible, manifest: { ...compatible.manifest, mcpApps: value.mcpApps } };
}
export function pluginHasToolUi(manifest: UiManifest): boolean { return !!getPluginToolUi(manifest); }
export function pluginToolVisible(manifest: UiManifest, name: string, audience: 'model' | 'app'): boolean {
  const link = getPluginToolUi(manifest)?.tools[name];
  return link ? !link.visibility || link.visibility.includes(audience) : audience === 'model';
}
export function pluginUiDomains(manifest: UiManifest): string[] {
  return [...new Set((getPluginToolUi(manifest)?.resources ?? []).flatMap(resource => cspKeys.flatMap(key => resource.csp?.[key] ?? [])))];
}
export function pluginUiPermissionsExpand(previous: UiManifest, next: UiManifest): boolean {
  const previousUi = getPluginToolUi(previous), nextUi = getPluginToolUi(next);
  const remaining = [...(previousUi?.resources ?? [])];
  for (const resource of [...(nextUi?.resources ?? [])].sort((a, b) =>
    Number(previousUi?.resources.some(old => old.uri === b.uri)) - Number(previousUi?.resources.some(old => old.uri === a.uri)))) {
    let index = remaining.findIndex(old => old.uri === resource.uri);
    if (index < 0) index = remaining.findIndex(old => old.file === resource.file);
    const before = remaining[index];
    if (!before || cspKeys.some(key => resource.csp?.[key]?.some(domain => !before.csp?.[key]?.includes(domain)))) return true;
    remaining.splice(index, 1);
  }
  return Object.keys(nextUi?.tools ?? {}).some(name => pluginToolVisible(next, name, 'app') && !pluginToolVisible(previous, name, 'app'));
}

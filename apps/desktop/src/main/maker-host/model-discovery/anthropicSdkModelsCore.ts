import { pickModelMetadata, type CatalogModel, type Effort } from '@cindy/model-providers';
import { createLogger } from '../../logger.js';
import {
  getCindyAnthropicModelName,
  getCindyModelContextWindow,
  getCindyModelEffortBaseline,
} from '../active-catalog.js';

const log = createLogger('model-discovery:anthropic');

const VALID_EFFORTS: ReadonlySet<string> = new Set([
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

export function normalizeModelId(raw: string): string {
  return raw.replace(/\[[^\]]*\]$/, '').replace(/-20\d{6}$/, '');
}

const unresolvedAliasLogged = new Set<string>();

function resolveSdkModelId(value: string, description: unknown): string | null {
  const normalized = normalizeModelId(value);
  if (normalized.startsWith('claude')) return normalized;
  const alias = normalized.toLowerCase();
  const match =
    typeof description === 'string'
      ? /^(?:Claude\s+)?([A-Za-z]+)\s+(\d+)(?:\.(\d+))?(?![\w.])/.exec(description.trim())
      : null;
  const family = match?.[1]?.toLowerCase();
  const id =
    match && family && (alias === 'default' || alias === family)
      ? `claude-${family}-${match[2]}${match[3] !== undefined ? `-${match[3]}` : ''}`
      : null;
  const known = id !== null && getCindyAnthropicModelName(id) !== null;
  if (known) return id;
  const logKey = `${value}\u0000${String(description)}`;
  if (!unresolvedAliasLogged.has(logKey)) {
    unresolvedAliasLogged.add(logKey);
    log.info(
      id
        ? 'anthropic SDK model alias resolved to a model not yet in the catalog'
        : 'anthropic SDK model alias has no parsable version; skipped',
      { value, candidate: id },
    );
  }
  return id;
}

function parseClaudeModelId(id: string): { family: string; version: string } | null {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(id);
  if (!match) return null;
  return {
    family: match[1]!,
    version: match[3] !== undefined ? `${match[2]}.${match[3]}` : match[2]!,
  };
}

export function displayNameMatchesModelId(name: string, id: string): boolean {
  const parsed = parseClaudeModelId(id);
  if (!parsed) return false;
  const escaped = parsed.version.replace('.', '\\.');
  return new RegExp(`(^|[^\\d.])${escaped}($|[^\\d.])`).test(name);
}

export function labelFromClaudeModelId(id: string): string | null {
  const parsed = parseClaudeModelId(id);
  if (!parsed) return null;
  return `${parsed.family[0]!.toUpperCase()}${parsed.family.slice(1)} ${parsed.version}`;
}

function isLegacyHaiku(id: string): boolean {
  const match = /haiku-(\d+)/.exec(id);
  return /haiku/.test(id) && !(match && Number(match[1]) >= 5);
}

export function contextWindowFor(
  id: string,
  explicit?: number,
): { contextWindow: number; contextWindowVerified?: true } {
  if (typeof explicit === 'number' && explicit > 0) {
    return { contextWindow: explicit, contextWindowVerified: true };
  }
  const catalogWindow = getCindyModelContextWindow(id);
  if (catalogWindow !== null) {
    return { contextWindow: catalogWindow, contextWindowVerified: true };
  }
  return { contextWindow: isLegacyHaiku(id) ? 200_000 : 1_000_000 };
}

function pickDefaultEffort(efforts: Effort[]): Effort | null {
  if (efforts.length === 0) return null;
  return efforts.includes('high') ? 'high' : efforts[efforts.length - 1];
}

function toEfforts(raw: unknown): Effort[] | null {
  if (!Array.isArray(raw)) return null;
  const out = raw.filter((e): e is Effort => typeof e === 'string' && VALID_EFFORTS.has(e));
  return out;
}

export interface SdkMappedModel {
  model: CatalogModel;
  hasEffortInfo: boolean;
  hasFastModeInfo: boolean;
}

export function fallbackEffortBaseline(id: string): { efforts: Effort[]; defaultEffort: Effort | null } {
  const catalogBaseline = getCindyModelEffortBaseline(id);
  if (catalogBaseline) return catalogBaseline;
  const efforts: Effort[] = isLegacyHaiku(id) ? [] : ['low', 'medium', 'high', 'xhigh', 'max'];
  return { efforts, defaultEffort: pickDefaultEffort(efforts) };
}

export function mapAnthropicSdkModels(raw: unknown): SdkMappedModel[] {
  if (!Array.isArray(raw)) return [];
  const out: SdkMappedModel[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as {
      value?: unknown;
      resolvedModel?: unknown;
      displayName?: unknown;
      description?: unknown;
      supportsEffort?: unknown;
      supportedEffortLevels?: unknown;
      supportsFastMode?: unknown;
    };
    if (typeof e.value !== 'string' || e.value.length === 0) continue;
    const resolved = typeof e.resolvedModel === 'string' ? normalizeModelId(e.resolvedModel) : null;
    const id = resolved?.startsWith('claude-')
      ? resolved
      : resolveSdkModelId(e.value, e.description);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const reportedName =
      typeof e.displayName === 'string' && displayNameMatchesModelId(e.displayName, id)
        ? e.displayName
        : undefined;
    const hasEffortInfo = e.supportsEffort !== undefined || e.supportedEffortLevels !== undefined;
    const hasFastModeInfo = e.supportsFastMode !== undefined;
    const fallback = fallbackEffortBaseline(id);
    let efforts: Effort[];
    let defaultEffort: Effort | null;
    if (!hasEffortInfo) {
      efforts = fallback.efforts;
      defaultEffort = fallback.defaultEffort;
    } else if (e.supportsEffort === false) {
      efforts = [];
      defaultEffort = null;
    } else {
      const levels = toEfforts(e.supportedEffortLevels);
      efforts =
        levels && levels.length > 0 ? levels : e.supportsEffort === true ? fallback.efforts : [];
      defaultEffort =
        levels && levels.length > 0
          ? pickDefaultEffort(efforts)
          : e.supportsEffort === true
            ? fallback.defaultEffort
            : null;
    }
    out.push({
      hasEffortInfo,
      hasFastModeInfo,
      model: {
        id,
        discoveredMetadata: pickModelMetadata({
          name: reportedName,
          description: e.description,
          efforts:
            e.supportsEffort === false ? [] : (toEfforts(e.supportedEffortLevels) ?? undefined),
          supportsFastMode: e.supportsFastMode,
        }),
        name: reportedName ?? getCindyAnthropicModelName(id) ?? labelFromClaudeModelId(id) ?? id,
        group: 'anthropic',
        sortOrder: out.length,
        ...(typeof e.description === 'string' && e.description.length > 0
          ? { description: e.description }
          : {}),
        ...contextWindowFor(id),
        efforts,
        defaultEffort,
        supportsFastMode: e.supportsFastMode === true,
        status: 'active',
      },
    });
  }
  return out;
}

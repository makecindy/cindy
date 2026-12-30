import { pickModelMetadata, type ModelMetadata } from './modelMetadataLayers.js';
import { stripModelVendor } from './modelIdentityRules.js';
import { bundledModelIdentity, type CatalogModelIdentity } from './registryModelIdentity.js';

export type ModelSnapshotDate =
  | { kind: 'ymd'; value: number }
  | { kind: 'mmdd'; value: number };

const SNAPSHOT_DATE_SUFFIX =
  /-(?:(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])|(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])|(2[4-9])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])|(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01]))$/i;

function parseSnapshotDateSuffix(id: string): { base: string; snapshot?: ModelSnapshotDate } {
  const match = SNAPSHOT_DATE_SUFFIX.exec(id);
  if (!match) return { base: id };
  const base = id.slice(0, match.index);
  if (match[1]) {
    return { base, snapshot: { kind: 'ymd', value: Number(match[1] + match[2] + match[3]) } };
  }
  if (match[4]) {
    return { base, snapshot: { kind: 'ymd', value: Number(match[4] + match[5] + match[6]) } };
  }
  if (match[7]) {
    return { base, snapshot: { kind: 'ymd', value: Number('20' + match[7] + match[8] + match[9]) } };
  }
  return { base, snapshot: { kind: 'mmdd', value: Number(match[10]! + match[11]!) } };
}

export function stripSnapshotDateSuffix(id: string): string {
  return parseSnapshotDateSuffix(id).base;
}

function allowsDatedSnapshot(id: string, undatedId: string, identity: CatalogModelIdentity): boolean {
  if (identity.matchAllowed(id, new Set([undatedId])) === undefined) return false;
  return identity.recognizedFamily(id) === identity.recognizedFamily(undatedId);
}

export function snapshotBaseModelId(
  id: string,
  identity: CatalogModelIdentity = bundledModelIdentity(),
): string | undefined {
  const undated = stripSnapshotDateSuffix(id);
  if (undated === id) return undefined;
  if (!allowsDatedSnapshot(id, undated, identity)) return undefined;
  const lower = id.toLowerCase();
  const normalized = stripModelVendor(lower);
  if (normalized !== lower) {
    const normalizedUndated = stripSnapshotDateSuffix(normalized);
    if (normalizedUndated !== normalized && !allowsDatedSnapshot(normalized, normalizedUndated, identity)) {
      return undefined;
    }
  }
  return undated;
}

export function parseModelGeneration(
  id: string,
  prefix?: string,
  identity: CatalogModelIdentity = bundledModelIdentity(),
) {
  const lower = id.toLowerCase();
  const normalized = stripModelVendor(lower);
  if (prefix && !normalized.startsWith(prefix)) return undefined;
  const parsed = parseSnapshotDateSuffix(normalized);
  const keepSnapshotSuffix = parsed.snapshot !== undefined && snapshotBaseModelId(id, identity) === undefined;
  const base = keepSnapshotSuffix ? normalized : parsed.base;
  const snapshot = keepSnapshotSuffix ? undefined : parsed.snapshot;
  if (/^[a-z][a-z/-]*?\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)?[kmbt](?=[-_/.:]|$)/.test(base)) return undefined;
  const match = /^([a-z][a-z/-]*?)(\d{1,3}(?:[.-]\d{1,3}(?=[.-]|$))*)([^0-9].*|$)/.exec(base);
  if (!match) return undefined;
  return {
    prefix: match[1],
    family: match[1] + '|' + match[3],
    version: match[2]!.split(/[.-]/).map(Number),
    ...(snapshot ? { snapshot } : {}),
  };
}
export function compareModelVersions(left: number[], right: number[]) {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}
function snapshotKindRank(snapshot?: ModelSnapshotDate): number {
  if (!snapshot) return 0;
  return snapshot.kind === 'ymd' ? 1 : 2;
}
export function compareModelGenerations(
  left: { version: number[]; snapshot?: ModelSnapshotDate },
  right: { version: number[]; snapshot?: ModelSnapshotDate },
) {
  const versionDelta = compareModelVersions(left.version, right.version);
  if (versionDelta) return versionDelta;
  const kindDelta = snapshotKindRank(left.snapshot) - snapshotKindRank(right.snapshot);
  if (kindDelta) return kindDelta;
  if (!left.snapshot || !right.snapshot) return 0;
  return left.snapshot.value - right.snapshot.value;
}
export function isPrecedingModelGeneration(
  earlier: { version: number[]; snapshot?: ModelSnapshotDate },
  later: { version: number[]; snapshot?: ModelSnapshotDate },
) {
  const versionDelta = compareModelVersions(earlier.version, later.version);
  if (versionDelta !== 0) return versionDelta < 0;
  if (!earlier.snapshot) return later.snapshot !== undefined;
  if (!later.snapshot || earlier.snapshot.kind !== later.snapshot.kind) return false;
  return earlier.snapshot.value < later.snapshot.value;
}
export function previousModelGenerations<T>(
  id: string,
  candidates: readonly T[],
  getId: (candidate: T) => string,
  identity: CatalogModelIdentity = bundledModelIdentity(),
): T[] {
  const target = parseModelGeneration(id, undefined, identity);
  if (!target) return [];
  const earlier: { candidate: T; version: number[]; snapshot?: ModelSnapshotDate }[] = [];
  candidates.forEach(candidate => {
    const source = parseModelGeneration(getId(candidate), target.prefix, identity);
    if (source && source.family === target.family && isPrecedingModelGeneration(source, target)) {
      earlier.push({ candidate, version: source.version, snapshot: source.snapshot });
    }
  });
  return earlier.sort((a, b) => compareModelGenerations(a, b)).map(entry => entry.candidate);
}
export function generationCapabilities(value: ModelMetadata | undefined): ModelMetadata {
  const { name: _name, nativeApi: _nativeApi, description: _description, officialDocs: _docs, group: _group, mode: _mode, reasoningOffEffort: _reasoningOff, ...capabilities } = pickModelMetadata(value);
  return capabilities;
}

import { pickModelMetadata, type ModelMetadata } from './modelMetadataLayers.js';
import { stripModelVendor } from './modelIdentityRules.js';

export function parseModelGeneration(id: string, prefix?: string) {
  const lower = id.toLowerCase();
  const normalized = stripModelVendor(lower);
  if (prefix && !normalized.startsWith(prefix)) return undefined;
  if (/^[a-z][a-z/-]*?\d+(?:\.\d+)?(?:x\d+(?:\.\d+)?)?[kmbt](?=[-_/.:]|$)/.test(normalized)) return undefined;
  const match = /^([a-z][a-z/-]*?)(\d{1,3}(?:[.-]\d{1,3}(?=[.-]|$))*)([^0-9].*|$)/.exec(normalized);
  if (!match) return undefined;
  return { prefix: match[1], family: match[1] + '|' + match[3], version: match[2]!.split(/[.-]/).map(Number) };
}
export function compareModelVersions(left: number[], right: number[]) {
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}
export function previousModelGenerations<T>(id: string, candidates: readonly T[], getId: (candidate: T) => string): T[] {
  const target = parseModelGeneration(id);
  if (!target) return [];
  const earlier: { candidate: T; version: number[] }[] = [];
  candidates.forEach(candidate => {
    const source = parseModelGeneration(getId(candidate), target.prefix);
    if (source && source.family === target.family && compareModelVersions(source.version, target.version) < 0) {
      earlier.push({ candidate, version: source.version });
    }
  });
  return earlier.sort((a, b) => compareModelVersions(a.version, b.version)).map(entry => entry.candidate);
}
export function generationCapabilities(value: ModelMetadata | undefined): ModelMetadata {
  const { name: _name, nativeApi: _nativeApi, description: _description, officialDocs: _docs, group: _group, mode: _mode, reasoningOffEffort: _reasoningOff, ...capabilities } = pickModelMetadata(value);
  return capabilities;
}

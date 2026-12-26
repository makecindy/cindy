import { OTHER_FAMILY, UNKNOWN_FAMILY, type ModelFamilyDefinition, type ModelIdentityConfig } from './types.js';

export const MODEL_FAMILY_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const PREFIX_PATTERN = /^[a-z0-9][a-z0-9._@-]{0,79}$/;
const MAX_LABEL = 64;
const MAX_PATTERN = 400;
const MAX_LIST = 400;
const MAX_MODEL_ID = 220;
const REQUIRED_FAMILIES = [OTHER_FAMILY, UNKNOWN_FAMILY];

export class ModelIdentityConfigError extends Error {}

function fail(path: string, message: string): never {
  throw new ModelIdentityConfigError(`${path}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string) {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) fail(`${path}.${key}`, 'unknown field');
  }
}

function text(value: unknown, path: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value !== value.trim()) {
    fail(path, `must be a trimmed non-empty string up to ${max} characters`);
  }
  return value;
}

function list(value: unknown, path: string, item: (entry: unknown, path: string) => string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_LIST) fail(path, `must be an array of up to ${MAX_LIST} entries`);
  const out = value.map((entry, i) => item(entry, `${path}[${i}]`));
  if (new Set(out).size !== out.length) fail(path, 'must not contain duplicates');
  return out;
}

function prefix(value: unknown, path: string): string {
  const s = text(value, path, 80);
  if (!PREFIX_PATTERN.test(s)) fail(path, 'must be a lowercase vendor prefix');
  return s;
}

function pattern(value: unknown, path: string): string {
  const s = text(value, path, MAX_PATTERN);
  try {
    new RegExp(s, 'i');
  } catch {
    fail(path, 'must be a valid regular expression');
  }
  return s;
}

function family(value: unknown, path: string): ModelFamilyDefinition {
  if (!isRecord(value)) fail(path, 'must be an object');
  onlyKeys(value, ['id', 'label', 'vendors', 'groups', 'sources', 'ids', 'patterns'], path);
  const id = text(value.id, `${path}.id`, 48);
  if (!MODEL_FAMILY_ID_PATTERN.test(id)) fail(`${path}.id`, 'must be a lowercase family slug');
  const out: ModelFamilyDefinition = { id, label: text(value.label, `${path}.label`, MAX_LABEL) };
  const vendors = list(value.vendors, `${path}.vendors`, prefix);
  const groups = list(value.groups, `${path}.groups`, prefix);
  const sources = list(value.sources, `${path}.sources`, (v, p) => text(v, p, 160));
  const ids = list(value.ids, `${path}.ids`, (v, p) => text(v, p, MAX_MODEL_ID).toLowerCase());
  const patterns = list(value.patterns, `${path}.patterns`, pattern);
  if (vendors) out.vendors = vendors;
  if (groups) out.groups = groups;
  if (sources) out.sources = sources;
  if (ids) out.ids = ids;
  if (patterns) out.patterns = patterns;
  return out;
}

export function parseModelIdentityConfig(value: unknown, path = 'modelIdentity'): ModelIdentityConfig {
  if (!isRecord(value)) fail(path, 'must be an object');
  onlyKeys(value, ['families', 'publishers', 'channels', 'models', 'nameMerges'], path);
  if (!Array.isArray(value.families) || value.families.length === 0 || value.families.length > MAX_LIST) {
    fail(`${path}.families`, 'must be a non-empty array');
  }
  const families = value.families.map((entry, i) => family(entry, `${path}.families[${i}]`));
  const seen = new Set<string>();
  const owners = new Map<string, string>();
  for (const f of families) {
    if (seen.has(f.id)) fail(`${path}.families`, `duplicate family ${f.id}`);
    seen.add(f.id);
    for (const key of [...(f.vendors ?? []).map((v) => `vendor:${v}`), ...(f.groups ?? []).map((g) => `group:${g}`), ...(f.ids ?? []).map((m) => `id:${m}`), ...(f.sources ?? []).map((s) => `source:${s}`)]) {
      const owner = owners.get(key);
      if (owner) fail(`${path}.families`, `${key} belongs to both ${owner} and ${f.id}`);
      owners.set(key, f.id);
    }
  }
  for (const id of REQUIRED_FAMILIES) {
    if (!seen.has(id)) fail(`${path}.families`, `must define ${id}`);
  }
  const out: ModelIdentityConfig = { families };
  const publishers = list(value.publishers, `${path}.publishers`, prefix);
  if (publishers) {
    for (const p of publishers) {
      if (owners.has(`vendor:${p}`)) fail(`${path}.publishers`, `${p} is already a family vendor`);
    }
    out.publishers = publishers;
  }
  const channels = list(value.channels, `${path}.channels`, prefix);
  if (channels) {
    for (const c of channels) {
      if (owners.has(`vendor:${c}`) || publishers?.includes(c)) fail(`${path}.channels`, `${c} is already a vendor or publisher`);
    }
    out.channels = channels;
  }
  if (value.models !== undefined) {
    if (!Array.isArray(value.models) || value.models.length > MAX_LIST) fail(`${path}.models`, 'must be an array');
    const ids = new Set<string>();
    out.models = value.models.map((entry, i) => {
      const p = `${path}.models[${i}]`;
      if (!isRecord(entry)) fail(p, 'must be an object');
      onlyKeys(entry, ['id', 'name'], p);
      const id = text(entry.id, `${p}.id`, MAX_MODEL_ID);
      if (ids.has(id)) fail(p, `duplicate model ${id}`);
      ids.add(id);
      return { id, name: text(entry.name, `${p}.name`, 160) };
    });
  }
  if (value.nameMerges !== undefined) {
    if (!isRecord(value.nameMerges)) fail(`${path}.nameMerges`, 'must be an object');
    const merges: Record<string, string> = {};
    for (const [from, to] of Object.entries(value.nameMerges)) {
      text(from, `${path}.nameMerges key`, 160);
      merges[from] = text(to, `${path}.nameMerges.${from}`, 160);
    }
    for (const to of Object.values(merges)) {
      if (Object.prototype.hasOwnProperty.call(merges, to)) fail(`${path}.nameMerges`, `${to} must not be merged again`);
    }
    out.nameMerges = merges;
  }
  return out;
}

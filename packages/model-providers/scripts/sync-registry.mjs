import { readFile, writeFile, rename } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
const [source, option, localModelsSource, ...extra] = process.argv.slice(2);
if (!source || (option !== undefined && (option !== '--local-models-from' || !localModelsSource || extra.length))) {
  throw new Error('Usage: node sync-registry.mjs <Server-generated providers.json> [--local-models-from <bundled model-registry.json>]');
}
const incoming = JSON.parse(await readFile(source, 'utf8')).modelRegistry;
if (!incoming || incoming.schemaVersion !== 6 || !Array.isArray(incoming.interfaceProfiles)) {
  throw new Error('Expected a complete V6 registry');
}
if (localModelsSource) {
  const { schemaVersion, localModels, updatedAt } = JSON.parse(await readFile(localModelsSource, 'utf8'));
  if (schemaVersion !== 6 || !Array.isArray(localModels?.models) || !Array.isArray(localModels.featuredIds)) {
    throw new Error('Expected a V6 bundled registry with a local model catalog');
  }
  const baseModelIds = new Set(incoming.baseModels.map(model => model.id));
  const missing = localModels.models.find(model => model.modelRef && !baseModelIds.has(model.modelRef));
  if (missing) throw new Error(`Local catalog model ${missing.id} refers to missing model ${missing.modelRef}`);
  if (!isDeepStrictEqual(incoming.localModels, localModels)) {
    const bundledRevision = Date.parse(incoming.updatedAt) - 1;
    const previousRevision = Date.parse(updatedAt);
    if (!Number.isFinite(bundledRevision) || !Number.isFinite(previousRevision) || bundledRevision <= previousRevision) {
      throw new Error('Expected room for a newer bundled revision below the published revision');
    }
    incoming.updatedAt = new Date(bundledRevision).toISOString();
    incoming.localModels = localModels;
  }
}
function ordered(old, next) {
  if (Array.isArray(next)) return next.map((item, index) => ordered(
    Array.isArray(old) ? old.find(v => (item?.id && v?.id === item.id) ||
      (item?.modelId && v?.modelId === item.modelId && v?.providerId === item.providerId)) ?? old[index] : undefined, item));
  if (next && typeof next === 'object') return Object.fromEntries(
    [...new Set([...Object.keys(old ?? {}), ...Object.keys(next)])].filter(key => key in next)
      .map(key => [key, ordered(old?.[key], next[key])]),
  );
  return next;
}
if (!incoming.modelIdentity) throw new Error('Expected modelRegistry.modelIdentity');
async function replace(name, value) {
  const file = new URL(`../catalog/${name}.json`, import.meta.url);
  const temporary = new URL(`../catalog/${name}.${process.pid}.tmp`, import.meta.url);
  const previous = await readFile(file, 'utf8').then(JSON.parse, () => undefined);
  await writeFile(temporary, `${JSON.stringify(ordered(previous, value), null, 2)}\n`);
  await rename(temporary, file);
}
await replace('model-registry', incoming);
await replace('model-identity', incoming.modelIdentity);

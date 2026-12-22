import { readFile, writeFile, rename } from 'node:fs/promises';
const source = process.argv[2];
if (!source) throw new Error('Pass the Server-generated providers.json path');
const incoming = JSON.parse(await readFile(source, 'utf8')).modelRegistry;
if (!incoming || incoming.schemaVersion !== 6 || !Array.isArray(incoming.interfaceProfiles)) {
  throw new Error('Expected a complete V6 registry');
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

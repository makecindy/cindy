import * as fs from 'node:fs';
import * as path from 'node:path';

export function stageBetaRecoveryMetadata(resources: string): void {
  const drizzle = path.join(resources, 'drizzle');
  const { entries } = JSON.parse(fs.readFileSync(path.join(drizzle, 'meta', '_journal.json'), 'utf8'));
  const files = fs.readdirSync(drizzle).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort();
  if (!files.length || !Array.isArray(entries) || entries.length !== files.length ||
    files.some((name, index) => entries[index]?.tag + '.sql' !== name ||
      entries[index].idx !== Number(name.slice(0, 4)))) {
    throw new Error('Packaged migration journal does not match SQL files');
  }
  const schema = entries.at(-1).idx;
  fs.writeFileSync(path.join(resources, 'beta-recovery.json'), JSON.stringify({ protocol: 1, schema }) + '\n');
}

import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';

export const stages = ['wifi', 'ui', 'video', 'confirmation', 'retry'];

export function collect(directory, rounds = 3, onReceipt = () => {}) {
  if (process.platform !== 'darwin') throw new Error('macOS lab required');
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw new Error('expected 1–10 rounds');
  const cwd = realpathSync(directory);
  const adapter = join(cwd, 'air-run.py');
  if (!existsSync(adapter) || !lstatSync(adapter).isFile()) throw new Error('missing local lab adapter');
  const records = [];
  for (let round = 0; round < rounds; round++) {
    const start = Date.now();
    const result = spawnSync('python3', [adapter, stages.join(',')], {
      cwd, encoding: 'utf8', timeout: 540000, maxBuffer: 65536,
    });
    const file = result.stdout?.match(/^air-\d{8}T\d{6}Z\.json(?=\s)/m)?.[0];
    if (!file || result.error) throw new Error('lab unavailable or no final receipt');
    const path = join(cwd, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1_048_576 || stat.mtimeMs < start - 1000) {
      throw new Error('invalid lab receipt');
    }
    const record = JSON.parse(readFileSync(path, 'utf8'));
    if (!(Date.parse(record.created) >= start - 1000 && Date.parse(record.completed) <= Date.now() + 1000)
        || records.some(previous => previous.created === record.created)) throw new Error('stale lab receipt');
    onReceipt(file);
    records.push(record);
    const failed = stages.find(key => record.stages?.[key]?.status !== 'pass');
    if (failed) throw new Error('batch ' + (round + 1) + ' failed at ' + failed);
    if (result.status !== 0) throw new Error('lab adapter did not finish successfully');
  }
  return records;
}

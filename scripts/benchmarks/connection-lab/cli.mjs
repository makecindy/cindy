import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { collect } from './collect.mjs';
import { compareRecovery, mobileRecoveryReport } from './recovery.mjs';
import { desktopReport } from './desktop.mjs';
import { compare, report, validateBaseline } from './report.mjs';

function readJson(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 1_048_576) throw new Error('expected a regular JSON file under 1 MiB');
  return JSON.parse(readFileSync(path, 'utf8'));
}

const usage = [
  'pnpm bench:connection --mobile-log <diagnostics.gz> [--baseline previous.json --network wifi|cellular] [--output new.json]',
  'pnpm bench:connection --profile <lab-name> [--baseline previous.json] [--output new.json] <receipt.json> ...',
  'pnpm bench:connection --profile <lab-name> --lab <trusted USB adapter directory> [--rounds 3] [--output new.json]',
  'pnpm bench:connection --profile <lab-name> --desktop <trace.json> [--output new.json]',
  'Use at least three batches. Only --lab executes the local air-run.py adapter on the paired Mac.',
  'A report contains aggregate timings and build numbers. Raw receipts stay local. Output files are never replaced.',
].join('\n');

function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean' }, profile: { type: 'string' }, lab: { type: 'string' },
      'mobile-log': { type: 'string' }, network: { type: 'string' }, desktop: { type: 'string' }, rounds: { type: 'string' }, baseline: { type: 'string' }, output: { type: 'string' },
    },
  });
  if (values.help) return process.stdout.write(usage + '\n');
  if (values['mobile-log'] !== undefined) {
    const path = values['mobile-log'];
    if (!path || positionals.length || (values.baseline === undefined) !== (values.network === undefined)
        || Object.keys(values).some(key => !['mobile-log', 'output', 'baseline', 'network'].includes(key))) {
      throw new Error(usage);
    }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('expected a regular gzip file under 16 MiB');
    const report = mobileRecoveryReport(readFileSync(path));
    if (values.baseline !== undefined) {
      report.comparison = compareRecovery(readJson(values.baseline), report, values.network);
      if (report.comparison.outcome !== 'improved') process.exitCode = 2;
    }
    const json = JSON.stringify(report, null, 2) + '\n';
    if (values.output) writeFileSync(values.output, json, { flag: 'wx', mode: 0o600 });
    process.stdout.write(json);
    return;
  }
  if (values.network !== undefined) throw new Error(usage);
  if (values.desktop !== undefined) {
    if (!values.desktop || positionals.length || values.lab !== undefined || values.rounds !== undefined
      || values.baseline !== undefined) throw new Error(usage);
    const result = desktopReport(readJson(values.desktop), values.profile);
    const json = JSON.stringify(result, null, 2) + '\n';
    if (values.output) writeFileSync(values.output, json, { flag: 'wx', mode: 0o600 });
    process.stdout.write(json);
    if (!result.eligible) process.exitCode = 2;
    return;
  }
  const rounds = Number(values.rounds ?? 3);
  if (!/^[a-z][a-z0-9-]{1,39}$/.test(values.profile ?? '') ||
      (values.lab ? positionals.length || !Number.isInteger(rounds) || rounds < 3 || rounds > 10
        : positionals.length < 3 || values.rounds !== undefined)) throw new Error(usage);
  if (values.output && existsSync(values.output)) throw new Error('output already exists');
  const baseline = values.baseline ? readJson(values.baseline) : null;
  const referenceBuilds = values.baseline ? validateBaseline(baseline, values.profile) : null;
  const records = values.lab
    ? collect(values.lab, rounds, file => process.stderr.write('Collected ' + file + '\n'))
    : positionals.map(readJson);
  const output = report(records, values.profile);
  if (baseline) {
    output.referenceBuilds = referenceBuilds;
    output.comparison = compare(baseline, output);
  }
  const text = JSON.stringify(output, null, 2) + '\n';
  if (values.output) {
    writeFileSync(values.output, text, { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ batches: output.batches, builds: output.builds, medians: output.medians,
      comparison: output.comparison }, null, 2) + '\n');
  } else process.stdout.write(text);
}

try {
  main();
} catch (error) {
  const reason = error.code === 'EEXIST' ? 'output already exists'
    : error instanceof SyntaxError || error instanceof TypeError ? 'malformed input'
    : error.code ? 'check arguments and local files' : error.message;
  process.stderr.write('Connection lab: ' + reason + '\n');
  process.exitCode = 1;
}

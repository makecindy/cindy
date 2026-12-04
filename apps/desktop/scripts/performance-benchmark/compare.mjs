import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { compareSummaries, comparisonMarkdown } from './comparison.mjs';
import { readBoundedJson } from './analyze.mjs';

export async function main(args = process.argv.slice(2)) {
  const paths = { baseline: [], candidate: [] }; let out;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i], value = args[i + 1];
    if (!value || value.startsWith('--')) throw new Error('Expected --baseline file --candidate file --out NEW_DIRECTORY');
    if (flag === '--baseline' || flag === '--candidate') paths[flag.slice(2)].push(value);
    else if (flag === '--out' && !out) out = value;
    else throw new Error('Unknown or repeated option');
  }
  if (!out || !paths.baseline.length || !paths.candidate.length) throw new Error('Both groups and --out are required');
  const read = async file => {
    return (await readBoundedJson(file, 16 * 1024 * 1024)).value;
  };
  const baseline = await Promise.all(paths.baseline.map(read)), candidate = await Promise.all(paths.candidate.map(read));
  const comparison = compareSummaries(baseline, candidate);
  const directory = resolve(out);
  // Exclusive new directory: never overwrite prior evidence or source summaries.
  await mkdir(directory);
  await writeFile(resolve(directory, 'comparison.json'), JSON.stringify(comparison, null, 2) + '\n', { flag: 'wx' });
  await writeFile(resolve(directory, 'comparison.md'), comparisonMarkdown(comparison), { flag: 'wx' });
  return comparison;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().then(result => console.log(`Comparison: ${result.status}`)).catch(() => {
    // Neither filesystem paths nor malformed JSON snippets belong in diagnostic output.
    console.error('Comparison failed: invalid or unavailable input, invalid options, or output directory already exists.'); process.exitCode = 1;
  });
}

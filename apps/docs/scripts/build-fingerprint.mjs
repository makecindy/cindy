// CI calls this before dependency installation, including on unchanged hourly checks.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { inputs } from './lib/reference-inputs.mjs';
import { resolveMarket } from '../src/lib/market.mjs';

export function fingerprint({ market, docsTree, sources, releases, guides, publisher }) {
  return createHash('sha256').update(JSON.stringify([market, docsTree, sources, releases, guides, publisher])).digest('hex');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [market, releasesFile, guidesFile, publisher] = process.argv.slice(2);
  resolveMarket(market);
  const git = args => execFileSync('git', args, { encoding: 'utf8' }).trim();
  console.log(fingerprint({ market, docsTree: git(['rev-parse', 'HEAD:apps/docs']),
    sources: git(['ls-tree', '-r', 'HEAD', '--', ...inputs]), publisher,
    releases: JSON.parse(fs.readFileSync(releasesFile)), guides: JSON.parse(fs.readFileSync(guidesFile)) }));
}

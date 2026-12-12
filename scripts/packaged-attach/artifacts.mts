import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { unpackVerifiedHostPackages } from '../../apps/host/scripts/host-package-ci.ts';
import { fail, readJsonFile } from './run-dir.mts';

export type Region = 'cn' | 'global';
export type HostPackage = { root: string; region: Region; version: string; archiveSha256: string; label: string };
type Index = { commit: string; target: string; label: string; archives: { region: Region; version: string; sha256: string }[] };

export function pickArchive(index: Index, commit: string, region: Region) {
  if (index.commit !== commit) return fail('artifact', `Host package was built from ${index.commit}, expected ${commit}`);
  const matches = index.archives.filter(archive => archive.region === region);
  if (matches.length !== 1) return fail('artifact', `Expected one ${region} Host archive, found ${matches.length}`);
  return matches[0];
}

export async function prepareHostPackage(output: string, into: string, commit: string, region: Region): Promise<HostPackage> {
  const index = await readJsonFile<Index>(path.join(output, 'host-package-index.json'))
    .catch(error => fail('artifact', `No Host package index in ${output}: ${(error as Error).message}`));
  const archive = pickArchive(index, commit, region);
  await mkdir(into, { recursive: true });
  const roots = await unpackVerifiedHostPackages(output, into, commit)
    .catch(error => fail('artifact', `Host package rejected: ${(error as Error).message}`));
  const root = roots.get(region) ?? fail('artifact', `No unpacked ${region} Host package`);
  return { root, region, version: archive.version, archiveSha256: archive.sha256, label: index.label };
}

export function candidateRecord(runId: string, commit: string, host: HostPackage) {
  return { runId, commit, region: host.region, platform: process.platform, arch: process.arch,
    host: { version: host.version, label: host.label, sha256: host.archiveSha256 },
    ...(process.env.GITHUB_RUN_ID ? { githubRunId: process.env.GITHUB_RUN_ID } : {}) };
}

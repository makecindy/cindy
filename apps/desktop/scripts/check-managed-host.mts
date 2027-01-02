import { extractFile } from '@electron/asar';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { desktopMain, managedHostBuild, verifyDesktopReleasePin } from '../forge-managed-host.ts';
import { coldStartVerifier, verifyHostRelease } from '../src/main/releaseHandoverCore.ts';

const { values } = parseArgs({ options: {
  host: { type: 'string' }, key: { type: 'string' }, commit: { type: 'string' },
  platform: { type: 'string' }, arch: { type: 'string' }, version: { type: 'string' },
  region: { type: 'string' }, resources: { type: 'string' }, sha256: { type: 'string' },
} });
const { host, key, sha256, commit, platform, arch, version, region } = values;
if (!sha256 || !commit || !platform || !arch || !version || !region || !host !== !key || (!host && !values.resources))
  throw new Error('Required: --sha256 --commit --platform --arch --version --region, with --host --key, --resources or both');
const build = host && key ? managedHostBuild(JSON.stringify({ root: path.resolve(host), publicKey: path.resolve(key), commit, sha256 })) : undefined;
const pin = build?.pin ?? { sha256, commit, modules: process.versions.modules };
const target = { platform, arch, version, region };
if (build) await verifyHostRelease(fs, build.root, target, pin);
if (values.resources) {
  const resources = path.resolve(values.resources);
  const name = platform === 'darwin' ? 'MacOS/Cindy' : platform === 'win32' ? 'Cindy.exe' : 'Cindy';
  const executable = path.join(path.dirname(resources), name);
  const main = desktopMain(resources, extractFile);
  await verifyDesktopReleasePin(main, pin);
  const verify = coldStartVerifier(fs, pin, {
    ...target, resources, executable, packaged: true, custom: false, reset: false, api: false, unused: false,
  });
  if (!verify) throw new Error('Ineligible release');
  (await verify())();
}
console.log(JSON.stringify({ ...target, ...pin, packagedLayout: !!values.resources, releaseAuthorized: false }));

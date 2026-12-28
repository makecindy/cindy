import { extractFile } from '@electron/asar';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { desktopMain, managedHostBuild, verifyDesktopReleasePin } from '../forge-managed-host.ts';
import { coldStartVerifier, verifyHostRelease } from '../src/main/releaseHandoverCore.ts';

const { values } = parseArgs({ options: {
  host: { type: 'string' }, key: { type: 'string' }, commit: { type: 'string' },
  platform: { type: 'string' }, arch: { type: 'string' }, version: { type: 'string' },
  region: { type: 'string' }, resources: { type: 'string' },
} });
const { host, key, commit, platform, arch, version, region } = values;
if (!host || !key || !commit || !platform || !arch || !version || !region)
  throw new Error('Required: --host --key --commit --platform --arch --version --region [--resources]');
const build = managedHostBuild(JSON.stringify({ root: path.resolve(host), publicKey: path.resolve(key), commit }))!;
const target = { platform, arch, version, region };
await verifyHostRelease(fs, build.root, target, build.pin);
if (values.resources) {
  const resources = path.resolve(values.resources);
  const name = platform === 'darwin' ? 'MacOS/Cindy' : platform === 'win32' ? 'Cindy.exe' : 'Cindy';
  const executable = path.join(path.dirname(resources), name);
  const main = desktopMain(resources, extractFile);
  await verifyDesktopReleasePin(main, build.pin);
  const verify = coldStartVerifier(fs, build.pin, {
    ...target, resources, executable, packaged: true, custom: false, reset: false, api: false, unused: false,
  });
  if (!verify) throw new Error('Ineligible release');
  (await verify())();
}
console.log(JSON.stringify({ ...target, ...build.pin, packagedLayout: !!values.resources, releaseAuthorized: false }));

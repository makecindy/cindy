import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { brandUserDataDirName } from '@cindy/maker-shared/brand-identity';
import { isOfficialUserDataDir, resolveOfficialUserDataDirs } from '../../desktop/src/main/devCliFlags.ts';
import { createDesktopScanner } from './agent/profile-coexistence.ts';
import { clientMigrationContract } from './client-migration-contract.mjs';
import { readHostEndpoint, readHostProcessStatus } from './control.mjs';
import { runLegacyPluginMigrationPreflight } from './plugins/legacy-approvals.ts';
import { resolveHostAppDataDir, resolveHostRegion } from './profile-path.mjs';

function canonicalPath(directory) {
  try { return realpathSync(directory); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return path.join(canonicalPath(path.dirname(directory)), path.basename(directory));
  }
}

export async function prepareWebCommand(args, env = process.env) {
  const { values } = parseArgs({ args, options: {
    'no-open': { type: 'boolean' }, port: { type: 'string' },
  } });
  const portArgument = values.port ?? env.CINDY_HOST_PORT;
  if (portArgument !== undefined && (!/^\d+$/.test(portArgument) || Number(portArgument) > 65535)) {
    throw new Error('Expected a port number between 0 and 65535');
  }
  const region = resolveHostRegion(env.CINDY_HOST_REGION);
  const appData = resolveHostAppDataDir({ env });
  const desktop = path.join(appData, brandUserDataDirName(region));
  const directory = canonicalPath(path.resolve(env.CINDY_HOST_DATA_DIR?.trim() || env.XDT_USER_DATA_DIR?.trim() || desktop));
  const appRoots = [...new Set([appData, resolveHostAppDataDir({ env: {} })])];
  const usingDesktop = isOfficialUserDataDir(directory, appRoots.flatMap(resolveOfficialUserDataDirs));
  if (usingDesktop && !isOfficialUserDataDir(directory, appRoots.map(root => path.join(root, brandUserDataDirName(region))))) {
    throw new Error('This profile belongs to another Cindy edition');
  }
  if (usingDesktop && !clientMigrationContract.ready) {
    throw new Error('This build has not passed desktop profile handoff. Keep Cindy Desktop running.');
  }
  if (existsSync(path.join(directory, 'web-desktop.json'))) {
    throw new Error('This profile is configured for the previous remote desktop connection');
  }
  const endpoint = readHostEndpoint(directory);
  if (endpoint) {
    let alive = true;
    try { process.kill(endpoint.pid, 0); }
    catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
    if (alive) {
      const status = await readHostProcessStatus(directory);
      if (status.running !== true || !endpoint.instanceId || status.instanceId !== endpoint.instanceId || status.clientProtocol !== 1 || status.region !== region) {
        throw new Error('Cannot verify the running Host for this profile');
      }
      if (status.runtime?.state === 'blocked' || (usingDesktop && (status.clientHandoffReady !== true || status.runtime?.state !== 'ready'))) {
        throw new Error('This Host is not ready to own the desktop profile');
      }
      const port = Number(new URL(status.baseUrl).port || 80);
      if (Number(portArgument) > 0 && port !== Number(portArgument)) throw new Error('This profile is already served at ' + status.baseUrl);
      return { directory, open: !values['no-open'], url: status.baseUrl, port };
    }
  }
  if (usingDesktop) {
    if ((await createDesktopScanner(directory)()).length) throw new Error('Cindy Desktop still owns this profile');
    const preflight = await runLegacyPluginMigrationPreflight([directory], { log() {}, error() {} });
    if (preflight !== 0) throw new Error('The desktop plugin approval migration is incomplete');
  }
  return { directory, open: !values['no-open'], url: null, port: Number(portArgument ?? 3456) };
}

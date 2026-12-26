import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureHostOwner } from '../../agent/claude-auth.mjs';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { batchOneSources, batchThreeSources } from './services.js';

function endpoints(root: string, label: string): string {
  const dir = path.join(root, label);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'endpoint.json'), JSON.stringify({
    authApiBaseUrl: `https://auth.${label}.invalid`,
    pluginApiBaseUrl: `https://plugins.${label}.invalid`,
    cdnBaseUrl: `https://cdn.${label}.invalid`,
    modelAccessApiBaseUrl: `https://models.${label}.invalid`,
  }));
  return dir;
}

test('host services read endpoints from CINDY_HOST_ENDPOINT_DIR before layout configDir', async (t) => {
  const previousEndpoint = process.env.CINDY_HOST_ENDPOINT_DIR;
  t.after(() => {
    if (previousEndpoint === undefined) delete process.env.CINDY_HOST_ENDPOINT_DIR;
    else process.env.CINDY_HOST_ENDPOINT_DIR = previousEndpoint;
  });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-endpoint-dir-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = endpoints(root, 'config');
  const overrideDir = endpoints(root, 'override');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner' });
  const layout = { configDir, packaged: false, version: '0.0.0', sessionImportProbe: path.join(root, 'probe.mjs') };
  const services = {
    account: { realm: 'cn', authenticated: false }, layout, profileDir: profile,
    hostLog: { warn() {}, debug() {}, info() {}, error() {} },
    serverApi: {}, eventHub: { publish: () => true, subscribe: () => () => {} },
    runtime: { owner: 'owner' }, inputQueue: {}, hostWriteRefusal: undefined,
    taskWriteAdmission: { readOwnerStamp: () => null, assertWritable() {} }, agentGraph: undefined,
  } as never;
  const read = () => {
    const third = batchThreeSources(services, { layout, current: () => true, plugins: () => null, market: {} } as never);
    const plugin = third.plugin(new AbortController().signal);
    const first = batchOneSources(services, {
      current: () => true, account: { realm: 'cn', authenticated: false },
    } as never);
    const wallpaper = first.wallpaper!;
    assert.equal(wallpaper.source.mode, 'host');
    return {
      plugin: plugin.pluginEndpoint(), auth: plugin.authEndpoint(),
      cdn: wallpaper.source.mode === 'host' ? wallpaper.source.cdn() : assert.fail('host wallpaper source'),
    };
  };

  process.env.CINDY_HOST_ENDPOINT_DIR = overrideDir;
  assert.deepEqual(read(), {
    plugin: 'https://plugins.override.invalid', auth: 'https://auth.override.invalid',
    cdn: 'https://cdn.override.invalid',
  });

  delete process.env.CINDY_HOST_ENDPOINT_DIR;
  assert.deepEqual(read(), {
    plugin: 'https://plugins.config.invalid', auth: 'https://auth.config.invalid',
    cdn: 'https://cdn.config.invalid',
  });
});

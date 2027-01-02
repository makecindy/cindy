import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createHostClient, startHostEventBridge } from '../../../desktop/src/main/host-delegation.ts';
import { readHostEndpoint, requestHostStop } from '../control.mjs';

const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const recoveryLoader = path.resolve(hostDir, 'src/test-support/real-host-unreadable-login-loader.ts');

export interface SpawnedRealHost {
  child: ChildProcess;
  exited: Promise<unknown[]>;
  baseUrl: string;
  instanceId: string;
  token: string;
  stop: () => Promise<void>;
  getLogs: () => string;
}

export async function launchRealHost(
  profileDir: string,
  desktopKeyHex: string,
  cloudOwnerId: string,
  deviceId: string,
  signInService?: string,
  unattended = false,
): Promise<SpawnedRealHost> {
  const homeDir = path.join(profileDir, 'home');
  const appDataDir = path.dirname(path.dirname(profileDir));
  const importSource = path.join(appDataDir, 'legacy-import');
  const endpointsDir = path.join(profileDir, 'endpoints');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(importSource, { recursive: true, mode: 0o700 });
  fs.mkdirSync(endpointsDir, { recursive: true, mode: 0o700 });
  for (const region of ['global', 'cn']) {
    fs.writeFileSync(
      path.join(endpointsDir, `endpoint.${region}.json`),
      JSON.stringify({
        authApiBaseUrl: 'https://fixture.invalid',
        modelAccessApiBaseUrl: 'https://fixture.invalid',
        deviceLinkApiBaseUrl: 'https://fixture.invalid',
      }),
      { mode: 0o600 },
    );
  }

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    XDG_CACHE_HOME: path.join(homeDir, 'cache'),
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    CINDY_HOST_DATA_DIR: profileDir,
    CINDY_HOST_APP_DATA_DIR: appDataDir,
    CINDY_HOST_ENDPOINT_DIR: endpointsDir,
    CINDY_TEST_MAINT_IMPORT_SOURCE: importSource,
    CINDY_HOST_KEYRING_APPLICATION: `cindy-unreadable-real-${randomUUID()}`,
    CINDY_HOST_PORT: '0',
    CINDY_HOST_REGION: 'global',
    CINDY_TEST_DESKTOP_KEY_HEX: desktopKeyHex,
    CINDY_TEST_CLOUD_OWNER_ID: cloudOwnerId,
    CINDY_TEST_CLOUD_EMAIL: `${cloudOwnerId}@example.test`,
    XDT_DEVICE_ID_OVERRIDE: deviceId,
    CINDY_TEST_SIGN_IN_SERVICE: signInService,
    CINDY_TEST_UNATTENDED: unattended ? '1' : undefined,
    XDT_DISABLE_MODELS_FETCH: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
  for (const key of ['CINDY_HOST_OWNER', 'CINDY_HOST_OWNER_KEY', 'NODE_OPTIONS', 'NODE_PATH']) {
    delete env[key];
  }

  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      './src/loaders/register-raw.mjs',
      '--import',
      pathToFileURL(recoveryLoader).href,
      'src/main.ts',
      'serve',
    ],
    { cwd: hostDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let logs = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-12000);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-12000);
  });

  const exited = once(child, 'exit');
  exited.catch(() => undefined);

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // real-wait: bounded SIGKILL fallback if real Host child ignores graceful stop
    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 4_000);
    forceKillTimer.unref?.();
    try {
      await Promise.race([
        requestHostStop(profileDir).catch(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        }),
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bounded grace period for HTTP stop before sending SIGTERM
          const tmr = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            resolve();
          }, 2_000);
          tmr.unref?.();
        }),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bounded wait for child exit after SIGTERM/SIGKILL
          const tmr = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            resolve();
          }, 5_000);
          tmr.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(forceKillTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      // real-wait: bounded startup timeout waiting for real Host process stdout listening event
      const timer = setTimeout(() => {
        reject(new Error(`Host did not listen within timeout:\n${logs}`));
      }, 180_000);
      timer.unref?.();
      const onData = () => {
        if (logs.includes('cindy-host listening on ')) {
          clearTimeout(timer);
          child.stdout?.off('data', onData);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Host exited before listening (code=${code} signal=${signal}):\n${logs}`));
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }

  const endpoint = readHostEndpoint(profileDir);
  assert.ok(endpoint?.baseUrl && endpoint.instanceId, `Host endpoint missing:\n${logs}`);
  const token = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
  return { child, exited, baseUrl: endpoint.baseUrl, instanceId: endpoint.instanceId, token, stop, getLogs: () => logs };
}

export async function postJson(
  host: SpawnedRealHost,
  pathname: string,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${host.baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${host.token}`,
      'x-cindy-host-instance': host.instanceId,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

export async function waitForAuthState(
  host: SpawnedRealHost,
  predicate: (body: Record<string, unknown>) => boolean,
  label: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 60_000;
  let last: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    const res = await postJson(host, '/api/auth/state', {});
    last = res.body;
    if (res.status === 200 && predicate(res.body)) return res.body;
    await new Promise<void>(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`Timed out waiting for ${label} (last=${JSON.stringify(last)}):\n${host.getLogs()}`);
}

export async function readAuthEvent(host: SpawnedRealHost, since: number): Promise<Record<string, unknown>> {
  const stream = await fetch(`${host.baseUrl}/events?since=${since}`, {
    headers: { authorization: `Bearer ${host.token}`, 'x-cindy-host-instance': host.instanceId },
    signal: AbortSignal.timeout(20_000),
  });
  assert.equal(stream.status, 200);
  let text = '';
  for await (const chunk of stream.body!) {
    text += Buffer.from(chunk).toString('utf8');
    for (const line of text.split('\n').slice(0, -1)) {
      if (!line.startsWith('data: ')) continue;
      const event = JSON.parse(line.slice(6)) as Record<string, unknown>;
      if (event.type === 'auth_changed') return event;
    }
  }
  assert.fail(`The event stream ended without a sign-in change:\n${host.getLogs()}`);
}

export function openWindow(host: SpawnedRealHost) {
  const input = { baseUrl: host.baseUrl, token: host.token, instanceId: host.instanceId };
  const client = createHostClient(input);
  let auth: Record<string, unknown> = {};
  const close = startHostEventBridge({
    ...input,
    owner: () => ({ dataOwnerId: (auth.dataOwnerId as string | undefined) ?? null, ownerGeneration: Number(auth.ownerGeneration ?? 0) }),
    beforeEvents: async (signal) => { auth = await client.request('/api/auth/state', null, signal) as Record<string, unknown>; },
    onAuthChanged: (state) => { auth = state as Record<string, unknown>; },
    broadcast() {},
  });
  return {
    close,
    async shows(predicate: (state: Record<string, unknown>) => boolean, label: string) {
      const deadline = Date.now() + 60_000;
      while (!predicate(auth)) {
        assert.ok(Date.now() < deadline, `The window never showed ${label} (last=${JSON.stringify(auth)}):\n${host.getLogs()}`);
        await new Promise<void>(resolve => setTimeout(resolve, 20));
      }
      return auth;
    },
  };
}

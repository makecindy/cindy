import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishHostEndpoint } from './control.mjs';
import { prepareWebCommand } from './web-command.mjs';

test('web refuses a legacy remote profile and a symlink targeting the other edition', async context => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-web-profile-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const profile = path.join(root, 'isolated');
  const env = { CINDY_HOST_REGION: 'cn', CINDY_HOST_APP_DATA_DIR: root, CINDY_HOST_DATA_DIR: profile };
  await mkdir(profile);
  await writeFile(path.join(profile, 'web-desktop.json'), '{}');
  await assert.rejects(prepareWebCommand([], env), /previous remote desktop/);
  const other = path.join(root, 'CindyGlobal');
  await mkdir(other);
  const alias = path.join(root, 'alias');
  await symlink(other, alias, 'junction');
  await assert.rejects(prepareWebCommand([], { ...env, CINDY_HOST_DATA_DIR: alias }), /another Cindy edition/);
  const dev = path.join(root, 'CindyDev');
  await mkdir(dev);
  await assert.rejects(prepareWebCommand([], { ...env, CINDY_HOST_DATA_DIR: dev }), /another Cindy edition/);
  const cn = path.join(root, 'Cindy');
  await mkdir(cn);
  const alternateCase = path.join(root, 'cINDY');
  const sameDirectory = (await stat(alternateCase).catch(() => null))?.ino === (await stat(cn)).ino;
  if (sameDirectory) {
    const resolved = await prepareWebCommand(['--no-open'], { ...env, CINDY_HOST_DATA_DIR: alternateCase });
    assert.equal((await stat(resolved.directory)).ino, (await stat(cn)).ino);
    assert.equal(resolved.port, 3456);
    assert.equal(resolved.open, false);
  }
});

test('a second web invocation reuses its authenticated Host and refuses a port conflict or replaced instance', async context => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-web-repeat-'));
  const profile = path.join(root, 'isolated');
  const env = { CINDY_HOST_REGION: 'cn', CINDY_HOST_APP_DATA_DIR: root, CINDY_HOST_DATA_DIR: profile };
  await mkdir(profile);
  await writeFile(path.join(profile, 'host-api-token'), 'synthetic-cli-secret');
  let instanceId = 'first';
  const server = createServer((request, response) => {
    if (request.url !== '/health' || request.headers.authorization !== 'Bearer synthetic-cli-secret') {
      response.writeHead(401).end();
      return;
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ instanceId, pid: process.pid, region: 'cn', clientProtocol: 1 }));
  });
  context.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const url = 'http://127.0.0.1:' + port;
  publishHostEndpoint(profile, url, instanceId);
  const result = await prepareWebCommand(['--no-open'], env);
  assert.equal(result.url, url);
  assert.equal(result.open, false);
  await assert.rejects(prepareWebCommand(['--port', String(port === 8080 ? 8081 : 8080)], env), /already served/);
  instanceId = 'replacement';
  await assert.rejects(prepareWebCommand([], env), /Cannot verify/);
});

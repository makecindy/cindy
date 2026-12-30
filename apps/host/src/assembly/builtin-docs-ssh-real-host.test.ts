import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { createRequire } from 'node:module';
import { generateOpenSshEd25519KeyPair } from '@cindy/maker-remote-ssh';
import { createProfileHostKeyStore } from '../../../desktop/src/main/remote-ssh/profileHostKeyStore.js';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { createHostGhostManager } from '../plugins-installed.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  LOCAL_OWNER,
  needsObserver,
  hostDir,
  realMainArgs,
  dedicatedHostProfile,
  buildIsolatedHostEnv,
  prepareLocalProfileSession,
  waitForRuntimeState,
  createTestWindowKeyRelay,
  connectRealHostClient,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

const desktopRequire = createRequire(new URL('../../../apps/desktop/package.json', import.meta.url));
const JSZip = desktopRequire('jszip');
const sshRequire = createRequire(new URL('../../../packages/maker-remote-ssh/package.json', import.meta.url));
const ssh2 = sshRequire('ssh2');

const [HOST_KEY, CLIENT_KEY] = await Promise.all([
  generateOpenSshEd25519KeyPair('builtin-docs-ssh-real-host'),
  generateOpenSshEd25519KeyPair('builtin-docs-ssh-real-client'),
]);

function parseToolText(response: { content?: Array<{ type?: string; text?: string }> } | undefined): unknown {
  const text = response?.content?.find((item) => item.type === 'text')?.text ?? '';
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function waitForFile<T>(filePath: string, timeoutMs = 45_000): Promise<T> {
  if (fs.existsSync(filePath)) {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  }
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const signal = AbortSignal.timeout(timeoutMs);
  const watcher = fs.watch(dir, { signal });
  try {
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (fs.existsSync(filePath)) resolve();
      };
      watcher.on('change', (_event, filename) => {
        if (!filename || filename.toString() === base) check();
      });
      watcher.on('error', (error) => reject(error));
      signal.addEventListener('abort', () => reject(new Error(`Timed out waiting for probe output at ${filePath}`)), { once: true });
      check();
    });
  } finally {
    watcher.close();
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

test('real Host process mounts, lists, and executes cindy_docs and cindy_ssh against temp dirs and fake SSH server', { skip: needsObserver, timeout: 180_000 }, async (context) => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-docs-ssh-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const profileDir = dedicatedHostProfile(root, 'profile');
  const workspaceDir = path.join(root, 'workspace');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

  const env = buildIsolatedHostEnv(profileDir);
  const homeDir = env.HOME!;
  const sshDir = path.join(homeDir, '.ssh');
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(sshDir, 'id_fixture');
  fs.writeFileSync(keyPath, CLIENT_KEY.privateKey, { mode: 0o600 });

  const clientPub = ssh2.utils.parseKey(CLIENT_KEY.publicKey);
  const sshCommands: string[] = [];
  const sshConnections = new Set<any>();
  const sshServer = new ssh2.Server({ hostKeys: [HOST_KEY.privateKey] }, (sshClient: any) => {
    sshConnections.add(sshClient);
    sshClient.once('close', () => sshConnections.delete(sshClient));
    sshClient.on('error', () => {});
    sshClient.on('authentication', (ctx: any) => {
      if (
        ctx.method === 'publickey' &&
        ctx.username === 'fixture' &&
        ctx.key.data.equals(clientPub.getPublicSSH()) &&
        (!ctx.signature || clientPub.verify(ctx.blob, ctx.signature, ctx.hashAlgo))
      ) {
        ctx.accept();
        return;
      }
      ctx.reject();
    });
    sshClient.on('session', (accept: any) => {
      accept().on('exec', (allow: any, _deny: any, info: { command: string }) => {
        sshCommands.push(info.command);
        const ch = allow();
        ch.write(`real-host-ssh:${info.command}`);
        ch.exit(0);
        ch.end();
      });
    });
  });
  sshServer.listen(0, '127.0.0.1');
  await once(sshServer, 'listening');
  t.after(() => new Promise<void>((resolve) => {
    for (const connection of sshConnections) connection.end();
    sshServer.close(() => resolve());
  }));
  const sshPort = (sshServer.address() as { port: number }).port;
  const fingerprint = `SHA256:${createHash('sha256').update(ssh2.utils.parseKey(HOST_KEY.publicKey).getPublicSSH()).digest('base64').replace(/=+$/, '')}`;

  fs.writeFileSync(
    path.join(sshDir, 'config'),
    [
      'Include cindy.conf',
      '',
      'Host fixture',
      '  # xdt-maker:auth=key',
      '  HostName 127.0.0.1',
      `  Port ${sshPort}`,
      '  User fixture',
      `  IdentityFile "${keyPath.split(path.sep).join('/')}"`,
      '',
    ].join('\n'),
    { mode: 0o600 },
  );

  const keyStore = createProfileHostKeyStore(profileDir, () => () => {});
  await keyStore.pin(`127.0.0.1:${sshPort}`, fingerprint, null, () => true);

  await prepareLocalProfileSession(profileDir);

  const manager = createHostGhostManager({ userDataDir: profileDir, ownerId: LOCAL_OWNER });
  const zip = new JSZip();
  zip.file(
    'ghost.json',
    JSON.stringify({
      schemaVersion: 3,
      minCindyVersion: '0.1.61',
      id: 'docs-ssh-probe',
      name: 'Docs SSH Probe',
      kind: 'chip',
      version: '1.0.0',
      entry: 'main.js',
      fs: true,
      node: { entry: 'worker.cjs', protocol: 'json-rpc-stdio', lifecycle: 'resident' },
      agent: { hostTools: ['discovery', 'docs', 'ssh'] },
      tools: [{ name: 'probe', description: 'Verify docs and ssh host tools', parameters: { type: 'object' } }],
    }),
  );
  zip.file('main.js', 'cindy.onHostMessage(() => {});');
  zip.file(
    'worker.cjs',
    `const fs = require('node:fs');
const path = require('node:path');
(async () => {
  const out = {};
  try {
    out.caps = await cindy.host.call('cindy_helper', 'host_services', {});
    out.makeXlsx = await cindy.host.call('cindy_docs', 'make_xlsx', {
      outPath: 'documents/real-host.xlsx',
      sheets: [{ name: 'Data', header: ['K', 'V'], rows: [['host', 123]] }],
    });
    out.readSheet = await cindy.host.call('cindy_docs', 'read_sheet', {
      path: 'documents/real-host.xlsx',
    });
    out.renderOffline = await cindy.host.call('cindy_docs', 'render_pdf', {
      html: '<h1>No Desktop PDF</h1>',
      outPath: 'documents/offline.pdf',
    });
    out.sshList = await cindy.host.call('cindy_ssh', 'ssh_list_hosts', {});
    out.sshExec = await cindy.host.call('cindy_ssh', 'ssh_exec', {
      host: 'fixture',
      command: 'echo real-host-ok',
    });
  } catch (error) {
    out.error = String(error);
  }
  const target = path.join(__dirname, 'probe-result.json');
  const tmp = target + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
  fs.renameSync(tmp, target);
})();
require('node:readline').createInterface({ input: process.stdin }).on('line', () => {});
`,
  );
  const archivePath = path.join(root, 'docs-ssh-probe.cindy');
  fs.writeFileSync(archivePath, await zip.generateAsync({ type: 'nodebuffer' }));
  const installed = await manager.install(archivePath, { namespace: null });
  assert.ok('ghost' in installed && installed.ghost, JSON.stringify(installed));
  const probeResultPath = path.join(installed.ghost.dir, 'probe-result.json');
  manager.disposeNotificationIndex();

  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const owner = { dataOwnerId: LOCAL_OWNER, ownerGeneration: 0 };
  const relay = createTestWindowKeyRelay(spki);

  const supervisor = createHostMaintenanceSupervisor({
    profileDir,
    ownerId: LOCAL_OWNER,
    args: realMainArgs(),
    cwd: hostDir,
    env,
    windowKeyRelay: relay,
    timeoutMs: 120_000,
    verifyLiveEndpoint: async () => true,
  });
  t.after(() => supervisor.dispose());

  const host = await supervisor.startInitialHost();
  const ready = await waitForRuntimeState(profileDir, host.instanceId, ['ready']);
  assert.equal(ready.runtime?.state, 'ready');

  const client = await connectRealHostClient({
    t,
    profileDir,
    baseUrl: host.baseUrl,
    instanceId: host.instanceId,
    privateKey,
    owner,
    pickDialog: async () => ({ canceled: true, filePaths: [] }),
    autoConfirm: true,
  });

  for (const serverName of ['cindy_docs', 'cindy_ssh']) {
    const reserveCheck = await client.invoke('maker:mcp:custom:update', [
      { id: serverName, name: serverName, transport: 'http', url: 'https://example.invalid/mcp' },
    ]);
    assert.equal(reserveCheck.status, 400, `${serverName}: ${JSON.stringify(reserveCheck)}`);
    assert.match(reserveCheck.body.error?.message ?? '', /reserved by a builtin or engine MCP server/i);
  }

  const pluginsList = await client.invoke<Array<{ id: string; available?: boolean }>>('maker:plugins:list', [
    workspaceDir,
    false,
    { botId: 'probe-bot', agentKind: 'claude-code' },
  ]);
  assert.equal(pluginsList.status, 200, JSON.stringify(pluginsList));
  const listed = Array.isArray(pluginsList.body.result) ? pluginsList.body.result : [];
  assert.equal(listed.find((p) => p.id === 'docs')?.available, true, JSON.stringify(listed));
  assert.equal(listed.find((p) => p.id === 'ssh')?.available, true, JSON.stringify(listed));

  const raw = await waitForFile<Record<string, any>>(probeResultPath);
  assert.equal(raw.error, undefined, JSON.stringify(raw));

  const caps = parseToolText(raw.caps) as { ok?: boolean; services?: Array<{ group: string; available: boolean; tools: string[] }> };
  assert.equal(caps?.ok, true, JSON.stringify(raw.caps));
  const docsSvc = caps.services?.find((s) => s.group === 'docs');
  const sshSvc = caps.services?.find((s) => s.group === 'ssh');
  assert.equal(docsSvc?.available, true, JSON.stringify(docsSvc));
  assert.deepEqual([...docsSvc!.tools].sort(), ['inspect_pdf', 'make_docx', 'make_pptx', 'make_xlsx', 'read_sheet', 'render_pdf']);
  assert.equal(sshSvc?.available, true, JSON.stringify(sshSvc));
  assert.equal(sshSvc!.tools.includes('ssh_exec'), true);
  assert.equal(sshSvc!.tools.includes('ssh_list_hosts'), true);

  assert.notEqual(raw.makeXlsx?.isError, true, JSON.stringify(raw.makeXlsx));
  assert.notEqual(raw.readSheet?.isError, true, JSON.stringify(raw.readSheet));
  assert.match(JSON.stringify(raw.readSheet), /123/);

  assert.equal(raw.renderOffline?.isError, true, JSON.stringify(raw.renderOffline));
  assert.match(JSON.stringify(raw.renderOffline), /桌面版/);

  const sshList = parseToolText(raw.sshList) as { hosts?: Array<{ id: string }> };
  assert.notEqual(raw.sshList?.isError, true, JSON.stringify(raw.sshList));
  assert.equal(sshList?.hosts?.some((h) => h.id === 'fixture'), true, JSON.stringify(raw.sshList));

  const sshExec = parseToolText(raw.sshExec) as { exitCode?: number; stdout?: string };
  assert.notEqual(raw.sshExec?.isError, true, JSON.stringify(raw.sshExec));
  assert.equal(sshExec?.exitCode, 0, JSON.stringify(raw.sshExec));
  assert.equal(sshExec?.stdout, 'real-host-ssh:echo real-host-ok');
  assert.equal(sshCommands.includes('echo real-host-ok'), true);
});

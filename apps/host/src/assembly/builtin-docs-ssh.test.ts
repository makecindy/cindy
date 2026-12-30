import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { afterEach, beforeEach, type TestContext } from 'node:test';
import { createRequire } from 'node:module';
import { WebSocket, WebSocketServer } from 'ws';
import { generateOpenSshEd25519KeyPair } from '@cindy/maker-remote-ssh';
import { setSessionPathAuthorizer } from '@cindy/mcps';
import { createHostPlatformRpc } from '@cindy/maker-shared/host-platform-rpc';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createDocsOutputWriter, type DocsOutputWriterChildLike } from '../../../desktop/src/main/doc-tools/docsOutputWriterCore.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { createPluginRegistry, resetPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createProfileHoldNotifier, holdError, type ProfileHold } from '../agent/profile-hold.js';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
import { createHostSshRuntime } from '../ssh/runtime.js';
import { createHostBuiltinDocsProvider, type HostDocsOutputWriterChildLike } from './builtin-docs.js';
import { createHostBuiltinSshProvider } from './builtin-ssh.js';
import { hostReviewPdf } from './review/pdf.js';
import { collectRetiredPdfWorkspaces } from './review/pdf-workspace.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { reviewPdfFixture } from '../../scripts/host-package-pdf.js';

const mcpsRequire = createRequire(new URL('../../../packages/lizi-mcps/package.json', import.meta.url));
const { Client } = mcpsRequire('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = mcpsRequire('@modelcontextprotocol/sdk/inMemory.js');
const sshRequire = createRequire(new URL('../../../packages/maker-remote-ssh/package.json', import.meta.url));
const ssh2 = sshRequire('ssh2');

const [HOST_KEY, CLIENT_KEY] = await Promise.all([
  generateOpenSshEd25519KeyPair('builtin-docs-ssh-host'),
  generateOpenSshEd25519KeyPair('builtin-docs-ssh-client'),
]);

const STUCK_MS = 120_000;
let watchdog: NodeJS.Timeout | undefined;

function liveHandles() {
  const handles = (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  return handles.map((handle) => {
    const item = handle as {
      constructor?: { name?: string };
      pid?: number;
      spawnargs?: string[];
      exitCode?: number | null;
      killed?: boolean;
      localPort?: number;
      remotePort?: number;
      readyState?: string;
      destroyed?: boolean;
    };
    const kind = item.constructor?.name ?? typeof handle;
    if (kind === 'ChildProcess') {
      const args = (item.spawnargs ?? []).slice(1, 6).map((arg) => path.basename(String(arg)).slice(0, 60));
      return `ChildProcess pid=${item.pid} exit=${item.exitCode ?? 'none'} killed=${item.killed} args=${JSON.stringify(args)}`;
    }
    if (kind === 'Socket') {
      return `Socket local=${item.localPort ?? '-'} remote=${item.remotePort ?? '-'} ${item.readyState ?? ''}${item.destroyed ? ' destroyed' : ''}`;
    }
    return kind;
  }).join('; ') || 'none';
}

function phase(name: string) {
  clearTimeout(watchdog);
  // real-wait: bounds a stuck file on Windows CI so it fails with its phase instead of hanging the shard
  watchdog = setTimeout(() => {
    process.stderr.write(`[docs-ssh-diag] stuck ${STUCK_MS} ms after "${name}"; resources ${process.getActiveResourcesInfo().join(',')}; handles ${liveHandles()}\n`);
    process.exit(1);
  }, STUCK_MS);
  watchdog.unref();
}

beforeEach((t) => phase(`start ${t.name}`));
afterEach((t) => phase(`end ${t.name}`));

function parseToolText(result: { content: Array<{ type: string; text?: string }> }): Record<string, any> {
  const text = result.content.find((part) => part.type === 'text')?.text ?? '{}';
  return JSON.parse(text);
}

async function connectMcpServer(t: TestContext, server: any) {
  const client = new Client({ name: 'builtin-docs-ssh-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  });
  return client;
}

async function connectFakePlatformDesktop(
  t: TestContext,
  bridge: ReturnType<typeof createPlatformClientBridge>,
  onRenderPdf: (op: Record<string, any>, signal: AbortSignal) => Promise<{ pdfBase64: string; fontsReady: boolean }>,
  options: { docsRenderPdf?: boolean } = {},
) {
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 32 * 1024 * 1024 });
  await once(wss, 'listening');
  t.after(() => new Promise<void>((resolve) => {
    phase('closing the fake desktop WebSocket server');
    for (const client of wss.clients) client.terminate();
    wss.close(() => resolve());
  }));
  const accepted = new Promise<void>((resolve, reject) => {
    wss.once('connection', (serverSocket) => {
      bridge.accept(serverSocket).then(resolve, reject);
    });
  });
  const port = (wss.address() as { port: number }).port;
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const rpc = createHostPlatformRpc(socket, {
    assertCurrent() {},
    async execute(value, signal) {
      const op = value as Record<string, any>;
      if (op.method === 'identity') {
        return {
          protocol: 1,
          id: 'fake-desktop-peer',
          pid: process.pid,
          frozen: false,
          ...(options.docsRenderPdf !== false ? { docsRenderPdf: true } : {}),
        };
      }
      if (op.method === 'docs.renderPdf') {
        return onRenderPdf(op, signal);
      }
      throw new Error(`Unexpected platform method: ${String(op.method)}`);
    },
  });
  await once(socket, 'open');
  t.after(() => {
    rpc.close();
    socket.terminate();
  });
  await accepted;
  return { socket, rpc };
}

test('Host cindy_docs lists all 6 tools, executes 5 natively in Node, and bridges render_pdf through platformClient', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  t.after(async () => {
    setSessionPathAuthorizer(undefined);
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-owner-1';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);

  let ownerCurrent = true;
  let hold: ProfileHold | null = null;
  let holdGen = 0;
  const holds = createProfileHoldNotifier();
  const guests = new Set<string>();
  const blockedCallers = new Set<string>();
  let bridge: ReturnType<typeof createPlatformClientBridge> | null = createPlatformClientBridge({
    ownerId,
    assertCurrent() {
      if (!ownerCurrent) throw new Error('OWNER_SCOPE_CHANGED');
    },
  });
  t.after(() => bridge?.close());

  const docsBundle = createHostBuiltinDocsProvider({
    current: () => ownerCurrent,
    profileHold: () => hold,
    profileHoldGeneration: () => holdGen,
    onProfileHold: (listener) => holds.subscribe(listener),
    isSharedGuest: (id) => Boolean(id && guests.has(id)),
    isCallerBlocked: (id) => Boolean(id && blockedCallers.has(id)),
    platformClient: () => bridge,
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => docsBundle.close());

  assert.equal(docsBundle.providers.length, 1);
  const provider = docsBundle.providers[0]!;
  assert.equal(provider.name, 'cindy_docs');

  const ownerCtx = {
    sessionId: 'sess-owner',
    sessionInstanceId: 'inst-1',
    agentKind: 'claude-code' as const,
    workingDir: workDir,
  };
  assert.equal(provider.isEnabled?.(ownerCtx), true);

  const server = (provider.toClaudeSdkConfig(ownerCtx) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const listed = await client.listTools();
  const names = listed.tools.map((entry: { name: string }) => entry.name).sort();
  assert.deepEqual(names, ['inspect_pdf', 'make_docx', 'make_pptx', 'make_xlsx', 'read_sheet', 'render_pdf']);

  phase('writing documents through the isolated writer child');
  const docxRes = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/report.docx', title: 'Host Docs', markdown: '# Hello\n\nBody text.' },
  }));
  assert.equal(docxRes.ok, true, JSON.stringify(docxRes));
  const docxStat = await fs.stat(path.join(workDir, 'documents/report.docx'));
  assert.ok(docxStat.size > 100);

  const pptxRes = parseToolText(await client.callTool({
    name: 'make_pptx',
    arguments: {
      outPath: 'documents/deck.pptx',
      title: 'Host Deck',
      slides: [{ layout: 'cover', title: 'Host Deck', subtitle: 'Node Host' }],
    },
  }));
  assert.equal(pptxRes.ok, true, JSON.stringify(pptxRes));
  assert.ok((await fs.stat(path.join(workDir, 'documents/deck.pptx'))).size > 100);

  const xlsxRes = parseToolText(await client.callTool({
    name: 'make_xlsx',
    arguments: {
      outPath: 'documents/data.xlsx',
      sheets: [{ name: 'Summary', header: ['Item', 'Count'], rows: [['Docs', 6], ['SSH', 7]] }],
    },
  }));
  assert.equal(xlsxRes.ok, true, JSON.stringify(xlsxRes));

  const readRes = parseToolText(await client.callTool({
    name: 'read_sheet',
    arguments: { path: 'documents/data.xlsx' },
  }));
  assert.equal(readRes.ok, true, JSON.stringify(readRes));
  assert.match(JSON.stringify(readRes), /Docs/);
  assert.match(JSON.stringify(readRes), /SSH/);

  const samplePdfBytes = reviewPdfFixture();
  await fs.writeFile(path.join(workDir, 'documents/sample.pdf'), samplePdfBytes);
  const inspectRes = parseToolText(await client.callTool({
    name: 'inspect_pdf',
    arguments: { path: 'documents/sample.pdf' },
  }));
  assert.equal(inspectRes.ok, true, JSON.stringify(inspectRes));
  assert.equal(inspectRes.numPages, 1);
  assert.match(inspectRes.pages[0].textPreview, /Host PDF package/);

  const disconnectedPdfRes = parseToolText(await client.callTool({
    name: 'render_pdf',
    arguments: { html: '<h1>Offline</h1>', outPath: 'documents/offline.pdf' },
  }));
  assert.equal(disconnectedPdfRes.ok, false, JSON.stringify(disconnectedPdfRes));
  assert.match(JSON.stringify(disconnectedPdfRes), /桌面版/);
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/offline.pdf')));

  let renderAborted = false;
  let blockRender: (() => void) | null = null;
  let renderStarted: (() => void) | null = null;
  await connectFakePlatformDesktop(t, bridge, async (_op, signal) => {
    if (blockRender) {
      signal.addEventListener('abort', () => { renderAborted = true; }, { once: true });
      renderStarted?.();
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(new Error('aborted')); return; }
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        blockRender = resolve;
      });
    }
    return { pdfBase64: Buffer.from(samplePdfBytes).toString('base64'), fontsReady: true };
  });

  const connectedPdfRes = parseToolText(await client.callTool({
    name: 'render_pdf',
    arguments: { html: '<h1>Online</h1>', outPath: 'documents/online.pdf' },
  }));
  assert.equal(connectedPdfRes.ok, true, JSON.stringify(connectedPdfRes));
  assert.ok((await fs.stat(path.join(workDir, 'documents/online.pdf'))).size > 100);

  const outsideFile = path.join(outsideDir, 'outside.xlsx');
  let seenInstanceId: string | undefined;
  setSessionPathAuthorizer(async (request) => {
    seenInstanceId = request.sessionInstanceId;
    return { allowed: false, reason: '未授权工作目录外写入' };
  });
  const deniedOutside = parseToolText(await client.callTool({
    name: 'make_xlsx',
    arguments: { outPath: outsideFile, sheets: [{ name: 'S', header: ['A'], rows: [[1]] }] },
  }));
  assert.equal(deniedOutside.ok, false);
  assert.equal(deniedOutside.errorCode, 'PATH_NOT_ALLOWED');
  assert.equal(seenInstanceId, 'inst-1');
  await assert.rejects(() => fs.stat(outsideFile));

  let grantValid = true;
  setSessionPathAuthorizer(async () => ({ allowed: true, isCurrent: () => grantValid }));
  const allowedOutside = parseToolText(await client.callTool({
    name: 'make_xlsx',
    arguments: { outPath: outsideFile, sheets: [{ name: 'S', header: ['A'], rows: [[42]] }] },
  }));
  assert.equal(allowedOutside.ok, true, JSON.stringify(allowedOutside));
  assert.ok((await fs.stat(outsideFile)).size > 100);

  grantValid = false;
  const revokedOutside = parseToolText(await client.callTool({
    name: 'make_xlsx',
    arguments: { outPath: path.join(outsideDir, 'revoked.xlsx'), sheets: [{ name: 'S', header: ['A'], rows: [[1]] }] },
  }));
  assert.equal(revokedOutside.ok, false);
  assert.equal(revokedOutside.errorCode, 'PATH_NOT_ALLOWED');
  await assert.rejects(() => fs.stat(path.join(outsideDir, 'revoked.xlsx')));

  const remoteServer = (provider.toClaudeSdkConfig({
    ...ownerCtx,
    remoteHostId: 'remote-box',
  }) as { instance: any }).instance;
  const remoteClient = await connectMcpServer(t, remoteServer);
  const remoteDocx = parseToolText(await remoteClient.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/remote-must-not-write.docx', markdown: 'remote' },
  }));
  assert.equal(remoteDocx.ok, false);
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/remote-must-not-write.docx')));

  blockedCallers.add('sess-owner');
  const blockedDocx = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/non-owner.docx', markdown: 'blocked' },
  }));
  assert.equal(blockedDocx.ok, false);
  assert.equal(blockedDocx.errorCode, 'PERMISSION_DENIED');
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/non-owner.docx')));
  blockedCallers.delete('sess-owner');

  guests.add('sess-owner');
  assert.equal(provider.isEnabled?.(ownerCtx), false);
  const guestDocx = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/guest.docx', markdown: 'blocked' },
  }));
  assert.equal(guestDocx.ok, false);
  assert.equal(guestDocx.errorCode, 'PERMISSION_DENIED');
  const guestRead = parseToolText(await client.callTool({
    name: 'read_sheet',
    arguments: { path: 'documents/data.xlsx' },
  }));
  assert.equal(guestRead.ok, false);
  assert.equal(guestRead.errorCode, 'PERMISSION_DENIED');
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/guest.docx')));
  guests.delete('sess-owner');

  const waitRenderStart = new Promise<void>((resolve) => { renderStarted = resolve; });
  blockRender = () => {};
  const inflightPdf = client.callTool({
    name: 'render_pdf',
    arguments: { html: '<h1>Inflight</h1>', outPath: 'documents/inflight-hold.pdf' },
  });
  await waitRenderStart;
  hold = 'Profile handed to Desktop';
  holdGen += 1;
  holds.notify();
  const inflightRes = parseToolText(await inflightPdf);
  assert.equal(inflightRes.ok, false, JSON.stringify(inflightRes));
  assert.equal(renderAborted, true);
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/inflight-hold.pdf')));

  const heldDocx = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/held.docx', markdown: 'should not write' },
  }));
  assert.equal(heldDocx.ok, false);
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/held.docx')));

  hold = null;
  ownerCurrent = false;
  await docsBundle.close();
  const afterSwitch = parseToolText(await client.callTool({
    name: 'read_sheet',
    arguments: { path: 'documents/data.xlsx' },
  }));
  assert.equal(afterSwitch.ok, false);
  assert.equal(afterSwitch.errorCode, 'OWNER_SCOPE_CHANGED');
});

test('Host cindy_ssh reuses hostSsh pool, manages hosts, enforces guest/hold/account-switch guards', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-ssh-')));
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });
  const profileDir = path.join(root, 'profile');
  const homeDir = path.join(root, 'home');
  const sshDir = path.join(homeDir, '.ssh');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(sshDir, { recursive: true, mode: 0o700 });
  const keyPath = path.join(sshDir, 'id_fixture');
  await fs.writeFile(keyPath, CLIENT_KEY.privateKey, { mode: 0o600 });

  let execCount = 0;
  let holdExecChannel: any = null;
  let holdExecStarted: (() => void) | null = null;
  let holdExecSignalled = false;
  const clientPub = ssh2.utils.parseKey(CLIENT_KEY.publicKey);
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
      const session = accept();
      session.on('signal', () => { holdExecSignalled = true; });
      session.on('exec', (allow: any, _deny: any, info: { command: string }) => {
        execCount += 1;
        const ch = allow();
        if (info.command.includes('hang-until-hold')) {
          holdExecChannel = ch;
          ch.on('signal', () => { holdExecSignalled = true; });
          ch.on('end', () => { holdExecSignalled = true; });
          ch.on('close', () => { holdExecSignalled = true; });
          holdExecStarted?.();
          return;
        }
        ch.write(`ok:${info.command}`);
        ch.exit(0);
        ch.end();
      });
    });
  });
  sshServer.listen(0, '127.0.0.1');
  await once(sshServer, 'listening');
  const port = (sshServer.address() as { port: number }).port;
  const fingerprint = `SHA256:${createHash('sha256').update(ssh2.utils.parseKey(HOST_KEY.publicKey).getPublicSSH()).digest('base64').replace(/=+$/, '')}`;

  const userConfig = path.join(sshDir, 'config');
  const managedConfig = path.join(sshDir, 'cindy.conf');
  await fs.writeFile(userConfig, [
    'Include cindy.conf',
    '',
    'Host fixture',
    '  # xdt-maker:auth=key',
    '  HostName 127.0.0.1',
    `  Port ${port}`,
    '  User fixture',
    `  IdentityFile "${keyPath.split(path.sep).join('/')}"`,
    '',
  ].join('\n'), { mode: 0o600 });

  const ownerId = 'ssh-owner-1';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);

  let ownerCurrent = true;
  let hold: ProfileHold | null = null;
  let holdGen = 0;
  const holds = createProfileHoldNotifier();
  const guests = new Set<string>();
  const blockedCallers = new Set<string>();
  const retired = new AbortController();
  const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: 1 };
  const lease = {
    profile: await fs.realpath(profileDir),
    assertCurrent() {
      if (!ownerCurrent || hold) throw new Error('lease retired');
      retired.signal.throwIfAborted();
    },
  };

  const sshRuntime = createHostSshRuntime(
    {
      profileDir,
      owner: () => ownerStamp,
      db: () => fakeDb,
      isOwnerBoundaryPending: () => !ownerCurrent,
      profileHold: () => hold,
      holdGeneration: () => holdGen,
      configFiles: { user: userConfig, managed: managedConfig },
      requestWindow: async () => ({ answer: true, assertCurrent() {} }),
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    },
    {
      homeDir,
      profileDir,
      deviceRecord: path.join(profileDir, 'ssh-device-access.json'),
      controlDisabled: () => true,
      gateway: () => null,
      maker: () => undefined,
      busy: () => false,
      publish() {},
      bundle: { cc: '', pi: '' },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    },
  );
  await sshRuntime.pool.directory.pinFirst(`127.0.0.1:${port}`, fingerprint, () => {});

  const taskWriteAdmission = {
    readOwnerStamp: () => ownerStamp,
    isOwnerBoundaryPending: () => !ownerCurrent,
    profileHoldGeneration: () => holdGen,
    assertWritable() {
      if (!ownerCurrent) throw new Error('OWNER_SCOPE_CHANGED');
      if (hold) throw holdError(hold);
    },
  };

  const sshBundle = createHostBuiltinSshProvider({
    profileDir,
    homeDir,
    current: () => ownerCurrent,
    profileHold: () => hold,
    profileHoldGeneration: () => holdGen,
    onProfileHold: (listener) => holds.subscribe(listener),
    isSharedGuest: (id) => Boolean(id && guests.has(id)),
    isCallerBlocked: (id) => Boolean(id && blockedCallers.has(id)),
    getSshRuntime: () => sshRuntime,
    ensureManagement: () => sshRuntime.management ?? sshRuntime.takeOwnership(lease, retired.signal),
    admission: () => lease,
    taskWriteAdmission,
    noSessionReferences() {},
    captureLaunchFence: () => ({ profileDirs: [], assertCurrent() {} }),
    getPluginRegistry: createPluginRegistry,
  });

  t.after(async () => {
    phase('closing the SSH runtime');
    sshBundle.close();
    retired.abort();
    await sshRuntime.close().catch(() => {});
    phase('closing the fake SSH server');
    for (const connection of sshConnections) connection.end();
    await new Promise<void>((resolve) => sshServer.close(() => resolve()));
  });

  assert.equal(sshBundle.providers.length, 1);
  const provider = sshBundle.providers[0]!;
  assert.equal(provider.name, 'cindy_ssh');

  const ownerCtx = {
    sessionId: 'sess-ssh-owner',
    sessionInstanceId: 'inst-ssh-1',
    agentKind: 'claude-code' as const,
    workingDir: root,
  };
  assert.equal(provider.isEnabled?.(ownerCtx), true);

  const server = (provider.toClaudeSdkConfig(ownerCtx) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const listToolsRes = parseToolText(await client.callTool({
    name: 'list_tools',
    arguments: { category: 'ssh' },
  }));
  assert.equal(listToolsRes.ok, true);
  assert.deepEqual(
    listToolsRes.tools.map((entry: { name: string }) => entry.name),
    ['ssh_list_hosts', 'ssh_host_status', 'ssh_exec', 'ssh_add_host', 'ssh_reload_config', 'ssh_update_host', 'ssh_remove_host'],
  );

  const hostsRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_list_hosts', args: {} },
  }));
  assert.equal(hostsRes.ok, true, JSON.stringify(hostsRes));
  assert.equal(hostsRes.hosts.some((h: { id: string }) => h.id === 'fixture'), true);

  const execRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'fixture', command: 'echo hello-host-ssh' } },
  }));
  assert.equal(execRes.ok, true, JSON.stringify(execRes));
  assert.equal(execRes.exitCode, 0);
  assert.equal(execRes.stdout, 'ok:echo hello-host-ssh');
  assert.equal(sshRuntime.pool.get('fixture')?.getStatus(), 'ready');

  const addRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'ssh_add_host',
      args: { alias: 'managed-box', hostname: '127.0.0.1', port, user: 'fixture', authMethod: 'key', identityFile: keyPath, displayName: 'Managed Box' },
    },
  }));
  assert.equal(addRes.ok, true, JSON.stringify(addRes));
  assert.equal(addRes.added, true);
  assert.equal(addRes.connected, true);

  const updateRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_update_host', args: { id: 'managed-box', displayName: 'Renamed Box' } },
  }));
  assert.equal(updateRes.ok, true, JSON.stringify(updateRes));
  assert.equal(updateRes.host.displayName, 'Renamed Box');

  const removeRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_remove_host', args: { id: 'managed-box' } },
  }));
  assert.equal(removeRes.ok, true, JSON.stringify(removeRes));
  assert.equal(removeRes.removed, true);

  blockedCallers.add('sess-ssh-owner');
  const beforeBlockedExec = execCount;
  const blockedExec = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'fixture', command: 'non-owner-blocked' } },
  }));
  assert.equal(blockedExec.ok, false);
  assert.equal(blockedExec.errorCode, 'PERMISSION_DENIED');
  assert.equal(execCount, beforeBlockedExec);
  blockedCallers.delete('sess-ssh-owner');

  guests.add('sess-ssh-owner');
  assert.equal(provider.isEnabled?.(ownerCtx), false);
  const beforeGuestExec = execCount;
  const guestExec = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'fixture', command: 'should-not-run' } },
  }));
  assert.equal(guestExec.ok, false);
  assert.equal(guestExec.errorCode, 'PERMISSION_DENIED');
  assert.equal(execCount, beforeGuestExec);
  guests.delete('sess-ssh-owner');

  const waitHoldExec = new Promise<void>((resolve) => { holdExecStarted = resolve; });
  phase('in-flight ssh_exec until the profile hold');
  const inflightExec = client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'fixture', command: 'hang-until-hold' } },
  });
  await waitHoldExec;
  hold = 'Profile handed to Desktop';
  holdGen += 1;
  holds.notify();
  const inflightExecRes = parseToolText(await inflightExec);
  assert.equal(inflightExecRes.ok, false, JSON.stringify(inflightExecRes));
  assert.equal(inflightExecRes.errorCode, 'RESULT_UNKNOWN', JSON.stringify(inflightExecRes));
  assert.match(inflightExecRes.data?.hint ?? '', /核对/);
  if (!holdExecSignalled && holdExecChannel) {
    const waitSignal = AbortSignal.timeout(2_000);
    await Promise.race([
      once(holdExecChannel, 'close', { signal: waitSignal }),
      once(holdExecChannel, 'signal', { signal: waitSignal }),
    ]).catch(() => {});
  }
  assert.equal(holdExecSignalled, true);
  holdExecChannel?.end();

  const heldAdd = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: {
      name: 'ssh_add_host',
      args: { alias: 'held-box', hostname: '127.0.0.1', port, user: 'fixture', authMethod: 'key', identityFile: keyPath },
    },
  }));
  assert.equal(heldAdd.ok, false);

  hold = null;
  holdExecSignalled = false;
  holdExecChannel = null;
  const waitSwitchExec = new Promise<void>((resolve) => { holdExecStarted = resolve; });
  phase('in-flight ssh_exec until the account switch');
  const inflightSwitchExec = client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'fixture', command: 'hang-until-hold' } },
  });
  await waitSwitchExec;
  ownerCurrent = false;
  sshBundle.close();
  const inflightSwitchRes = parseToolText(await inflightSwitchExec);
  assert.equal(inflightSwitchRes.ok, false, JSON.stringify(inflightSwitchRes));
  assert.equal(inflightSwitchRes.errorCode, 'RESULT_UNKNOWN', JSON.stringify(inflightSwitchRes));
  assert.match(inflightSwitchRes.data?.hint ?? '', /核对/);
  holdExecChannel?.end();

  const afterSwitch = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_list_hosts', args: {} },
  }));
  assert.equal(afterSwitch.ok, false);
  assert.equal(afterSwitch.errorCode, 'OWNER_SCOPE_CHANGED');
});

test('Host cindy_ssh delivers completed ssh_exec result faithfully even if hold fires as exec finishes', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-ssh-complete-')));
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(profileDir, { recursive: true });
  const ownerId = 'ssh-complete-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  let hold: ProfileHold | null = null;
  let holdGen = 0;
  const holds = createProfileHoldNotifier();
  const snapshot = {
    config: { id: 'box', hostname: '127.0.0.1', port: 22, user: 'u', authMethod: 'key' as const, displayName: 'Box' },
    status: 'ready' as const,
  };
  const fakeRemote = {
    config: snapshot.config,
    async exec(_cmd: string, opts?: { beforeDispatch?: () => void }) {
      opts?.beforeDispatch?.();
      hold = 'Profile handed to Desktop';
      holdGen += 1;
      holds.notify();
      return { exitCode: 0, signal: null, stdout: 'completed-before-hold', stderr: '', truncated: false };
    },
  };
  const fakeRuntime = {
    pool: {
      directory: { list: () => [snapshot] },
      get: (id: string) => (id === 'box' ? fakeRemote : undefined),
      connectForExplicitAction: async () => {},
      assertReplyIdentity: () => {},
    },
    management: {
      withCaller: async (_check: () => void, fn: () => Promise<unknown>) => fn(),
      list: async () => ({ hosts: [snapshot], diagnostic: null, warningCount: 0 }),
      reload: async () => ({ hosts: [snapshot], diagnostic: null, warningCount: 0 }),
    },
  } as any;

  const sshBundle = createHostBuiltinSshProvider({
    profileDir,
    current: () => true,
    profileHold: () => hold,
    profileHoldGeneration: () => holdGen,
    onProfileHold: (listener) => holds.subscribe(listener),
    isSharedGuest: () => false,
    getSshRuntime: () => fakeRuntime,
    ensureManagement: () => fakeRuntime.management,
    admission: () => null,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => holdGen,
      assertWritable() {},
    },
    noSessionReferences() {},
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => sshBundle.close());

  const server = (sshBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-complete',
    sessionInstanceId: 'inst-complete',
    agentKind: 'claude-code',
    workingDir: root,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const res = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'box', command: 'echo done' } },
  }));
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.exitCode, 0);
  assert.equal(res.stdout, 'completed-before-hold');
});

test('Host cindy_docs aborts in-flight writeDocsOutput child process and inspect_pdf immediately on profile hold', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-hold-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-hold-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);

  let hold: ProfileHold | null = null;
  let holdGen = 0;
  const holds = createProfileHoldNotifier();
  let childKilled = false;
  let childPosted = false;
  const childStarted = Promise.withResolvers<void>();
  const fakeWrite = createDocsOutputWriter((): DocsOutputWriterChildLike => {
    const emitter = new EventEmitter();
    queueMicrotask(() => {
      emitter.emit('message', { type: 'ready' });
    });
    return {
      postMessage() {
        childPosted = true;
        childStarted.resolve();
      },
      on(event, listener) {
        emitter.on(event, listener);
      },
      kill() {
        childKilled = true;
        return true;
      },
      stderr: null,
    };
  });

  let inspectAborted = false;
  const inspectStarted = Promise.withResolvers<void>();
  const docsBundle = createHostBuiltinDocsProvider({
    current: () => true,
    profileHold: () => hold,
    profileHoldGeneration: () => holdGen,
    onProfileHold: (listener) => holds.subscribe(listener),
    isSharedGuest: () => false,
    platformClient: () => null,
    writeDocsOutput: fakeWrite,
    reviewPdf: {
      inspector: (signal) => async () => {
        inspectStarted.resolve();
        await new Promise<void>((_resolve, reject) => {
          if (signal.aborted) {
            inspectAborted = true;
            reject(signal.reason ?? new Error('aborted'));
            return;
          }
          signal.addEventListener('abort', () => {
            inspectAborted = true;
            reject(signal.reason ?? new Error('aborted'));
          }, { once: true });
        });
        throw new Error('unreachable');
      },
    },
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => docsBundle.close());

  const server = (docsBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-hold',
    sessionInstanceId: 'inst-hold',
    agentKind: 'claude-code',
    workingDir: workDir,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const pendingWrite = client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/aborted-write.docx', markdown: '# Hold' },
  });
  await childStarted.promise;
  assert.equal(childPosted, true);
  hold = 'Profile handed to Desktop';
  holdGen += 1;
  holds.notify();
  const writeRes = await pendingWrite;
  assert.equal(writeRes.isError, true, JSON.stringify(writeRes));
  assert.equal(childKilled, true);
  await assert.rejects(() => fs.stat(path.join(workDir, 'documents/aborted-write.docx')));

  hold = null;
  await fs.writeFile(path.join(workDir, 'sample.pdf'), reviewPdfFixture());
  const pendingInspect = client.callTool({
    name: 'inspect_pdf',
    arguments: { path: 'sample.pdf' },
  });
  await inspectStarted.promise;
  hold = 'Profile handed to Desktop';
  holdGen += 1;
  holds.notify();
  const inspectRes = await pendingInspect;
  assert.equal(inspectRes.isError, true, JSON.stringify(inspectRes));
  assert.equal(inspectAborted, true);
});

test('Host cindy_ssh distinguishes pre-dispatch abort from post-dispatch RESULT_UNKNOWN', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-ssh-dispatch-')));
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(profileDir, { recursive: true });
  const ownerId = 'ssh-dispatch-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  let ownerCurrent = true;
  let hold: ProfileHold | null = null;
  let holdGen = 0;
  const holds = createProfileHoldNotifier();
  let mode: 'pre-hold' | 'pre-switch' | 'post-hold' | 'post-pool-swap' | 'post-remote-error' = 'pre-hold';
  let executedCount = 0;
  let closeBundle: (() => void) | null = null;

  const snapshot = {
    config: { id: 'box', hostname: '127.0.0.1', port: 22, user: 'u', authMethod: 'key' as const, displayName: 'Box' },
    status: 'ready' as const,
  };
  let activeRemote: any = null;
  const fakeRemote = {
    config: snapshot.config,
    async exec(_cmd: string, opts?: { signal?: AbortSignal; beforeDispatch?: () => void; beforeInput?: () => void }) {
      if (mode === 'pre-hold') {
        hold = 'Profile handed to Desktop';
        holdGen += 1;
        holds.notify();
        opts?.beforeDispatch?.();
        executedCount += 1;
        return { exitCode: 0, signal: null, stdout: 'unexpected', stderr: '', truncated: false };
      }
      if (mode === 'pre-switch') {
        ownerCurrent = false;
        closeBundle?.();
        opts?.beforeDispatch?.();
        executedCount += 1;
        return { exitCode: 0, signal: null, stdout: 'unexpected', stderr: '', truncated: false };
      }
      opts?.beforeDispatch?.();
      executedCount += 1;
      if (mode === 'post-pool-swap') {
        activeRemote = { config: snapshot.config, exec: async () => ({ exitCode: 0, signal: null, stdout: '', stderr: '', truncated: false }) };
        opts?.beforeInput?.();
        return { exitCode: 0, signal: null, stdout: 'unreachable', stderr: '', truncated: false };
      }
      if (mode === 'post-remote-error') {
        throw new Error('socket hangup');
      }
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(opts?.signal?.reason ?? new Error('aborted'));
        opts?.signal?.addEventListener('abort', onAbort, { once: true });
        hold = 'Profile handed to Desktop';
        holdGen += 1;
        holds.notify();
      });
      return { exitCode: 0, signal: null, stdout: 'unreachable', stderr: '', truncated: false };
    },
  };
  activeRemote = fakeRemote;
  const fakeRuntime = {
    pool: {
      directory: { list: () => [snapshot] },
      get: (id: string) => (id === 'box' ? activeRemote : undefined),
      connectForExplicitAction: async () => {},
      assertReplyIdentity: () => {},
    },
    management: {
      withCaller: async (_check: () => void, fn: () => Promise<unknown>) => fn(),
      list: async () => ({ hosts: [snapshot], diagnostic: null, warningCount: 0 }),
      reload: async () => ({ hosts: [snapshot], diagnostic: null, warningCount: 0 }),
    },
  } as any;

  const sshBundle = createHostBuiltinSshProvider({
    profileDir,
    current: () => ownerCurrent,
    profileHold: () => hold,
    profileHoldGeneration: () => holdGen,
    onProfileHold: (listener) => holds.subscribe(listener),
    isSharedGuest: () => false,
    getSshRuntime: () => fakeRuntime,
    ensureManagement: () => fakeRuntime.management,
    admission: () => null,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: ownerId, ownerGeneration: 1 }),
      isOwnerBoundaryPending: () => !ownerCurrent,
      profileHoldGeneration: () => holdGen,
      assertWritable() {},
    },
    noSessionReferences() {},
    getPluginRegistry: createPluginRegistry,
  });
  closeBundle = () => sshBundle.close();
  t.after(() => sshBundle.close());

  const server = (sshBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-dispatch',
    sessionInstanceId: 'inst-dispatch',
    agentKind: 'claude-code',
    workingDir: root,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  mode = 'pre-hold';
  const preHoldRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'box', command: 'echo never-1' } },
  }));
  assert.equal(preHoldRes.ok, false, JSON.stringify(preHoldRes));
  assert.equal(preHoldRes.errorCode, 'PRECONDITION_FAILED', JSON.stringify(preHoldRes));
  assert.notEqual(preHoldRes.errorCode, 'RESULT_UNKNOWN');
  assert.equal(executedCount, 0);

  hold = null;
  mode = 'post-hold';
  const postHoldRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'box', command: 'echo dispatched' } },
  }));
  assert.equal(postHoldRes.ok, false, JSON.stringify(postHoldRes));
  assert.equal(postHoldRes.errorCode, 'RESULT_UNKNOWN', JSON.stringify(postHoldRes));
  assert.equal(executedCount, 1);

  hold = null;
  mode = 'post-pool-swap';
  const postSwapRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'box', command: 'cat', input: 'payload' } },
  }));
  assert.equal(postSwapRes.ok, false, JSON.stringify(postSwapRes));
  assert.equal(postSwapRes.errorCode, 'RESULT_UNKNOWN', JSON.stringify(postSwapRes));
  assert.equal(executedCount, 2);

  activeRemote = fakeRemote;
  mode = 'post-remote-error';
  const remoteErrRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'box', command: 'echo fail' } },
  }));
  assert.equal(remoteErrRes.ok, false, JSON.stringify(remoteErrRes));
  assert.equal(remoteErrRes.errorCode, 'SSH_CONNECT_FAILED', JSON.stringify(remoteErrRes));
  assert.equal(executedCount, 3);

  hold = null;
  mode = 'pre-switch';
  const preSwitchRes = parseToolText(await client.callTool({
    name: 'call_tool',
    arguments: { name: 'ssh_exec', args: { host: 'box', command: 'echo never-2' } },
  }));
  assert.equal(preSwitchRes.ok, false, JSON.stringify(preSwitchRes));
  assert.equal(preSwitchRes.errorCode, 'OWNER_SCOPE_CHANGED', JSON.stringify(preSwitchRes));
  assert.notEqual(preSwitchRes.errorCode, 'RESULT_UNKNOWN');
  assert.equal(executedCount, 3);
});

test('Host cindy_docs inspect_pdf uses a dedicated PDF runtime isolated from hostReviewPdf', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-pdf-iso-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-pdf-iso-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);

  const samplePdf = reviewPdfFixture();
  await fs.writeFile(path.join(workDir, 'sample.pdf'), samplePdf);

  const docsBundle = createHostBuiltinDocsProvider({
    current: () => true,
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    isSharedGuest: () => false,
    platformClient: () => null,
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => docsBundle.close());

  const server = (docsBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-pdf-iso',
    sessionInstanceId: 'inst-pdf-iso',
    agentKind: 'claude-code',
    workingDir: workDir,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const extractEntered = Promise.withResolvers<void>();
  const releaseExtract = Promise.withResolvers<Uint8Array>();
  const reviewCtrl = new AbortController();
  const reviewJob = hostReviewPdf.extractor(reviewCtrl.signal)(
    async () => {
      extractEntered.resolve();
      return releaseExtract.promise;
    },
    2_000,
    { maxInputBytes: 1024 * 1024, maxPages: 5, timeoutMs: 5_000 },
  );
  await extractEntered.promise;

  phase('inspect_pdf while the review extractor is blocked');
  const inspectWhileReviewBlocked = parseToolText(await client.callTool({
    name: 'inspect_pdf',
    arguments: { path: 'sample.pdf' },
  }));
  assert.equal(inspectWhileReviewBlocked.ok, true, JSON.stringify(inspectWhileReviewBlocked));
  assert.equal(inspectWhileReviewBlocked.numPages, 1);

  phase('review extraction and inspect_pdf in parallel');
  releaseExtract.resolve(samplePdf);
  const [reviewRes, concurrentInspectRes] = await Promise.all([
    reviewJob,
    client.callTool({ name: 'inspect_pdf', arguments: { path: 'sample.pdf' } }),
    collectRetiredPdfWorkspaces(),
  ]);
  assert.match(reviewRes.sections.join('\n'), /Host PDF package/);
  const parsedInspect = parseToolText(concurrentInspectRes);
  assert.equal(parsedInspect.ok, true, JSON.stringify(parsedInspect));
  assert.equal(parsedInspect.numPages, 1);
  await docsBundle.close();
});

test('Host cindy_docs delivers completed writes faithfully on late hold while still blocking post-read account switch', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-post-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  const outsideDir = path.join(root, 'outside');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  t.after(async () => {
    setSessionPathAuthorizer(undefined);
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-post-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  const fakeDb = { userId: ownerId } as any;
  setCurrentDbClient(fakeDb, ownerId);

  let ownerCurrent = true;
  let hold: ProfileHold | null = null;
  let holdGen = 0;
  const holds = createProfileHoldNotifier();

  const docsBundle = createHostBuiltinDocsProvider({
    current: () => ownerCurrent,
    profileHold: () => hold,
    profileHoldGeneration: () => holdGen,
    onProfileHold: (listener) => holds.subscribe(listener),
    isSharedGuest: () => false,
    platformClient: () => null,
    writeDocsOutput: async ({ path: outPath, data }) => {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, data);
      hold = 'Profile handed to Desktop';
      holdGen += 1;
      holds.notify();
    },
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => docsBundle.close());

  const server = (docsBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-post',
    sessionInstanceId: 'inst-post',
    agentKind: 'claude-code',
    workingDir: workDir,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const writeRes = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/already-written.docx', markdown: '# Done' },
  }));
  assert.equal(writeRes.ok, true, JSON.stringify(writeRes));
  assert.ok((await fs.stat(path.join(workDir, 'documents/already-written.docx'))).size > 100);

  hold = null;
  const secretCsv = path.join(outsideDir, 'secret.csv');
  await fs.writeFile(secretCsv, 'key,value\nsecret,top-secret-42\n');
  setSessionPathAuthorizer(async () => {
    ownerCurrent = false;
    void docsBundle.close();
    return { allowed: true };
  });
  const readRes = parseToolText(await client.callTool({
    name: 'read_sheet',
    arguments: { path: secretCsv },
  }));
  assert.equal(readRes.ok, false, JSON.stringify(readRes));
  assert.equal(readRes.errorCode, 'OWNER_SCOPE_CHANGED', JSON.stringify(readRes));
  assert.doesNotMatch(JSON.stringify(readRes), /top-secret-42/);
});

test('Host cindy_docs close() waits for spawned writer child exit, blocks post-close spawns, and is idempotent', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-drain-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-drain-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  setCurrentDbClient({ userId: ownerId } as any, ownerId);

  let forkCount = 0;
  const emitters: EventEmitter[] = [];
  const killSignals: Array<NodeJS.Signals | undefined> = [];
  const docsBundle = createHostBuiltinDocsProvider({
    current: () => true,
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    isSharedGuest: () => false,
    platformClient: () => null,
    writerDrainTimeoutMs: 5_000,
    forkDocsOutputWriter: (): HostDocsOutputWriterChildLike => {
      forkCount += 1;
      const emitter = new EventEmitter();
      emitters.push(emitter);
      queueMicrotask(() => emitter.emit('message', { type: 'ready' }));
      return {
        pid: 12345,
        postMessage(message) {
          if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'write') {
            queueMicrotask(() => emitter.emit('message', { ok: true }));
          }
        },
        on(event, listener) {
          emitter.on(event, listener);
        },
        kill(signal) {
          killSignals.push(signal);
          return true;
        },
        stderr: null,
      };
    },
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => docsBundle.close());

  const server = (docsBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-drain',
    sessionInstanceId: 'inst-drain',
    agentKind: 'claude-code',
    workingDir: workDir,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const writeRes = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/drain.docx', markdown: '# Drain' },
  }));
  assert.equal(writeRes.ok, true, JSON.stringify(writeRes));
  assert.equal(forkCount, 1);
  assert.equal(emitters.length, 1);

  let closeResolved = false;
  const closeFirst = docsBundle.close();
  const closeSecond = docsBundle.close();
  assert.strictEqual(closeFirst, closeSecond);
  void closeFirst.then(() => { closeResolved = true; });

  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closeResolved, false);

  const afterCloseWrite = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/after-close.docx', markdown: '# Blocked' },
  }));
  assert.equal(afterCloseWrite.ok, false, JSON.stringify(afterCloseWrite));
  assert.equal(forkCount, 1);
  assert.equal(closeResolved, false);

  emitters[0]!.emit('error', new Error('ipc channel error'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(closeResolved, false);

  emitters[0]!.emit('exit', 0);
  await closeFirst;
  await closeSecond;
  assert.equal(closeResolved, true);
  assert.equal(killSignals.includes('SIGKILL'), false);
});

test('Host cindy_docs close() force-kills an unresponsive writer child after writerDrainTimeoutMs', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-stuck-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-stuck-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  setCurrentDbClient({ userId: ownerId } as any, ownerId);

  const killSignals: Array<NodeJS.Signals | undefined> = [];
  const docsBundle = createHostBuiltinDocsProvider({
    current: () => true,
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    isSharedGuest: () => false,
    platformClient: () => null,
    writerDrainTimeoutMs: 25,
    forkDocsOutputWriter: (): HostDocsOutputWriterChildLike => {
      const emitter = new EventEmitter();
      queueMicrotask(() => emitter.emit('message', { type: 'ready' }));
      return {
        pid: 12345,
        postMessage(message) {
          if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'write') {
            queueMicrotask(() => emitter.emit('message', { ok: true }));
          }
        },
        on(event, listener) {
          emitter.on(event, listener);
        },
        kill(signal) {
          killSignals.push(signal);
          return true;
        },
        stderr: null,
      };
    },
    getPluginRegistry: createPluginRegistry,
  });
  t.after(() => docsBundle.close());

  const server = (docsBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-stuck',
    sessionInstanceId: 'inst-stuck',
    agentKind: 'claude-code',
    workingDir: workDir,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const writeRes = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/stuck.docx', markdown: '# Stuck' },
  }));
  assert.equal(writeRes.ok, true, JSON.stringify(writeRes));

  await docsBundle.close();
  assert.equal(killSignals.includes('SIGKILL'), true, JSON.stringify(killSignals));
  await docsBundle.close();
});

test('Host cindy_docs close() catches early PDF dispose rejection while draining writer child and rethrows original error', async (context) => {
  const t = lifoCleanup(context);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'host-builtin-docs-pdf-err-')));
  const profileDir = path.join(root, 'profile');
  const workDir = path.join(root, 'workspace');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.mkdir(workDir, { recursive: true });
  t.after(async () => {
    clearCurrentDbClient();
    commitVolatileAppSession('signed-out', null, true);
    resetPluginRegistry();
    await fs.rm(root, { recursive: true, force: true });
  });

  const ownerId = 'docs-pdf-err-owner';
  configureHostOwner({ userDataDir: profileDir, ownerId });
  resetPluginRegistry();
  setCurrentDbClient({ userId: ownerId } as any, ownerId);

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => {
    process.off('unhandledRejection', onUnhandled);
  });

  const pdfFailure = new Error('pdf dispose failed early');
  const emitters: EventEmitter[] = [];
  const docsBundle = createHostBuiltinDocsProvider({
    current: () => true,
    profileHold: () => null,
    profileHoldGeneration: () => 0,
    isSharedGuest: () => false,
    platformClient: () => null,
    writerDrainTimeoutMs: 5_000,
    createPdfRuntime: () => ({
      inspector: () => async () => {
        throw new Error('unused');
      },
      dispose: () => Promise.reject(pdfFailure),
    }),
    forkDocsOutputWriter: (): HostDocsOutputWriterChildLike => {
      const emitter = new EventEmitter();
      emitters.push(emitter);
      queueMicrotask(() => emitter.emit('message', { type: 'ready' }));
      return {
        pid: 23456,
        postMessage(message) {
          if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'write') {
            queueMicrotask(() => emitter.emit('message', { ok: true }));
          }
        },
        on(event, listener) {
          emitter.on(event, listener);
        },
        kill() {
          return true;
        },
        stderr: null,
      };
    },
    getPluginRegistry: createPluginRegistry,
  });

  const server = (docsBundle.providers[0]!.toClaudeSdkConfig({
    sessionId: 'sess-pdf-err',
    sessionInstanceId: 'inst-pdf-err',
    agentKind: 'claude-code',
    workingDir: workDir,
  }) as { instance: any }).instance;
  const client = await connectMcpServer(t, server);

  const writeRes = parseToolText(await client.callTool({
    name: 'make_docx',
    arguments: { outPath: 'documents/pdf-err.docx', markdown: '# Err' },
  }));
  assert.equal(writeRes.ok, true, JSON.stringify(writeRes));
  assert.equal(emitters.length, 1);

  const closePromise = docsBundle.close();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(unhandled, []);

  emitters[0]!.emit('exit', 0);
  await assert.rejects(closePromise, (err) => err === pdfFailure);
  assert.deepEqual(unhandled, []);
});

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Parser } from 'tar';
import { afterEach, expect, it, vi } from 'vitest';
import { MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, type McpAppDocument } from '@cindy/maker-shared/mcp-apps';
import { AppConnection, type AppServerConfig } from '../connection.js';
import { McpAppsHost, appServerRevision } from '../host.js';
import { handleMcpAppOperation, mcpAppOperationSchema } from '../operations.js';
import { createPluginAppTransport, pluginAppTool } from '../pluginServer.js';
import { buildViewPackage, viewPackageReplyGuard } from '../viewPackage.js';
import { unpackRemoteViewPackage } from '../remoteViewPackage.js';

const html = '<!doctype html><script type="module" src="界面.mjs"></script>';
const page = { uri: 'ui://fixture/form', file: 'web/nested/page.html', assetRoot: 'web' };
const roots: string[] = [];
const hosts: McpAppsHost[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map(host => host.reset()));
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});

async function packageDirectory() {
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-view-package-'));
  roots.push(dir);
  await mkdir(path.join(dir, 'web/nested'), { recursive: true });
  await writeFile(path.join(dir, page.file), html);
  return dir;
}

function unpackPaths(bytes: Buffer): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const paths: string[] = [];
    const parser = new Parser({ strict: true, onReadEntry(entry) {
      paths.push(entry.path);
      entry.resume();
    } });
    parser.once('error', reject);
    parser.once('end', () => resolve(paths));
    parser.end(bytes);
  });
}

function fixture(dir: string, multipleFiles = true) {
  const owner = {};
  const tools = [{ name: 'open', description: 'Open' }];
  const ui = { resources: [page], tools: { open: { resourceUri: page.uri } } };
  let approved = true;
  const assertCurrent = () => { if (!approved) throw new Error('MCP_APP_SERVER_CHANGED'); };
  const config: AppServerConfig = { id: 'package-fixture', transport: 'in-process', url: '', plugin: {
    instance: 'fixture', revision: 'approved', packageSha256: 'a'.repeat(64), directory: dir, title: 'Fixture',
    trust: 'unverified', assetPage: () => multipleFiles ? page : undefined, browserFeatures: () => ['wasm'],
    domains: [], assertCurrent,
    createTransport: () => createPluginAppTransport({ instance: 'fixture', revision: 'approved', tools, ui,
      assertCurrent, readHtml: () => html, call: async () => ({ content: [] }) }),
  } };
  const connection = new AppConnection(config);
  const host = new McpAppsHost({
    localPluginEnvironment: () => undefined,
    owner: () => owner, config: () => config, connection: () => connection,
    readCard: async () => ({ version: 1, serverId: config.id, serverRevision: appServerRevision(config),
      resourceUri: page.uri, tool: pluginAppTool('fixture', tools[0]!, ui), arguments: {} }),
    writeCard: async () => {}, sendMessage: async () => {}, authorizeTool: async () => {},
  });
  hosts.push(host);
  return {
    invoke: (request: Record<string, unknown>, sameAccount = true, caller = 'device:phone') =>
      handleMcpAppOperation(host, caller, 'task', request, undefined, undefined, undefined, sameAccount),
    revoke: () => { approved = false; },
  };
}

it('serves a standard tar.gz only to the negotiated viewer and invalidates queued data after revoke', async () => {
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  const dir = await packageDirectory();
  await writeFile(path.join(dir, 'web/nested/界面.mjs'), "//" + randomBytes(96 * 1024).toString('base64'));
  await writeFile(path.join(dir, 'web/nested/another.html'), '<p>Not an entry</p>');
  await writeFile(path.join(dir, 'web/.private.js'), 'private');
  await writeFile(path.join(dir, 'web/main.js'), 'reserved');
  const { invoke, revoke } = fixture(dir);
  const open = { op: 'open', clientId: 'card' };
  await expect(invoke(open)).rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
  await expect(invoke({ ...open, viewPackage: 1 }, false)).rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
  const document = await invoke({ ...open, viewPackage: 1 }) as McpAppDocument;
  expect(document.html).toBe('');
  expect(document.csp).not.toContain('wasm-unsafe-eval');
  const info = document.viewPackage!;
  expect(info).toMatchObject({ format: 'tar+gzip', entry: 'nested/page.html' });
  const read = { op: 'package-read', viewId: document.viewId, ticket: info.ticket, offset: 0 };
  await expect(invoke(read, true, 'device:other')).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await expect(invoke({ ...read, ticket: randomUUID() })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  expect(mcpAppOperationSchema.safeParse({ ...read, offset: 1 }).success).toBe(false);
  const blocks: Buffer[] = [];
  let guard: (() => boolean) | undefined;
  for (let offset = 0; offset < info.size; offset += MCP_APP_VIEW_PACKAGE_BLOCK_BYTES) {
    const reply = await invoke({ ...read, offset }) as { offset: number; data: string };
    guard = viewPackageReplyGuard(reply);
    expect(guard?.()).toBe(true);
    expect(reply.offset).toBe(offset);
    blocks.push(Buffer.from(reply.data, 'base64'));
  }
  expect(blocks.length).toBeGreaterThan(1);
  const compressed = Buffer.concat(blocks);
  expect(createHash('sha256').update(compressed).digest('hex')).toBe(info.sha256);
  await expect(unpackPaths(compressed)).resolves.toEqual(['nested/page.html', 'nested/界面.mjs']);
  const received = await unpackRemoteViewPackage(info, compressed);
  expect(received.html).toBe(html);
  expect([...received.files.keys()]).toEqual(['nested/界面.mjs']);
  await expect(unpackRemoteViewPackage({ ...info, sha256: 'f'.repeat(64) }, compressed)).rejects.toThrow('MCP_APP_INVALID_VIEW_PACKAGE');
  await expect(unpackRemoteViewPackage({ ...info, entry: 'nested/.hidden.html' }, compressed)).rejects.toThrow('MCP_APP_INVALID_VIEW_PACKAGE');
  revoke();
  expect(guard?.()).toBe(false);
  await expect(invoke({ op: 'package-ready', viewId: document.viewId, ticket: info.ticket })).rejects.toThrow();
});

it('keeps the old fallback while disabled and retains single-file opens with either viewer', async () => {
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', undefined);
  const dir = await packageDirectory();
  const open = { op: 'open', clientId: 'card' };
  await expect(fixture(dir).invoke({ ...open, viewPackage: 1 })).rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  const { invoke } = fixture(dir, false);
  for (const input of [open, { ...open, viewPackage: 1 }]) {
    const doc = await invoke(input) as McpAppDocument;
    expect(doc.html).toBe(html);
    expect(doc.viewPackage).toBeUndefined();
  }
});

it('drops bytes after mount confirmation and refuses packages containing a hard-linked asset', async () => {
  vi.stubEnv('CINDY_ENABLE_VIEW_PACKAGES', '1');
  const dir = await packageDirectory();
  const { invoke } = fixture(dir);
  const document = await invoke({ op: 'open', clientId: 'card', viewPackage: 1 }) as McpAppDocument;
  const request = { viewId: document.viewId, ticket: document.viewPackage!.ticket };
  const block = await invoke({ ...request, op: 'package-read', offset: 0 });
  await expect(invoke({ ...request, op: 'package-ready' })).resolves.toEqual({ ok: true });
  expect(viewPackageReplyGuard(block)?.()).toBe(false);
  await expect(invoke({ ...request, op: 'package-read', offset: 0 })).rejects.toThrow('MCP_APP_VIEW_UNAVAILABLE');
  await writeFile(path.join(dir, 'outside.js'), 'private');
  await link(path.join(dir, 'outside.js'), path.join(dir, 'web/copied.js'));
  await expect(buildViewPackage(dir, page, html, () => {})).rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
});

it.each([
  ['single file', [4 * 1024 ** 2 + 1], false],
  ['sum of files', [4 * 1024 ** 2, 4 * 1024 ** 2], false],
  ['compressed size', [2 * 1024 ** 2 + 1024, 2 * 1024 ** 2 + 1024], true],
] as const)('falls back when the %s exceeds the remote limit', async (_name, sizes, random) => {
  const dir = await packageDirectory();
  for (const [i, size] of sizes.entries()) {
    const file = path.join(dir, 'web', `large-${i}.js`);
    await writeFile(file, random ? randomBytes(size) : '');
    if (!random) await truncate(file, size);
  }
  await expect(buildViewPackage(dir, page, html, () => {})).rejects.toThrow('MCP_APP_PACKAGE_ASSETS_LOCAL_ONLY');
});

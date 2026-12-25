import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import { ExternalLinkHandoff } from '../external-link-handoff.js';

interface CdpCommand {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

const APP = '/Applications/Google Chrome.app';
const APP_EXECUTABLE = `${APP}/Contents/MacOS/Google Chrome`;
const servers: Server[] = [];
const sockets: WebSocket[] = [];
const handoffs: ExternalLinkHandoff[] = [];

afterEach(async () => {
  for (const handoff of handoffs.splice(0)) handoff.dispose();
  for (const socket of sockets.splice(0)) socket.terminate();
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
});

const USER_DATA_DIR = '/Users/me/Library/Application Support/Cindy/browser/Cindy/user-data';

async function createFakeBrowser(
  existingTargets: Array<Record<string, unknown>> = [],
  userDataDir = USER_DATA_DIR,
) {
  const commands: CdpCommand[] = [];
  let browserSocket: WebSocket | undefined;
  const wsServer = new WebSocketServer({ noServer: true });
  wsServer.on('connection', (socket) => {
    sockets.push(socket);
    browserSocket = socket;
    socket.on('message', (raw) => {
      const command = JSON.parse(raw.toString()) as CdpCommand;
      commands.push(command);
      if (command.method === 'SystemInfo.getInfo') {
        socket.send(JSON.stringify({
          id: command.id,
          result: {
            commandLine: `${APP}/Contents/MacOS/Google Chrome --remote-debugging-port=${port()} --user-data-dir=${userDataDir}`,
          },
        }));
        return;
      }
      if (command.method === 'Target.setDiscoverTargets') {
        for (const targetInfo of existingTargets) {
          socket.send(JSON.stringify({ method: 'Target.targetCreated', params: { targetInfo } }));
        }
      }
      socket.send(JSON.stringify({ id: command.id, result: {} }));
    });
  });
  const port = () => (server.address() as AddressInfo).port;
  const server = createServer((req, res) => {
    const address = server.address() as AddressInfo;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${address.port}/devtools/browser/test` }));
  });
  server.on('upgrade', (request, socket, head) => {
    wsServer.handleUpgrade(request, socket, head, (ws) => wsServer.emit('connection', ws, request));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  servers.push(server);
  return {
    cdpHttpUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    commands,
    send(event: Record<string, unknown>) {
      browserSocket?.send(JSON.stringify(event));
    },
  };
}

async function connectedHandoff(options: {
  agentOpening?: boolean;
  openFails?: boolean;
  reopenFails?: boolean;
  userBrowserRunning?: boolean | undefined;
  isUserBrowserRunning?: (executablePath: string) => Promise<boolean | undefined>;
  existingTargets?: Array<Record<string, unknown>>;
  browserUserDataDir?: string;
} = {}) {
  const browser = await createFakeBrowser(options.existingTargets, options.browserUserDataDir);
  const openInUserBrowser = vi.fn(async () => {
    if (options.openFails) throw new Error('open failed');
  });
  const reopenUserBrowser = vi.fn(async () => {
    if (options.reopenFails) throw new Error('reopen failed');
  });
  const isUserBrowserRunning = vi.fn(
    options.isUserBrowserRunning ?? (async () => options.userBrowserRunning ?? false),
  );
  const logger = { warn: vi.fn() };
  const handoff = new ExternalLinkHandoff({
    cdpHttpUrl: () => browser.cdpHttpUrl,
    managedUserDataDir: () => USER_DATA_DIR,
    isAgentOpeningTab: () => options.agentOpening === true,
    logger,
    openInUserBrowser,
    reopenUserBrowser,
    isUserBrowserRunning,
    appExists: () => true,
  });
  handoffs.push(handoff);
  handoff.ensure();
  if (options.browserUserDataDir === undefined) {
    await vi.waitFor(() => expect(browser.commands.map((c) => c.method)).toContain('Fetch.enable'));
  }
  return { browser, openInUserBrowser, reopenUserBrowser, isUserBrowserRunning, logger, handoff };
}

async function openTab(
  browser: Awaited<ReturnType<typeof createFakeBrowser>>,
  targetInfo: Record<string, unknown> | undefined,
  headers: Record<string, string> = {},
) {
  if (targetInfo) browser.send({ method: 'Target.targetCreated', params: { targetInfo } });
  browser.send({
    method: 'Fetch.requestPaused',
    params: {
      requestId: 'request-1',
      frameId: 'tab-1',
      resourceType: 'Document',
      request: { url: 'https://login.example/magic?token=1', headers },
    },
  });
  await vi.waitFor(() => expect(
    browser.commands.some((c) => c.method === 'Fetch.continueRequest' || c.method === 'Fetch.failRequest'),
  ).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 20));
  return browser.commands
    .filter((c) => c.method === 'Fetch.continueRequest' || c.method === 'Fetch.failRequest' || c.method === 'Target.closeTarget')
    .map((c) => c.method);
}

const externalTab = { targetId: 'tab-1', type: 'page', url: 'https://login.example/magic?token=1' };

describe('ExternalLinkHandoff', () => {
  it('reopens an externally delivered link in the user browser before its request leaves', async () => {
    const { browser, openInUserBrowser } = await connectedHandoff();

    const resolved = await openTab(browser, externalTab);

    expect(openInUserBrowser).toHaveBeenCalledWith(APP, 'https://login.example/magic?token=1');
    expect(resolved).toEqual(['Fetch.failRequest', 'Target.closeTarget']);
  });

  it.each([
    ['an agent open is creating a tab', { agentOpening: true }, externalTab, {}],
    ['the tab came from a ⌘-click in the managed window', {}, externalTab, { Referer: 'https://app.example/' }],
    ['a page opened it as a popup', {}, { ...externalTab, openerId: 'tab-0' }, {}],
    ['the tab existed before the handoff attached', { existingTargets: [externalTab] }, undefined, {}],
  ])('lets the request through when %s', async (_case, options, targetInfo, headers) => {
    const { browser, openInUserBrowser } = await connectedHandoff(options);

    const resolved = await openTab(browser, targetInfo, headers);

    expect(openInUserBrowser).not.toHaveBeenCalled();
    expect(resolved).toEqual(['Fetch.continueRequest']);
  });

  it('keeps the link in the managed browser when the user browser cannot be opened', async () => {
    const { browser } = await connectedHandoff({ openFails: true });

    expect(await openTab(browser, externalTab)).toEqual(['Fetch.continueRequest']);
  });

  it('does not install interception on a browser that is not the managed one', async () => {
    const { browser } = await connectedHandoff({ browserUserDataDir: '/Users/me/Library/Application Support/Cindy/browser/Cindy-other/user-data' });

    await vi.waitFor(() => expect(browser.commands.map((c) => c.method)).toContain('SystemInfo.getInfo'));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(browser.commands.map((c) => c.method)).not.toContain('Fetch.enable');
  });

  it('attaches again after dispose, as when the backend is switched away and back', async () => {
    const { browser, openInUserBrowser, handoff } = await connectedHandoff();
    handoff.dispose();
    const attachedBefore = browser.commands.filter((c) => c.method === 'Fetch.enable').length;

    handoff.ensure();
    await vi.waitFor(() => expect(
      browser.commands.filter((c) => c.method === 'Fetch.enable').length,
    ).toBe(attachedBefore + 1));

    expect(await openTab(browser, externalTab)).toEqual(['Fetch.failRequest', 'Target.closeTarget']);
    expect(openInUserBrowser).toHaveBeenCalledTimes(1);
  });

  it('hands off a LaunchServices reopen new-tab window when the user browser is not running and handles repeated reopens', async () => {
    const { browser, reopenUserBrowser, isUserBrowserRunning } = await connectedHandoff({
      existingTargets: [
        { targetId: 'sw-1', type: 'service_worker', url: 'chrome-extension://ext/sw.js' },
        { targetId: 'ext-page', type: 'page', url: 'chrome-extension://ext/bg.html' },
      ],
    });

    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'reopen-1', type: 'page', url: 'chrome://newtab/' } },
    });

    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'reopen-1'),
    ).toBe(true));
    expect(isUserBrowserRunning).toHaveBeenCalledWith(APP_EXECUTABLE);
    expect(reopenUserBrowser).toHaveBeenCalledWith(APP);

    browser.send({ method: 'Target.targetDestroyed', params: { targetId: 'reopen-1' } });
    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'reopen-2', type: 'page', url: 'chrome://newtab/' } },
    });

    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'reopen-2'),
    ).toBe(true));
    expect(reopenUserBrowser).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['edge://newtab/'],
    ['brave://newtab/'],
    ['chrome://new-tab-page/'],
  ])('hands off a LaunchServices reopen for %s', async (url) => {
    const { browser, reopenUserBrowser } = await connectedHandoff();

    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'reopen-tab', type: 'page', url } },
    });

    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'reopen-tab'),
    ).toBe(true));
    expect(reopenUserBrowser).toHaveBeenCalledWith(APP);
  });

  it('hands off a reopen target that initially reports an empty url before navigating to chrome://newtab/', async () => {
    const { browser, reopenUserBrowser } = await connectedHandoff();

    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'reopen-late', type: 'page', url: '' } },
    });
    browser.send({
      method: 'Target.targetInfoChanged',
      params: { targetInfo: { targetId: 'reopen-late', type: 'page', url: 'chrome://newtab/' } },
    });

    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'reopen-late'),
    ).toBe(true));
    expect(reopenUserBrowser).toHaveBeenCalledWith(APP);
  });

  it.each([
    ['the user default browser is already running', { userBrowserRunning: true }, { targetId: 'tab-nt', type: 'page', url: 'chrome://newtab/' }],
    ['the user browser running state is unknown', { isUserBrowserRunning: async () => undefined }, { targetId: 'tab-nt', type: 'page', url: 'chrome://newtab/' }],
    ['the managed browser already has an open window tab (Cmd+T / Cmd+N)', { existingTargets: [{ targetId: 'existing-1', type: 'page', url: 'https://app.example/' }] }, { targetId: 'tab-nt', type: 'page', url: 'chrome://newtab/' }],
    ['an agent open is creating a tab', { agentOpening: true }, { targetId: 'tab-nt', type: 'page', url: 'chrome://newtab/' }],
    ['about:blank is opened for login or agent bootstrap', {}, { targetId: 'login-tab', type: 'page', url: 'about:blank' }],
    ['the new-tab target has an opener', {}, { targetId: 'popup-nt', type: 'page', url: 'chrome://newtab/', openerId: 'tab-0' }],
  ])('does not intercept reopen when %s', async (_case, options, targetInfo) => {
    const { browser, reopenUserBrowser } = await connectedHandoff(options);

    browser.send({ method: 'Target.targetCreated', params: { targetInfo } });
    browser.send({
      method: 'Fetch.requestPaused',
      params: { requestId: 'flush-reopen-skip', frameId: 'flush-frame', resourceType: 'Document', request: { url: 'https://flush.example/', headers: {} } },
    });
    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Fetch.continueRequest' && c.params?.requestId === 'flush-reopen-skip'),
    ).toBe(true));

    expect(reopenUserBrowser).not.toHaveBeenCalled();
    expect(browser.commands.some((c) => c.method === 'Target.closeTarget')).toBe(false);
  });

  it('allows Cmd+T inside a managed window opened after attach, and does not close on reopen failure', async () => {
    const { browser, reopenUserBrowser, logger } = await connectedHandoff({ reopenFails: true });

    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'reopen-fail', type: 'page', url: 'chrome://newtab/' } },
    });
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalled());
    expect(reopenUserBrowser).toHaveBeenCalledWith(APP);
    expect(browser.commands.some((c) => c.method === 'Target.closeTarget')).toBe(false);

    reopenUserBrowser.mockClear();
    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'cmd-t', type: 'page', url: 'chrome://newtab/' } },
    });
    browser.send({
      method: 'Fetch.requestPaused',
      params: { requestId: 'flush-cmd-t', frameId: 'flush-frame', resourceType: 'Document', request: { url: 'https://flush.example/', headers: {} } },
    });
    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Fetch.continueRequest' && c.params?.requestId === 'flush-cmd-t'),
    ).toBe(true));
    expect(reopenUserBrowser).not.toHaveBeenCalled();
  });

  it('aborts reopen handoff if the target navigates away from newtab while checking processes', async () => {
    let resolveRunning!: (running: boolean | undefined) => void;
    const { browser, reopenUserBrowser } = await connectedHandoff({
      isUserBrowserRunning: () => new Promise((resolve) => {
        resolveRunning = resolve;
      }),
    });

    browser.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'nav-tab', type: 'page', url: 'chrome://newtab/' } },
    });
    await vi.waitFor(() => expect(resolveRunning).toBeTypeOf('function'));

    browser.send({
      method: 'Target.targetInfoChanged',
      params: { targetInfo: { targetId: 'nav-tab', type: 'page', url: 'https://example.com/' } },
    });
    browser.send({
      method: 'Fetch.requestPaused',
      params: { requestId: 'flush-nav', frameId: 'flush-frame', resourceType: 'Document', request: { url: 'https://flush.example/', headers: {} } },
    });
    await vi.waitFor(() => expect(
      browser.commands.some((c) => c.method === 'Fetch.continueRequest' && c.params?.requestId === 'flush-nav'),
    ).toBe(true));

    resolveRunning(false);
    await Promise.resolve();
    await Promise.resolve();

    expect(reopenUserBrowser).not.toHaveBeenCalled();
    expect(browser.commands.some((c) => c.method === 'Target.closeTarget')).toBe(false);
  });

  it('reconnects automatically when managed browser CDP identity changes on ensure()', async () => {
    const firstDir = `${USER_DATA_DIR}-a`;
    const secondDir = `${USER_DATA_DIR}-b`;
    const first = await createFakeBrowser([], firstDir);
    const second = await createFakeBrowser([], secondDir);
    let currentUrl = first.cdpHttpUrl;
    let currentDir = firstDir;
    const reopenUserBrowser = vi.fn(async () => {});
    const handoff = new ExternalLinkHandoff({
      cdpHttpUrl: () => currentUrl,
      managedUserDataDir: () => currentDir,
      isAgentOpeningTab: () => false,
      logger: { warn: vi.fn() },
      reopenUserBrowser,
      isUserBrowserRunning: async () => false,
      appExists: () => true,
    });
    handoffs.push(handoff);

    handoff.ensure();
    await vi.waitFor(() => expect(first.commands.map((c) => c.method)).toContain('Fetch.enable'));

    currentUrl = second.cdpHttpUrl;
    currentDir = secondDir;
    handoff.ensure();
    await vi.waitFor(() => expect(second.commands.map((c) => c.method)).toContain('Fetch.enable'));

    second.send({
      method: 'Target.targetCreated',
      params: { targetInfo: { targetId: 'reopen-second', type: 'page', url: 'chrome://newtab/' } },
    });
    await vi.waitFor(() => expect(
      second.commands.some((c) => c.method === 'Target.closeTarget' && c.params?.targetId === 'reopen-second'),
    ).toBe(true));
    expect(reopenUserBrowser).toHaveBeenCalledWith(APP);
  });
});

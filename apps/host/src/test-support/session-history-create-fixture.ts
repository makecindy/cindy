import fs from 'node:fs';
import path from 'node:path';

import { activeDataOwnerId, configureOwnerContext, ownerScopedPath } from '../../../desktop/src/main/ownerContext.js';
import { createForkOrchestration } from '../../../desktop/src/main/maker-orchestration/fork.js';
import { openForkDatabase } from './fork-receipt-fixture.js';

export async function restoredAcp(cwd: string) {
  const { openAcpSession } = await import('../../../../packages/maker-core/src/agents/acp/session.js');
  let receive: (line: string) => void = () => {};
  const requests: string[] = [];
  const session = await openAcpSession({
    cwd, resumeSessionId: 'existing', clientInfo: { name: 'fixture', version: '1' },
    transport: {
      onLine(listener) { receive = listener; return () => {}; },
      onClose() { return () => {}; },
      async close() {},
      write(line) {
        const { id, method } = JSON.parse(line);
        if (id === undefined) return;
        requests.push(method);
        const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
          : method === 'session/prompt' ? { stopReason: 'end_turn' } : { sessionId: 'existing' };
        queueMicrotask(() => receive(JSON.stringify({ jsonrpc: '2.0', id, result })));
      },
    },
  });
  function advertise() {
    receive(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: {
      sessionId: 'existing', update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact' }] },
    } }));
  }
  return { session, requests, advertise };
}

async function sideChatChild(root: string, source: string) {
  const f = openForkDatabase(root);
  if (process.argv[5] === 'signed-out') {
    configureOwnerContext({ read: () => ({ dataOwnerId: null, generation: 2, boundaryPending: false }),
      fallbackBaseDir: () => path.join(root, 'cindy-no-session', String(process.pid)) });
  }
  function observedClaim() {
    const directory = ownerScopedPath('side-chat-requests');
    if (!fs.existsSync(directory)) return null;
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.claim'));
    const name = files.length === 1 ? files[0] : files.find(name =>
      JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')).parent === source);
    if (!name) throw new Error('Missing side chat claim');
    const file = fs.realpathSync.native(path.join(directory, name));
    const stat = fs.statSync(file, { bigint: true });
    return { owner: activeDataOwnerId(), file, ino: String(stat.ino), dev: String(stat.dev) };
  }
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected remote fork'); };
  const fork = createForkOrchestration({
    resolveHandoffWindow: async () => null,
    sharedTask: { authorizeHistory: unsupported, authorizeExecutor: unsupported, release: unsupported, invoke: unsupported },
    getMaker: () => ({ forkSdkSession: async () => {
      fs.appendFileSync(path.join(root, 'calls'), source + '\n');
      process.send!({ native: true, claim: observedClaim() });
      await new Promise(resolve => process.once('message', resolve));
      return { newSdkSessionId: source + '-native', uuidMap: new Map() };
    } }),
  });
  try {
    const child = await fork.createSideChat(source, 'e4e6e562-0c0b-409b-bf91-317f3b972efa');
    process.send!({ parent: child.parentSessionId });
  } catch (error) {
    process.send!({ error: String(error), claim: observedClaim() });
  } finally {
    await f.close();
    process.disconnect?.();
  }
}

if (process.argv[2] === 'create-side-chat-fixture') {
  void sideChatChild(process.argv[3]!, process.argv[4]!);
}

type SideChatHandler = (event: unknown, input: unknown) => Promise<unknown>;

async function desktopForkBoundary(root: string, scenario: string) {
  const { registerHooks } = await import('node:module');
  const { configureOwnerContext, ownerScopedPath } = await import('../../../desktop/src/main/ownerContext.js');
  const { runDeviceLinkInvokeContext } = await import('../../../desktop/src/main/device-link/invoke-context.js');
  const { writeSessionContextWindowBudget, readSessionContextWindowBudget } = await import('../../../desktop/src/main/maker-host/session-context-budget-store.js');
  const { MAKER_INVOKE } = await import('../../../desktop/src/main/maker-ipc/channels.js');
  const { forkRequest } = await import('./fork-receipt-fixture.js');
  const db = openForkDatabase(root);
  let generation = 1;
  configureOwnerContext({ read: () => ({ dataOwnerId: db.owner, generation, boundaryPending: false }), fallbackBaseDir: () => root });
  const receipts = ownerScopedPath('fork-requests');
  const claims = ownerScopedPath('side-chat-requests');
  const childId = 'e4e6e562-0c0b-409b-bf91-317f3b972efa';
  let scheduled = false;
  let preparingUpdate = false;
  let sends = 0;
  let broadcasts = 0;
  const handlers = new Map<string, SideChatHandler>();
  const unsupported = async (): Promise<never> => { throw new Error('Unexpected remote fork'); };
  const branches = createForkOrchestration({
    resolveHandoffWindow: async () => null,
    sharedTask: { authorizeHistory: unsupported, authorizeExecutor: unsupported, release: unsupported, invoke: unsupported },
    getMaker: () => ({ forkSdkSession: async () => { sends++; return { newSdkSessionId: 'branch', uuidMap: new Map() }; } }),
  });
  const edges = {
    ipcMain: { handle: (key: string, handler: SideChatHandler) => handlers.set(key, handler) },
    assertTrustedAppRendererEvent() { throw new Error('Expected a controller request'); },
    emitSessionCreated() { broadcasts++; },
    taskActionCallerKey: () => undefined,
    async assertCurrent() {
      if (scheduled || !fs.existsSync(receipts) || !(scenario === 'initial' || (scenario === 'temporary' && preparingUpdate))) return;
      scheduled = true;
      queueMicrotask(() => queueMicrotask(() => {
        fs.renameSync(receipts, receipts + '-retired');
        fs.mkdirSync(receipts);
      }));
    },
    async createSideChat(...args: Parameters<typeof branches.createSideChat>) {
      const session = await branches.createSideChat(...args);
      if (scenario === 'before-broadcast') generation++;
      return session;
    },
    async forkSessionAtMessage(_source: string, _message: string, options: { onPrepared(snapshot: string): Promise<void> }) {
      preparingUpdate = true;
      await options.onPrepared('snapshot');
      throw new Error('End of receipt fixture');
    },
    listSideChats: unsupported,
    forkSessionStripEncrypted: branches.forkSessionStripEncrypted,
  };
  const moduleFor = (exports: string) => ({
    url: 'data:text/javascript,' + encodeURIComponent('const edges = globalThis[Symbol.for("cindy.test.desktopHistoryEdges")]; export const {' + exports + '} = edges;'),
    shortCircuit: true,
  });
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/maker-ipc/fork.ts')) {
      if (specifier === 'electron') return moduleFor('ipcMain');
      if (specifier.endsWith('/sessionCreatedBroadcast.js')) return moduleFor('emitSessionCreated');
      if (specifier.endsWith('/trustedAppRenderer.js')) return moduleFor('assertTrustedAppRendererEvent');
    }
    if (context.parentURL?.endsWith('/fork-request.ts') && specifier.endsWith('/taskActionAuthorization'))
      return moduleFor('assertCurrent: assertTaskActionCurrent, taskActionCallerKey');
    if (specifier.endsWith('/fork.desktop.js')) return moduleFor('createSideChat, listSideChats, forkSessionAtMessage, forkSessionStripEncrypted');
    return next(specifier, context);
  } });
  const mockKey = Symbol.for('cindy.test.desktopHistoryEdges');
  Reflect.set(globalThis, mockKey, edges);
  const sync = fs.fsyncSync;
  try {
    const { registerMakerForkIpc } = await import('../../../desktop/src/main/maker-ipc/fork.js');
    registerMakerForkIpc();
    if (scenario === 'initial' || scenario === 'temporary') {
      const { runForkRequest } = await import('../../../desktop/src/main/maker-orchestration/fork-request.js');
      const rejected = await runForkRequest(forkRequest).then(() => false, () => true);
      return { scheduled, rejected, files: fs.readdirSync(receipts).length };
    }
    writeSessionContextWindowBudget('source', 64000);
    fs.fsyncSync = fd => {
      sync(fd);
      if (scheduled || scenario !== 'after-claim' || !fs.existsSync(claims)) return;
      const opened = fs.fstatSync(fd, { bigint: true });
      if (fs.readdirSync(claims).some(name => {
        const entry = fs.statSync(path.join(claims, name), { bigint: true });
        return entry.dev === opened.dev && entry.ino === opened.ino;
      })) {
        scheduled = true;
        queueMicrotask(() => { generation++; });
      }
    };
    const channel = MAKER_INVOKE.SIDE_CHAT;
    const rejected = await runDeviceLinkInvokeContext({ controllerDeviceId: 'desktop', channel },
      () => handlers.get(channel)!({}, { parentSessionId: 'source', childId })).then(() => false, () => true);
    return { rejected, sends, budget: readSessionContextWindowBudget(childId), broadcasts };
  } finally {
    hook.deregister();
    Reflect.deleteProperty(globalThis, mockKey);
    fs.fsyncSync = sync;
    await db.close();
  }
}

if (process.argv[2] === 'desktop-fork-boundary') {
  void desktopForkBoundary(process.argv[3]!, process.argv[4]!).then(result => {
    process.send!(result);
    process.disconnect?.();
  });
}

export async function stripForkNativeFixture(root: string, boundary: (phase: 'dispatch' | 'created' | 'closed') => void) {
  const { CodexAgent } = await import('@cindy/maker-core');
  const { createConsoleLogger } = await import('../../../../packages/maker-core/src/interfaces/logger.js');
  const home = path.join(root, 'codex');
  const dir = path.join(home, 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(dir, 'rollout-source-native.jsonl');
  const child = path.join(dir, 'rollout-child-native.jsonl');
  function history(id: string) {
    return [JSON.stringify({ type: 'session_meta', payload: { id } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', encrypted_content: 'fixture-secret' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'question' } })].join('\n') + '\n';
  }
  fs.writeFileSync(source, history('source-native'));
  const unexpected = async (): Promise<never> => { throw new Error('Unexpected native fixture call'); };
  const logger = createConsoleLogger('strip-fixture');
  const agent = new CodexAgent({ binaryPath: process.execPath, logger, runtimeConfig: {}, auth: {
    getAuthEnv: unexpected, triggerLogin: unexpected, logout: unexpected, getState: unexpected,
  } });
  let sends = 0;
  const endpoint = {
    ensureStarted: async () => ({ userAgent: 'test/0.150.0', codexHome: home }),
    async request(method: string, _: unknown, options: { beforeDispatch(): void }) {
      if (method !== 'thread/fork') throw new Error('Unexpected Codex request');
      boundary('dispatch');
      options.beforeDispatch();
      sends++;
      fs.writeFileSync(child, history('child-native'), { flag: 'wx' });
      boundary('created');
      return { thread: { id: 'child-native', path: child } };
    },
    async unsubscribeThread() {},
  };
  Object.assign(agent, {
    codexHome: home,
    getHost: async () => endpoint,
    acquireHostOperation: async (getHost: () => Promise<unknown>) => { await getHost(); return { host: endpoint, release() {} }; },
    retireHostKey: async () => { boundary('closed'); },
  });
  const branches = createForkOrchestration({
    resolveHandoffWindow: async () => null,
    sharedTask: { authorizeHistory: unexpected, authorizeExecutor: unexpected, release: unexpected, invoke: unexpected },
    getMaker: () => ({ forkSdkSession: (_, opts) => agent.forkSdkSession(opts) }),
  });
  return { dir, child, source, branches, sends: () => sends, close: () => agent.dispose() };
}

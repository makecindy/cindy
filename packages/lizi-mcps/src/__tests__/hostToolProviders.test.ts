import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createBrowserMcpServer } from '../browser/server.js';
import { createComputerMcpServer } from '../computer/server.js';
import { createCindyDocsMcpServer } from '../cindy_docsMcpServer.js';
import { createXdtHelperHostTools, createXdtHelperMcpServer } from '../lizi_xdtHelperMcpServer.js';
import { createLiziMcpProviders } from '../providers.js';
import { runWithLiziMcpSessionContext } from '../session-context.js';
import type { HostToolRuntime } from '../host-tool-runtime.js';
import type { LiziMcpSessionContext } from '../types.js';

// Item 26, unit: actual server factories and validated handlers are callable
// without an Agent Session. Existing MCP transport tests cannot detect a missing
// in-process adapter or accidental inheritance of an ambient task's directory.
const context: LiziMcpSessionContext = { agentKind: 'claude-code', workingDir: '',
  hostCaller: { kind: 'plugin', pluginId: 'service-test', dataOwnerId: 'owner', ownerGeneration: 1 } };
context.getSessionContext = () => context;
const payload = async (runtime: HostToolRuntime, name: string, args: Record<string, unknown> = {}) => {
  const result = await runtime.call(name, args);
  return JSON.parse(result.content.find(item => item.type === 'text')!.text!);
};

describe('shared Host service adapters', () => {
  it('uses browser validation and does not attribute a plugin request to an ambient task', async () => {
    const runtime = createBrowserMcpServer({ getRuntime: () => ({
      call: async request => ({ ok: true, action: request.action, data: { received: request } }),
    }) }).hostTools;
    try {
      const result = await runWithLiziMcpSessionContext({ agentKind: 'codex', workingDir: '/unrelated', sessionId: 'another-task' },
        () => payload(runtime, 'browser', { action: 'status' }));
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).not.toContain('another-task');
      expect((await payload(runtime, 'browser', { action: 'nonexistent' })).errorCode).toBe('INVALID_ARGS');
      expect(runtime.describe('request_input_handoff')).toBeUndefined();
    } finally { await runtime.close(); }
  });

  it('retains computer validation and session hotkey protection', async () => {
    const runtime = createComputerMcpServer({
      getStatus: async () => ({ installed: true, executablePath: null, version: 'test', daemonRunning: true, installCommand: '', docsUrl: '' }),
      callTool: async () => { throw new Error('a blocked key must not reach the driver'); },
    }, { getSessionContext: () => context }).hostTools;
    try {
      expect((await payload(runtime, 'status')).ok).toBe(true);
      expect((await payload(runtime, 'hotkey', { pid: 123, keys: ['ctrl', 'cmd', 'q'] })).errorCode).toBe('HOTKEY_BLOCKED');
      expect((await payload(runtime, 'status', { unknown: true })).errorCode).toBe('INVALID_ARGS');
    } finally { await runtime.close(); }
  });

  // #15688, unit: two plugins issuing identical invalid reads on the same cached SSH registry.
  it('isolates SSH validation feedback on the shared Host provider', async () => {
    const [provider] = createLiziMcpProviders({ ssh: {
      getPool: async () => ({ list: () => [], get: () => undefined }), ensureReady: async () => {},
      addHost: async () => {}, reloadConfig: async () => ({ diagnostic: null, warningCount: 0 }),
      redactSensitiveText: (_snapshot, text) => text,
    } });
    const runtime = provider!.toHostTools!(context);
    let active: LiziMcpSessionContext | undefined = { ...context,
      hostCaller: { ...context.hostCaller!, pluginId: 'second-plugin' },
    };
    const second = provider!.toHostTools!({ ...context, getSessionContext: () => active });
    try {
      const first = await payload(runtime, 'ssh_host_status');
      expect(first.data.schema).toBeDefined();
      expect((await payload(runtime, 'ssh_host_status')).data.schema).toBeUndefined();
      expect((await payload(second, 'ssh_host_status')).data.schema).toEqual(first.data.schema);
      active = undefined;
      for (let i = 0; i < 2; i++) {
        expect((await payload(second, 'ssh_host_status')).data.schema).toEqual(first.data.schema);
      }
      expect(await payload(runtime, 'ssh_list_hosts')).toMatchObject({ ok: true, hosts: [] });
      expect((await payload(runtime, 'ssh_exec', { command: 'pwd' })).errorCode).toBe('INVALID_ARGS');
      expect(runtime.describe('ssh_exec')?.category).toBe('ssh');
    } finally { await Promise.all([runtime.close(), second.close()]); }
  });

  it('reads only the plugin document root and refuses traversal under an unrelated ambient task', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-docs-provider-'));
    const pluginContext = { ...context, agentKind: 'claude-code' as const, workingDir: root };
    pluginContext.getSessionContext = () => pluginContext;
    const runtime = createCindyDocsMcpServer({}, pluginContext).hostTools;
    try {
      await fs.writeFile(path.join(root, 'own.csv'), 'name,count\nExample,7\n');
      const result = await runWithLiziMcpSessionContext({ agentKind: 'codex', workingDir: '/unrelated', sessionId: 'another-task' },
        () => payload(runtime, 'read_sheet', { path: 'own.csv' }));
      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).toContain('Example');
      expect((await payload(runtime, 'read_sheet', { path: '../outside.csv' })).errorCode).toBe('PATH_NOT_ALLOWED');
      expect(runtime.describe('make_docx')).toBeUndefined();
    } finally { await runtime.close(); await fs.rm(root, { recursive: true, force: true }); }
  });

  // Test value:
  // - Entry & observable result: createLiziMcpProviders().toHostTools() for cindy_helper, cindy_docs,
  //   cindy_scheduler; verifies per-call ALS isolation under concurrent plugins and ambient tasks,
  //   fail-closed revocation when getSessionContext returns undefined, and tool parity with McpServer.
  // - Bug/rule basis: per-provider hostTools caching optimization + plugin-security-and-authoring.md §2-4.
  // - Coverage gap: existing tests built single-use servers directly instead of reusing provider.toHostTools
  //   across concurrent plugin callers with overlapping async boundaries.
  // - Minimal failing input & tier: two concurrent plugin callers with distinct workingDir/hostCaller
  //   suspended on a Promise barrier + outer ambient Agent ALS; unit tier.
  it('isolates concurrent plugin callers and ambient tasks on cached provider hostTools', async () => {
    const rootA = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-concurrent-a-'));
    const rootB = await fs.mkdtemp(path.join(os.tmpdir(), 'plugin-concurrent-b-'));
    try {
      await fs.writeFile(path.join(rootA, 'data.csv'), 'k,v\nowner,alpha\n');
      await fs.writeFile(path.join(rootB, 'data.csv'), 'k,v\nowner,beta\n');

      let releaseA!: () => void;
      let enteredAResolve!: () => void;
      const enteredA = new Promise<void>(resolve => { enteredAResolve = resolve; });
      const gateA = new Promise<void>(resolve => { releaseA = resolve; });
      const seenAuthCallers: string[] = [];

      const providers = createLiziMcpProviders({
        xdtHelper: {
          authorizeCall: async (call) => {
            if (call.caller?.kind === 'plugin') seenAuthCallers.push(call.caller.pluginId);
            return { ok: true };
          },
          storage: {
            call: async (ctx, request) => {
              const key = (request.request as { key?: string } | undefined)?.key;
              if (key === 'a') {
                enteredAResolve();
                await gateA;
              }
              return {
                ok: true,
                key,
                value: `${ctx.hostCaller?.kind === 'plugin' ? ctx.hostCaller.pluginId : 'none'}@${ctx.workingDir}@${ctx.sessionId ?? 'no-session'}`,
              };
            },
          },
        },
        docs: {},
      });

      const helperProvider = providers.find(p => p.name === 'cindy_helper')!;
      const docsProvider = providers.find(p => p.name === 'cindy_docs')!;

      const ctxA: LiziMcpSessionContext = {
        agentKind: 'claude-code',
        workingDir: rootA,
        hostCaller: { kind: 'plugin', pluginId: 'plugin-a', dataOwnerId: 'owner-1', ownerGeneration: 1 },
      };
      ctxA.getSessionContext = () => ctxA;

      const ctxB: LiziMcpSessionContext = {
        agentKind: 'claude-code',
        workingDir: rootB,
        hostCaller: { kind: 'plugin', pluginId: 'plugin-b', dataOwnerId: 'owner-1', ownerGeneration: 1 },
      };
      ctxB.getSessionContext = () => ctxB;

      // Interleave plugin-a and plugin-b across an async suspension inside an unrelated ambient Agent ALS.
      const [resA, resB, docA, docB] = await runWithLiziMcpSessionContext(
        { agentKind: 'codex', workingDir: '/unrelated-agent', sessionId: 'ambient-task' },
        async () => {
          const rtA = helperProvider.toHostTools!(ctxA);
          const rtB = helperProvider.toHostTools!(ctxB);
          const docsA = docsProvider.toHostTools!(ctxA);
          const docsB = docsProvider.toHostTools!(ctxB);

          const pA = payload(rtA, 'storage_request', { op: 'call', provider: 'kv', request: { key: 'a' } });
          await enteredA;
          const pB = payload(rtB, 'storage_request', { op: 'call', provider: 'kv', request: { key: 'b' } });
          const pDocA = payload(docsA, 'read_sheet', { path: 'data.csv' });
          const pDocB = payload(docsB, 'read_sheet', { path: 'data.csv' });
          releaseA();

          const out = await Promise.all([pA, pB, pDocA, pDocB]);
          await Promise.all([rtA.close(), rtB.close(), docsA.close(), docsB.close()]);
          return out;
        },
      );

      expect(resA).toMatchObject({ ok: true, value: `plugin-a@${rootA}@no-session` });
      expect(resB).toMatchObject({ ok: true, value: `plugin-b@${rootB}@no-session` });
      expect(seenAuthCallers.sort()).toEqual(['plugin-a', 'plugin-b']);
      expect(JSON.stringify(docA)).toContain('alpha');
      expect(JSON.stringify(docA)).not.toContain('beta');
      expect(JSON.stringify(docB)).toContain('beta');
      expect(JSON.stringify(docB)).not.toContain('alpha');

      // Closing one call's wrapper must not break subsequent calls on the same provider,
      // and a revoked getSessionContext must fail closed without leaking ambient ALS.
      const revokedCtx: LiziMcpSessionContext = {
        agentKind: 'claude-code',
        workingDir: rootA,
        getSessionContext: () => undefined,
      };
      const revokedDocs = docsProvider.toHostTools!(revokedCtx);
      const revokedResult = await runWithLiziMcpSessionContext(
        { agentKind: 'codex', workingDir: rootA, sessionId: 'ambient-task' },
        () => payload(revokedDocs, 'read_sheet', { path: 'data.csv' }),
      );
      await revokedDocs.close();
      expect(revokedResult.errorCode).toBe('NO_SESSION_CONTEXT');

      const followUp = helperProvider.toHostTools!(ctxB);
      expect(await payload(followUp, 'storage_request', { op: 'call', provider: 'kv', request: { key: 'after-close' } }))
        .toMatchObject({ ok: true, value: `plugin-b@${rootB}@no-session` });
      await followUp.close();
    } finally {
      await fs.rm(rootA, { recursive: true, force: true });
      await fs.rm(rootB, { recursive: true, force: true });
    }
  });

  it('keeps createXdtHelperHostTools tool list identical to createXdtHelperMcpServer.hostTools', async () => {
    const noop = async () => ({ ok: true as const });
    const deps = {
      machines: { list: noop, requestRemoteControl: noop },
      appModels: { models: noop, setDefaultModel: noop },
      botCapabilities: { read: noop, update: noop, models: noop, setDefaultModel: noop },
      storage: { call: noop },
    } as unknown as Parameters<typeof createXdtHelperMcpServer>[0];

    for (const ctx of [
      { agentKind: 'claude-code' as const, workingDir: '' },
      { agentKind: 'claude-code' as const, workingDir: '', remoteHostId: 'remote-1' },
    ]) {
      const server = createXdtHelperMcpServer(deps, ctx);
      const hostTools = createXdtHelperHostTools(deps, ctx);
      const expectedDefaultModelCategory = ctx.remoteHostId ? 'bots' : 'settings';
      try {
        expect(hostTools.list?.()).toEqual(server.hostTools.list?.());
        expect(hostTools.describe('request_remote_control')).toEqual({ name: 'request_remote_control', category: 'cindy' });
        expect(server.hostTools.describe('request_remote_control')).toEqual({ name: 'request_remote_control', category: 'cindy' });
        expect(hostTools.describe('get_app_default_model')).toEqual({ name: 'get_app_default_model', category: expectedDefaultModelCategory });
        expect(server.hostTools.describe('get_app_default_model')).toEqual({ name: 'get_app_default_model', category: expectedDefaultModelCategory });
      } finally {
        await hostTools.close();
        await server.close();
      }
    }
  });
});

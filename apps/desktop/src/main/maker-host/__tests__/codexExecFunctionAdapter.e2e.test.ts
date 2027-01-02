import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAnthropicCompatProxy, type ProxyHandle } from '@cindy/anthropic-compat-proxy';
import { createCodexResponsesCompatibilityAdapter } from '@cindy/model-compat';
import { createResponsesCustomToolFunctionAdapter } from '@cindy/responses-chat-bridge';
import { afterEach, describe, expect, it } from 'vitest';

import type { Logger } from '../../../../../../packages/maker-core/src/interfaces/logger.js';
import {
  AppServerHost,
  type ThreadSubscription,
} from '../../../../../../packages/maker-core/src/agents/codex/app-server/host.js';
import {
  Method,
  type ItemEnvelope,
  type ThreadStartResponse,
  type TurnCompletedNotification,
} from '../../../../../../packages/maker-core/src/agents/codex/app-server/protocol.js';
import { createStdioTransport } from '../../../../../../packages/maker-core/src/agents/codex/app-server/stdioTransport.js';
import { nativeCodexFallbackModel, prepareCodexCustomContextCatalog } from '../codex-custom-context-catalog.js';

const repoRoot = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../../../..');
const codexBinary =
  process.env.CODEX_E2E_BINARY ??
  path.join(
    repoRoot,
    'apps',
    'codex-package-bin',
    `${process.platform}-${process.arch}`,
    'bin',
    process.platform === 'win32' ? 'codex.exe' : 'codex',
  );
const codexBoundaryAvailable = existsSync(codexBinary);
const fixtureContents = 'issue-3168-real-command-result';

const logger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => logger,
};

function sse(events: unknown[]): string {
  return events
    .map((event) => {
      const type = (event as { type: string }).type;
      return `event: ${type}\ndata: ${JSON.stringify(event)}\n\n`;
    })
    .join('');
}

function responseCreated(id: string): unknown {
  return { type: 'response.created', response: { id } };
}

function responseCompleted(id: string): unknown {
  return {
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 0,
        input_tokens_details: null,
        output_tokens: 0,
        output_tokens_details: null,
        total_tokens: 0,
      },
    },
  };
}

function idPrefixViolation(item: unknown, index: number): string | null {
  if (typeof item !== 'object' || item === null) return null;
  const { type, id } = item as { type?: unknown; id?: unknown };
  if (typeof type !== 'string' || !type.startsWith('function_call')) return null;
  if (typeof id !== 'string' || id.startsWith('fc')) return null;
  return `Invalid 'input[${index}].id': '${id}'. Expected an ID that begins with 'fc'.`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function execScript(command: string): string {
  return [
    'const result = typeof tools.exec_command === "function"',
    `  ? await tools.exec_command(${JSON.stringify({ cmd: command })})`,
    `  : await tools.shell_command(${JSON.stringify({ command })});`,
    'text(JSON.stringify(result));',
  ].join('\n');
}

describe.skipIf(!codexBoundaryAvailable)('Codex custom exec function adapter E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it.each(['read', 'custom-patch', 'fallback-patch'] as const)('runs a real commandExecution without Web Search (%s)', async (mode) => {
    const providerRequests: Array<Record<string, unknown>> = [];
    const codexRequests: Array<Record<string, unknown>> = [];
    const idPrefixViolations: string[] = [];
    let execFunctionName = '';
    const isPatchMode = mode === 'custom-patch' || mode === 'fallback-patch';
    const patch = '*** Begin Patch\n*** Update File: issue-3168-fixture.txt\n@@\n-old\n+new\n*** End Patch';
    const command = mode === 'fallback-patch'
      ? process.platform === 'win32'
        ? `& '${codexBinary.replace(/'/g, "''")}' --codex-run-as-apply-patch @'\n${patch}\n'@`
        : `apply_patch <<'PATCH'\n${patch}\nPATCH`
      :
      process.platform === 'win32'
        ? "Get-Content -LiteralPath 'issue-3168-fixture.txt' -Raw"
        : "cat 'issue-3168-fixture.txt'";
    const code = mode === 'custom-patch'
      ? [
          'text(JSON.stringify({patchType: typeof tools.apply_patch}));',
          `const result = await tools.apply_patch(${JSON.stringify(patch)});`,
          'text(JSON.stringify(result));',
        ].join('\n')
      : [
          ...(mode === 'fallback-patch' ? ['text(JSON.stringify({patchType: typeof tools.apply_patch}));'] : []),
          'const result = typeof tools.exec_command === "function"',
          `  ? await tools.exec_command(${JSON.stringify({ cmd: command })})`,
          `  : await tools.shell_command(${JSON.stringify({ command })});`,
          'text(JSON.stringify(result));',
        ].join('\n');

    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      providerRequests.push(body);

      const violations = (Array.isArray(body.input) ? body.input : [])
        .map((item, index) => idPrefixViolation(item, index))
        .filter((message): message is string => message !== null);
      if (violations.length > 0) {
        idPrefixViolations.push(...violations);
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            error: {
              code: 'invalid_value',
              message: violations[0],
              param: 'input.id',
              type: 'invalid_request_error',
            },
          }),
        );
        return;
      }

      let responseBody: string;
      if (providerRequests.length === 1) {
        const tools = Array.isArray(body.tools)
          ? (body.tools as Array<Record<string, unknown>>)
          : [];
        const execFunction = tools.find((tool) => {
          const parameters = tool.parameters as { required?: string[] } | undefined;
          return tool.type === 'function' && parameters?.required?.includes('input');
        });
        execFunctionName = typeof execFunction?.name === 'string' ? execFunction.name : '';
        const args = JSON.stringify({ input: code });
        responseBody = sse([
          responseCreated('response-1'),
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc_exec_call_1',
              type: 'function_call',
              status: 'in_progress',
              call_id: 'exec-call-1',
              name: execFunctionName,
              arguments: '',
            },
          },
          {
            type: 'response.function_call_arguments.done',
            item_id: 'fc_exec_call_1',
            output_index: 0,
            arguments: args,
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'fc_exec_call_1',
              type: 'function_call',
              status: 'completed',
              call_id: 'exec-call-1',
              name: execFunctionName,
              arguments: args,
            },
          },
          responseCompleted('response-1'),
        ]);
      } else if (providerRequests.length === 2) {
        responseBody = sse([
          responseCreated('response-2'),
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'message-1',
              type: 'message',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: fixtureContents }],
            },
          },
          responseCompleted('response-2'),
        ]);
      } else {
        res.writeHead(500).end('unexpected extra Responses request');
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.end(responseBody);
    });
    const providerUrl = await listen(provider);
    cleanups.push(() =>
      new Promise<void>((resolve) => {
        provider.closeAllConnections();
        provider.close(() => resolve());
      }),
    );

    const adapter = createResponsesCustomToolFunctionAdapter(['exec']);
    const proxy: ProxyHandle = await createAnthropicCompatProxy({
      upstream: providerUrl,
      transformRequest: [(body, ctx) => {
        codexRequests.push(structuredClone(body) as Record<string, unknown>);
        return adapter.adaptRequest(body, ctx.reqId);
      }],
      transformResponse: (ctx) =>
        adapter.createResponseTransform(ctx.reqId, {
          contentType: ctx.responseHeaders['content-type'] ?? '',
          contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
        }),
    });
    cleanups.push(() => proxy.dispose());

    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-issue-3168-e2e-'));
    const codexHome = path.join(tempRoot, 'codex-home');
    const workingDir = path.join(tempRoot, 'workdir');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(path.join(workingDir, 'issue-3168-fixture.txt'), isPatchMode ? 'first\nold\nthird\n' : fixtureContents);
    const catalog = isPatchMode
      ? await prepareCodexCustomContextCatalog({
          binaryPath: codexBinary,
          codexHome,
          modelId: 'stealth/ox-alpha',
          contextWindow: 272_000,
          ...(mode === 'fallback-patch' ? { allowFallbackApplyPatch: false } : {}),
        })
      : undefined;
    writeFileSync(
      path.join(codexHome, 'config.toml'),
      `
model = "stealth/ox-alpha"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[features.code_mode]
enabled = true

[model_providers.mock_provider]
name = "Issue 3168 loopback fake Provider"
base_url = "${proxy.url}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
    );
    cleanups.push(() =>
      rm(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 100,
      }),
    );

    const host = new AppServerHost({
      createTransport: () =>
        createStdioTransport({
          binaryPath: codexBinary,
          extraArgs: catalog?.extraArgs,
          cwd: workingDir,
          env: {
            ...process.env,
            CODEX_HOME: codexHome,
            OPENAI_API_KEY: 'test-key',
          },
        }),
      logger,
      clientInfo: { name: 'cindy-issue-3168-e2e', version: '0.0.0' },
    });
    let subscription: ThreadSubscription | undefined;
    cleanups.push(async () => {
      await host.shutdown();
      await subscription?.release();
    });

    const thread = await withTimeout(
      host.request<ThreadStartResponse>(
        Method.ThreadStart,
        {
          model: 'stealth/ox-alpha',
          modelProvider: 'mock_provider',
          cwd: workingDir,
          approvalPolicy: 'never',
          sandbox: 'danger-full-access',
        },
        { timeoutMs: 20_000 },
      ),
      25_000,
      'thread/start',
    );

    let resolveTurnCompleted!: () => void;
    const turnCompleted = new Promise<void>((resolve) => {
      resolveTurnCompleted = resolve;
    });
    const startedItems: ItemEnvelope[] = [];
    const completedItems: ItemEnvelope[] = [];
    subscription = host.subscribeThread(thread.thread.id, {
      turnCompleted: () => resolveTurnCompleted(),
      itemStarted: ({ item }) => startedItems.push(item),
      itemCompleted: ({ item }) => completedItems.push(item),
    });

    await withTimeout(
      host.request(
        Method.TurnStart,
        {
          threadId: thread.thread.id,
          input: [
            { type: 'text', text: 'Read issue-3168-fixture.txt and return its exact contents.' },
          ],
        },
        { timeoutMs: 20_000 },
      ),
      25_000,
      'turn/start',
    );
    await withTimeout(turnCompleted, 30_000, 'turn/completed');

    expect(idPrefixViolations).toEqual([]);
    expect(providerRequests).toHaveLength(2);
    const firstTools = providerRequests[0]?.tools as Array<Record<string, unknown>>;
    expect(execFunctionName).not.toBe('');
    expect(firstTools).toContainEqual(
      expect.objectContaining({ type: 'function', name: execFunctionName }),
    );
    expect(firstTools).not.toContainEqual(
      expect.objectContaining({ type: 'custom', name: 'exec' }),
    );

    const nativeInput = codexRequests[1]?.input as Array<Record<string, unknown>>;
    expect(nativeInput).toContainEqual(expect.objectContaining({
      type: 'custom_tool_call', id: 'ctc_exec_call_1', call_id: 'exec-call-1',
    }));
    expect(nativeInput).toContainEqual(expect.objectContaining({
      type: 'custom_tool_call_output', call_id: 'exec-call-1',
    }));

    const secondInput = providerRequests[1]?.input as Array<Record<string, unknown>>;
    const execOutput = secondInput.find(
      (item) => item.type === 'function_call_output' && item.call_id === 'exec-call-1',
    );
    if (isPatchMode) {
      if (mode === 'custom-patch') {
        expect(JSON.stringify(execOutput?.output)).toContain('\\"patchType\\":\\"function\\"');
        expect(completedItems).toContainEqual(expect.objectContaining({ type: 'fileChange' }));
      } else {
        expect(JSON.stringify(execOutput?.output)).toContain('Success. Updated');
        expect(JSON.stringify(execOutput?.output)).toContain('\\"patchType\\":\\"undefined\\"');
      }
      expect(await readFile(path.join(workingDir, 'issue-3168-fixture.txt'), 'utf8')).toBe('first\nnew\nthird\n');
      const instructions = JSON.stringify(codexRequests[0]);
      expect(instructions).toContain('Follow the current tool declarations');
      expect(instructions).toContain('shell command `apply_patch`');
      expect(instructions).not.toContain('Use the `apply_patch` tool to edit files (NEVER');
      expect((codexRequests[1]?.input as unknown[])[0]).toEqual((codexRequests[0]?.input as unknown[])[0]);
    } else {
      expect(JSON.stringify(execOutput?.output)).toContain(fixtureContents);
    }
    expect(completedItems).toContainEqual(
      expect.objectContaining({
        type: 'agentMessage',
        text: fixtureContents,
      }),
    );
    expect([...startedItems, ...completedItems].some((item) => item.type === 'webSearch')).toBe(
      false,
    );
  }, 45_000);

  it('lowers standalone apply_patch to a function tool and executes FileChange when Code Mode is disabled', async () => {
    const providerRequests: Array<Record<string, unknown>> = [];
    const codexRequests: Array<Record<string, unknown>> = [];
    const patch = '*** Begin Patch\n*** Update File: issue-21640-fixture.txt\n@@\n-old\n+new\n*** End Patch';

    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      providerRequests.push(body);

      let responseBody: string;
      if (providerRequests.length === 1) {
        const args = JSON.stringify({ input: patch });
        responseBody = sse([
          responseCreated('response-patch-1'),
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc_patch_call_1',
              type: 'function_call',
              status: 'in_progress',
              call_id: 'patch-call-1',
              name: 'apply_patch',
              arguments: '',
            },
          },
          {
            type: 'response.function_call_arguments.done',
            item_id: 'fc_patch_call_1',
            output_index: 0,
            arguments: args,
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'fc_patch_call_1',
              type: 'function_call',
              status: 'completed',
              call_id: 'patch-call-1',
              name: 'apply_patch',
              arguments: args,
            },
          },
          responseCompleted('response-patch-1'),
        ]);
      } else if (providerRequests.length === 2) {
        responseBody = sse([
          responseCreated('response-patch-2'),
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'message-patch-1',
              type: 'message',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: 'patched' }],
            },
          },
          responseCompleted('response-patch-2'),
        ]);
      } else {
        res.writeHead(500).end('unexpected extra Responses request');
        return;
      }

      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.end(responseBody);
    });
    const providerUrl = await listen(provider);
    cleanups.push(() =>
      new Promise<void>((resolve) => {
        provider.closeAllConnections();
        provider.close(() => resolve());
      }),
    );

    const adapter = createCodexResponsesCompatibilityAdapter();
    const proxy: ProxyHandle = await createAnthropicCompatProxy({
      upstream: providerUrl,
      transformRequest: [(body, ctx) => {
        codexRequests.push(structuredClone(body) as Record<string, unknown>);
        return adapter.adaptRequest(
          body,
          ctx.reqId,
          { harness: 'codex', protocol: 'openai-responses', upstreamBase: providerUrl, model: 'deepseek/deepseek-flash' },
          false,
          { customTools: 'functions' },
        );
      }],
      transformResponse: (ctx) =>
        adapter.createResponseTransform(ctx.reqId, {
          contentType: ctx.responseHeaders['content-type'] ?? '',
          contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
        }),
    });
    cleanups.push(() => proxy.dispose());

    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-issue-21640-e2e-'));
    const codexHome = path.join(tempRoot, 'codex-home');
    const workingDir = path.join(tempRoot, 'workdir');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(path.join(workingDir, 'issue-21640-fixture.txt'), 'first\nold\nthird\n');
    const modelId = 'deepseek/deepseek-flash';
    const catalog = await prepareCodexCustomContextCatalog({
      binaryPath: codexBinary,
      codexHome,
      modelId,
      baseCatalog: {
        models: [{ ...nativeCodexFallbackModel(modelId), tool_mode: null, apply_patch_tool_type: 'freeform' }],
      },
      contextWindow: 272_000,
    });
    writeFileSync(
      path.join(codexHome, 'config.toml'),
      `
model = "deepseek/deepseek-flash"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[features.code_mode]
enabled = false

[model_providers.mock_provider]
name = "Issue 21640 loopback fake Provider"
base_url = "${proxy.url}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
`,
    );
    cleanups.push(() =>
      rm(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 100,
      }),
    );

    const host = new AppServerHost({
      createTransport: () =>
        createStdioTransport({
          binaryPath: codexBinary,
          extraArgs: catalog.extraArgs,
          cwd: workingDir,
          env: {
            ...process.env,
            CODEX_HOME: codexHome,
            OPENAI_API_KEY: 'test-key',
          },
        }),
      logger,
      clientInfo: { name: 'cindy-issue-21640-e2e', version: '0.0.0' },
    });
    let subscription: ThreadSubscription | undefined;
    cleanups.push(async () => {
      await host.shutdown();
      await subscription?.release();
    });

    const thread = await withTimeout(
      host.request<ThreadStartResponse>(
        Method.ThreadStart,
        {
          model: 'deepseek/deepseek-flash',
          modelProvider: 'mock_provider',
          cwd: workingDir,
          approvalPolicy: 'never',
          sandbox: 'danger-full-access',
        },
        { timeoutMs: 20_000 },
      ),
      25_000,
      'thread/start',
    );

    let resolveTurnCompleted!: () => void;
    const turnCompleted = new Promise<void>((resolve) => {
      resolveTurnCompleted = resolve;
    });
    const completedItems: ItemEnvelope[] = [];
    subscription = host.subscribeThread(thread.thread.id, {
      turnCompleted: () => resolveTurnCompleted(),
      itemCompleted: ({ item }) => completedItems.push(item),
    });

    await withTimeout(
      host.request(
        Method.TurnStart,
        {
          threadId: thread.thread.id,
          input: [{ type: 'text', text: 'Update line 2 of issue-21640-fixture.txt from old to new.' }],
        },
        { timeoutMs: 20_000 },
      ),
      25_000,
      'turn/start',
    );
    await withTimeout(turnCompleted, 30_000, 'turn/completed');

    expect(providerRequests).toHaveLength(2);
    const codexTools = codexRequests[0]?.tools as Array<Record<string, unknown>>;
    expect(codexTools).not.toContainEqual(expect.objectContaining({ name: 'exec' }));
    expect(codexTools).toContainEqual(expect.objectContaining({ type: 'custom', name: 'apply_patch' }));
    const providerTools = providerRequests[0]?.tools as Array<Record<string, unknown>>;
    expect(providerTools).toContainEqual(expect.objectContaining({
      type: 'function',
      name: 'apply_patch',
      parameters: expect.objectContaining({ type: 'object', required: ['input'] }),
    }));
    expect(providerTools.some((tool) => tool.type === 'custom')).toBe(false);
    expect(await readFile(path.join(workingDir, 'issue-21640-fixture.txt'), 'utf8')).toBe('first\nnew\nthird\n');
    expect(completedItems).toContainEqual(expect.objectContaining({ type: 'fileChange' }));
    expect(completedItems).toContainEqual(expect.objectContaining({ type: 'agentMessage', text: 'patched' }));
  }, 45_000);

  async function runExecTurnAgainstProvider(options: {
    providerUrl: string;
    fixtureName: string;
    fixtureText: string;
    streamIdleTimeoutMs: number;
    streamMaxRetries: number;
  }): Promise<{ turn: TurnCompletedNotification['params']['turn'] | undefined; items: ItemEnvelope[] }> {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-issue-27575-e2e-'));
    const codexHome = path.join(tempRoot, 'codex-home');
    const workingDir = path.join(tempRoot, 'workdir');
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    writeFileSync(path.join(workingDir, options.fixtureName), options.fixtureText);
    writeFileSync(
      path.join(codexHome, 'config.toml'),
      `
model = "stealth/ox-alpha"
model_provider = "mock_provider"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[features.code_mode]
enabled = true

[model_providers.mock_provider]
name = "Issue 27575 loopback fake Provider"
base_url = "${options.providerUrl}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = ${options.streamMaxRetries}
stream_idle_timeout_ms = ${options.streamIdleTimeoutMs}
`,
    );
    cleanups.push(() =>
      rm(tempRoot, {
        recursive: true,
        force: true,
        maxRetries: 20,
        retryDelay: 100,
      }),
    );

    const host = new AppServerHost({
      createTransport: () =>
        createStdioTransport({
          binaryPath: codexBinary,
          cwd: workingDir,
          env: {
            ...process.env,
            CODEX_HOME: codexHome,
            OPENAI_API_KEY: 'test-key',
          },
        }),
      logger,
      clientInfo: { name: 'cindy-issue-27575-e2e', version: '0.0.0' },
    });
    let subscription: ThreadSubscription | undefined;
    cleanups.push(async () => {
      await host.shutdown();
      await subscription?.release();
    });

    const thread = await withTimeout(
      host.request<ThreadStartResponse>(
        Method.ThreadStart,
        {
          model: 'stealth/ox-alpha',
          modelProvider: 'mock_provider',
          cwd: workingDir,
          approvalPolicy: 'never',
          sandbox: 'danger-full-access',
        },
        { timeoutMs: 20_000 },
      ),
      25_000,
      'thread/start',
    );

    let resolveTurnCompleted!: () => void;
    const turnCompleted = new Promise<void>((resolve) => {
      resolveTurnCompleted = resolve;
    });
    const items: ItemEnvelope[] = [];
    let turn: TurnCompletedNotification['params']['turn'] | undefined;
    subscription = host.subscribeThread(thread.thread.id, {
      turnCompleted: (params) => {
        turn = params.turn;
        resolveTurnCompleted();
      },
      itemStarted: ({ item }) => items.push(item),
      itemCompleted: ({ item }) => items.push(item),
    });

    await withTimeout(
      host.request(
        Method.TurnStart,
        {
          threadId: thread.thread.id,
          input: [
            { type: 'text', text: 'Read the fixture file and return its exact contents.' },
          ],
        },
        { timeoutMs: 20_000 },
      ),
      25_000,
      'turn/start',
    );
    await withTimeout(turnCompleted, 30_000, 'turn/completed');
    return { turn, items };
  }

  it('keeps the exec turn alive while the provider streams arguments past the idle timeout', async () => {
    const providerRequests: Array<Record<string, unknown>> = [];
    const idleTimeoutMs = 1_000;
    const deltaDelayMs = 200;
    const deltaPieces = 13;
    const fixtureName = 'issue-27575-fixture.txt';
    const command = process.platform === 'win32'
      ? `Get-Content -LiteralPath '${fixtureName}' -Raw`
      : `cat '${fixtureName}'`;
    const args = JSON.stringify({ input: execScript(command) });
    const pieceSize = Math.ceil(args.length / deltaPieces);
    const pieces = Array.from({ length: deltaPieces }, (_unused, index) =>
      args.slice(index * pieceSize, (index + 1) * pieceSize)).filter(piece => piece !== '');
    let execFunctionName = '';
    let firstDeltaAt = 0;
    let lastDeltaAt = 0;

    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      providerRequests.push(body);
      const input = Array.isArray(body.input)
        ? (body.input as Array<Record<string, unknown>>)
        : [];
      if (!input.some(item => item.type === 'function_call_output')) {
        const tools = Array.isArray(body.tools)
          ? (body.tools as Array<Record<string, unknown>>)
          : [];
        const execFunction = tools.find(tool => {
          const parameters = tool.parameters as { required?: string[] } | undefined;
          return tool.type === 'function' && parameters?.required?.includes('input');
        });
        execFunctionName = typeof execFunction?.name === 'string' ? execFunction.name : '';
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.write(sse([
          responseCreated('response-27575-1'),
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc_exec_call_1',
              type: 'function_call',
              status: 'in_progress',
              call_id: 'exec-call-1',
              name: execFunctionName,
              arguments: '',
            },
          },
        ]));
        for (const piece of pieces) {
          await delay(deltaDelayMs);
          res.write(sse([{
            type: 'response.function_call_arguments.delta',
            output_index: 0,
            item_id: 'fc_exec_call_1',
            delta: piece,
          }]));
          if (firstDeltaAt === 0) firstDeltaAt = Date.now();
          lastDeltaAt = Date.now();
        }
        res.write(sse([
          {
            type: 'response.function_call_arguments.done',
            output_index: 0,
            item_id: 'fc_exec_call_1',
            arguments: args,
          },
          {
            type: 'response.output_item.done',
            output_index: 0,
            item: {
              id: 'fc_exec_call_1',
              type: 'function_call',
              status: 'completed',
              call_id: 'exec-call-1',
              name: execFunctionName,
              arguments: args,
            },
          },
          responseCompleted('response-27575-1'),
        ]));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.end(sse([
        responseCreated('response-27575-2'),
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'message-1',
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: fixtureContents }],
          },
        },
        responseCompleted('response-27575-2'),
      ]));
    });
    const providerUrl = await listen(provider);
    cleanups.push(() =>
      new Promise<void>((resolve) => {
        provider.closeAllConnections();
        provider.close(() => resolve());
      }),
    );

    const adapter = createResponsesCustomToolFunctionAdapter(['exec']);
    const proxy: ProxyHandle = await createAnthropicCompatProxy({
      upstream: providerUrl,
      transformRequest: [(body, ctx) => adapter.adaptRequest(body, ctx.reqId)],
      transformResponse: (ctx) =>
        adapter.createResponseTransform(ctx.reqId, {
          contentType: ctx.responseHeaders['content-type'] ?? '',
          contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
        }),
    });
    cleanups.push(() => proxy.dispose());

    const { turn, items } = await runExecTurnAgainstProvider({
      providerUrl: proxy.url,
      fixtureName,
      fixtureText: fixtureContents,
      streamIdleTimeoutMs: idleTimeoutMs,
      streamMaxRetries: 1,
    });

    expect(lastDeltaAt - firstDeltaAt).toBeGreaterThan(idleTimeoutMs);
    expect(turn?.status).toBe('completed');
    expect(providerRequests).toHaveLength(2);
    const execOutput = (providerRequests[1]?.input as Array<Record<string, unknown>> | undefined)
      ?.find(item => item.type === 'function_call_output' && item.call_id === 'exec-call-1');
    expect(JSON.stringify(execOutput?.output)).toContain(fixtureContents);
    expect(items).toContainEqual(expect.objectContaining({ type: 'agentMessage', text: fixtureContents }));
  }, 60_000);

  it('still times out when the provider stops sending exec arguments', async () => {
    const providerRequests: Array<Record<string, unknown>> = [];
    const idleTimeoutMs = 1_000;
    const fixtureName = 'issue-27575-stall-fixture.txt';
    const command = process.platform === 'win32'
      ? `Get-Content -LiteralPath '${fixtureName}' -Raw`
      : `cat '${fixtureName}'`;
    const args = JSON.stringify({ input: execScript(command) });
    let execFunctionName = '';

    const provider = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      if (req.method !== 'POST' || !req.url?.endsWith('/responses')) {
        res.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      providerRequests.push(body);
      const input = Array.isArray(body.input)
        ? (body.input as Array<Record<string, unknown>>)
        : [];
      if (!input.some(item => item.type === 'function_call_output')) {
        const tools = Array.isArray(body.tools)
          ? (body.tools as Array<Record<string, unknown>>)
          : [];
        const execFunction = tools.find(tool => {
          const parameters = tool.parameters as { required?: string[] } | undefined;
          return tool.type === 'function' && parameters?.required?.includes('input');
        });
        execFunctionName = typeof execFunction?.name === 'string' ? execFunction.name : '';
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.write(sse([
          responseCreated('response-27575-stall-1'),
          {
            type: 'response.output_item.added',
            output_index: 0,
            item: {
              id: 'fc_exec_call_1',
              type: 'function_call',
              status: 'in_progress',
              call_id: 'exec-call-1',
              name: execFunctionName,
              arguments: '',
            },
          },
        ]));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
      res.end(sse([
        responseCreated('response-27575-stall-2'),
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: {
            id: 'message-1',
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: fixtureContents }],
          },
        },
        responseCompleted('response-27575-stall-2'),
      ]));
    });
    const providerUrl = await listen(provider);
    cleanups.push(() =>
      new Promise<void>((resolve) => {
        provider.closeAllConnections();
        provider.close(() => resolve());
      }),
    );

    const adapter = createResponsesCustomToolFunctionAdapter(['exec']);
    const proxy: ProxyHandle = await createAnthropicCompatProxy({
      upstream: providerUrl,
      transformRequest: [(body, ctx) => adapter.adaptRequest(body, ctx.reqId)],
      transformResponse: (ctx) =>
        adapter.createResponseTransform(ctx.reqId, {
          contentType: ctx.responseHeaders['content-type'] ?? '',
          contentEncoding: ctx.responseHeaders['content-encoding'] ?? '',
        }),
    });
    cleanups.push(() => proxy.dispose());

    const { turn } = await runExecTurnAgainstProvider({
      providerUrl: proxy.url,
      fixtureName,
      fixtureText: fixtureContents,
      streamIdleTimeoutMs: idleTimeoutMs,
      streamMaxRetries: 0,
    });

    expect(turn?.status).toBe('failed');
    expect(String(turn?.error?.message)).toMatch(/idle/i);
    expect(providerRequests).toHaveLength(1);
  }, 60_000);
});

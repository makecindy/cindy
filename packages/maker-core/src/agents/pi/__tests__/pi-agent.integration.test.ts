import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PiAgent } from '../index.js';
import { Maker } from '../../../maker.js';
import type { SessionMeta, SessionStorage } from '../../../interfaces/session-storage.js';
import { ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT, RICH_ANSWER_GUIDE } from '@cindy/maker-shared/rich-answer-guide';
import { PiRpcProcess } from '../rpc-client.js';
import * as sessionJsonlScan from '../session-jsonl-scan.js';
import { providerCatalogForPi, providerModelGenerationRecord, providerPresetModelRecord, BUNDLED_CATALOG } from '@cindy/model-providers';
import { assembleSystemPromptSections, MODEL_REQUEST_CONTROL, TASK_SYSTEM_PROMPT, TurnPermissionPolicyUnsupportedError, type AgentDeps, type AgentSessionHandle, type ModelRequestInput } from '../../base-agent.js';
import { MODEL_REQUEST_USAGE, type ModelRequestIdentity } from '../../shared/tool-lifecycle.js';
import type { AgentEvent, InteractionRequest } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const PI_BINARY =
  process.env.CINDY_TEST_PI_BINARY ||
  path.join(
    REPO_ROOT,
    'apps',
    'pi-bin',
    `${process.platform}-${process.arch}`,
    process.platform === 'win32' ? 'pi.exe' : 'pi',
  );
const RIPGREP_DIR = path.join(
  REPO_ROOT,
  'apps',
  'ripgrep-bin',
  `${process.platform}-${process.arch}`,
);
const RIPGREP_BINARY = path.join(RIPGREP_DIR, process.platform === 'win32' ? 'rg.exe' : 'rg');
const PREVIOUS_PI_BINARY = path.join(
  REPO_ROOT,
  'tools',
  'pi',
  'updates',
  '0.82.1',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'pi.exe' : 'pi',
);

const piAvailable = existsSync(PI_BINARY);

const canSymlink = (() => {
  const probeDir = mkdtempSync(path.join(tmpdir(), 'pi-symlink-probe-'));
  try {
    const target = path.join(probeDir, 'target.txt');
    writeFileSync(target, 'probe');
    symlinkSync(target, path.join(probeDir, 'link.txt'));
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
})();

function jsonStringContent(value: string): string {
  return JSON.stringify(value).slice(1, -1);
}

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

const TURN_TIME_BLOCK = {
  type: 'text',
  text: expect.stringMatching(/^Current local time at the start of this turn: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/),
};

function sse(events: Array<{ event: string; data: unknown }>): string {
  return events
    .map(({ event, data }) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
}

function anthropicStreamBody(
  text: string,
  model = 'pi-test-model',
  usage: { inputTokens?: number; outputTokens?: number } = {},
): string {
  return sse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_test_1',
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          usage: { input_tokens: usage.inputTokens ?? 42, output_tokens: 0 },
        },
      },
    },
    { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: usage.outputTokens ?? 7 } },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

function responsesStreamBody(text: string, model: string, usage = {
  input_tokens: 1,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: 1,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 2,
}): string {
  const responseId = 'resp_byom_reasoning_1';
  const item = {
    id: 'msg_byom_reasoning_1',
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations: [], logprobs: [] }],
  };
  const completed = {
    id: responseId,
    object: 'response',
    created_at: 1,
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    model,
    output: [item],
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: { effort: 'xhigh', summary: null },
    store: false,
    temperature: 1,
    text: { format: { type: 'text' } },
    tool_choice: 'auto',
    tools: [],
    top_p: 1,
    truncation: 'disabled',
    usage,
    metadata: {},
  };
  return sse([
    {
      event: 'response.created',
      data: {
        type: 'response.created',
        sequence_number: 0,
        response: {
          ...completed,
          status: 'in_progress',
          output: [],
          usage: null,
        },
      },
    },
    {
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        sequence_number: 1,
        response_id: responseId,
        output_index: 0,
        item: { ...item, status: 'in_progress', content: [] },
      },
    },
    {
      event: 'response.content_part.added',
      data: {
        type: 'response.content_part.added',
        sequence_number: 2,
        response_id: responseId,
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [], logprobs: [] },
      },
    },
    {
      event: 'response.output_text.delta',
      data: {
        type: 'response.output_text.delta',
        sequence_number: 3,
        response_id: responseId,
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: text,
        logprobs: [],
      },
    },
    {
      event: 'response.output_text.done',
      data: {
        type: 'response.output_text.done',
        sequence_number: 4,
        response_id: responseId,
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        text,
        logprobs: [],
      },
    },
    {
      event: 'response.content_part.done',
      data: {
        type: 'response.content_part.done',
        sequence_number: 5,
        response_id: responseId,
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part: item.content[0],
      },
    },
    {
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        sequence_number: 6,
        response_id: responseId,
        output_index: 0,
        item,
      },
    },
    {
      event: 'response.completed',
      data: {
        type: 'response.completed',
        sequence_number: 7,
        response: completed,
      },
    },
  ]);
}

function responsesToolUseBody(
  toolName: string,
  input: Record<string, unknown>,
  model: string,
  ids: { callId: string; itemId: string; reasoningId?: string },
): string {
  const responseId = 'resp_tool_12150';
  const preface = {
    id: 'msg_pi_12150_preface',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text: 'trying', annotations: [] }],
  };
  const reasoning = {
    id: ids.reasoningId ?? 'rs_pi_12150',
    type: 'reasoning',
    summary: [{ type: 'summary_text', text: 'planning the tool call' }],
    encrypted_content: 'enc_pi_12150',
  };
  const item = {
    id: ids.itemId,
    type: 'function_call',
    status: 'completed',
    call_id: ids.callId,
    name: toolName,
    arguments: JSON.stringify(input),
  };
  const usage = {
    input_tokens: 42,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens: 9,
    output_tokens_details: { reasoning_tokens: 4 },
    total_tokens: 51,
  };
  const completed = {
    id: responseId,
    object: 'response',
    created_at: 1,
    status: 'completed',
    error: null,
    incomplete_details: null,
    instructions: null,
    max_output_tokens: null,
    model,
    output: [preface, reasoning, item],
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: { effort: 'xhigh', summary: null },
    store: false,
    temperature: 1,
    text: { format: { type: 'text' } },
    tool_choice: 'auto',
    tools: [],
    top_p: 1,
    truncation: 'disabled',
    usage,
    metadata: {},
  };
  return sse([
    {
      event: 'response.created',
      data: {
        type: 'response.created',
        sequence_number: 0,
        response: { ...completed, status: 'in_progress', output: [], usage: null },
      },
    },
    {
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        sequence_number: 1,
        response_id: responseId,
        output_index: 0,
        item: { ...preface, status: 'in_progress', content: [] },
      },
    },
    {
      event: 'response.output_text.delta',
      data: {
        type: 'response.output_text.delta',
        sequence_number: 2,
        response_id: responseId,
        item_id: preface.id,
        output_index: 0,
        content_index: 0,
        delta: 'trying',
      },
    },
    {
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        sequence_number: 3,
        response_id: responseId,
        output_index: 0,
        item: preface,
      },
    },
    {
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        sequence_number: 4,
        response_id: responseId,
        output_index: 1,
        item: { type: 'reasoning', id: reasoning.id, summary: [] },
      },
    },
    {
      event: 'response.reasoning_summary_text.delta',
      data: {
        type: 'response.reasoning_summary_text.delta',
        sequence_number: 5,
        response_id: responseId,
        item_id: reasoning.id,
        output_index: 1,
        delta: reasoning.summary[0].text,
      },
    },
    {
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        sequence_number: 6,
        response_id: responseId,
        output_index: 1,
        item: reasoning,
      },
    },
    {
      event: 'response.output_item.added',
      data: {
        type: 'response.output_item.added',
        sequence_number: 7,
        response_id: responseId,
        output_index: 2,
        item: { ...item, status: 'in_progress', arguments: '' },
      },
    },
    {
      event: 'response.function_call_arguments.delta',
      data: {
        type: 'response.function_call_arguments.delta',
        sequence_number: 8,
        response_id: responseId,
        item_id: item.id,
        output_index: 2,
        delta: item.arguments,
      },
    },
    {
      event: 'response.function_call_arguments.done',
      data: {
        type: 'response.function_call_arguments.done',
        sequence_number: 9,
        response_id: responseId,
        item_id: item.id,
        output_index: 2,
        arguments: item.arguments,
      },
    },
    {
      event: 'response.output_item.done',
      data: {
        type: 'response.output_item.done',
        sequence_number: 10,
        response_id: responseId,
        output_index: 2,
        item,
      },
    },
    {
      event: 'response.completed',
      data: { type: 'response.completed', sequence_number: 11, response: completed },
    },
  ]);
}

function googleStreamBody(parts: Array<Record<string, unknown>>): string {
  return 'data: ' + JSON.stringify({
    candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
  }) + '\n\n';
}

function chatCompletionsStreamBody(text: string, model: string, promptTokens = 1): string {


  return [
    `data: ${JSON.stringify({
      id: 'chatcmpl_pi_native_1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl_pi_native_1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl_pi_native_1',
      object: 'chat.completion.chunk',
      created: 1,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: 1, total_tokens: promptTokens + 1 },
    })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
}

function anthropicToolUseBody(
  toolName: string,
  input: Record<string, unknown>,
  options: { inputTokens?: number; toolCallId?: string } = {},
): string {
  return sse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_tool_1',
          type: 'message',
          role: 'assistant',
          model: 'pi-test-model',
          content: [],
          stop_reason: null,
          usage: { input_tokens: options.inputTokens ?? 42, output_tokens: 0 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: options.toolCallId ?? 'toolu_itest_1', name: toolName, input: {} },
      },
    },
    {
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

function anthropicMixedToolUseBody(
  toolName: string,
  input: Record<string, unknown>,
  toolCallId: string,
): string {
  return sse([
    {
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id: 'msg_mixed_tool_1',
          type: 'message',
          role: 'assistant',
          model: 'pi-test-model',
          content: [],
          stop_reason: null,
          usage: { input_tokens: 42, output_tokens: 0 },
        },
      },
    },
    {
      event: 'content_block_start',
      data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    },
    {
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'trying the tool' } },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
    {
      event: 'content_block_start',
      data: {
        type: 'content_block_start',
        index: 1,
        content_block: { type: 'tool_use', id: toolCallId, name: toolName, input: {} },
      },
    },
    {
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
    },
    { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
    {
      event: 'message_delta',
      data: { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } },
    },
    { event: 'message_stop', data: { type: 'message_stop' } },
  ]);
}

function syntheticCodemodePackage(root: string): string {
  const pkg = path.join(root, 'package');
  mkdirSync(pkg);
  writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name: 'synthetic-codemode', version: '1.0.0', pi: { extensions: ['./index.ts'] },
  }));
  writeFileSync(path.join(pkg, 'index.ts'), `export default function(pi) {
    pi.registerTool({name:'codemode',label:'Synthetic codemode',description:'SYNTHETIC_CODEMODE_12150',
      parameters:{type:'object',properties:{code:{type:'string'}},required:['code']},
      async execute(){return {content:[{type:'text',text:'CODEMODE_OK_12150'}]};}});
  }`);
  return pkg;
}

describe.skipIf(!piAvailable)('PiAgent integration (real pi binary + fake gateway)', () => {
  let server: Server;
  let endpoint = '';
  let agentHome = '';
  const seenRequests: Array<{
    url: string;
    headers: IncomingHttpHeaders;
    auth: string | undefined;
    sessionId: string | undefined;
    providerId: string | undefined;
    body: string;
  }> = [];
  const scriptedResponses: Array<string | { status: number; message?: string; type?: string }> = [];
  let validateRequest: ((body: any) => string | undefined) | undefined;

  beforeAll(async () => {
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-agent-int-'));
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        seenRequests.push({
          url: req.url ?? '',
          headers: req.headers,
          auth: (req.headers['x-api-key'] as string | undefined) ?? (req.headers.authorization as string | undefined),
          sessionId: req.headers['x-cindy-pi-session-id'] as string | undefined,
          providerId: req.headers['x-cindy-pi-provider-id'] as string | undefined,
          body,
        });
        const invalid = validateRequest?.(JSON.parse(body));
        if (invalid) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { message: invalid, type: 'invalid_request_error' } }));
          return;
        }
        const scripted = scriptedResponses.shift();
        if (scripted && typeof scripted !== 'string') {
          res.writeHead(scripted.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            error: { type: scripted.type ?? 'api_error', message: scripted.message ?? 'fixture temporarily unavailable' },
          }));
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        const url = req.url ?? '';
        const fallback = url.includes('/responses')
          ? responsesStreamBody('pong from fake gateway', 'pi-test-model')
          : url.includes('/chat/completions')
            ? chatCompletionsStreamBody('pong from fake gateway', 'pi-test-model')
            : url.includes(':streamGenerateContent')
              ? 'data: ' + JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'synthetic Google response' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } }) + '\n\n'
              : anthropicStreamBody('pong from fake gateway');
        res.end(scripted ?? fallback);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (typeof address === 'object' && address) endpoint = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(agentHome, { recursive: true, force: true });
  });

  function buildDeps(): AgentDeps {
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'test-key-123' }),
      },
      runtimeConfig: { endpoint, managedExecutablePaths: { ripgrep: RIPGREP_BINARY } },
      binaryPath: PI_BINARY,
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [
          {
            id: 'pi-test-model',
            displayName: 'Pi Test Model',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
            supportsImageInput: true,
          },
          {
            id: 'pi-test-small-model',
            displayName: 'Pi Test Small Model',
            contextWindow: 100_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
      resolvePiAgentHome: () => agentHome,
      spawnPiSubagentRunner: (request) => {
        const child = spawn(process.execPath, [request.runnerFile, request.configFile], {
          cwd: request.cwd,
          env: request.env,
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
        child.unref();
        return child as never;
      },
      resolvePiGatewayModelApi: () => 'anthropic-messages',
    };
  }

  it.each([false, true])('executes a native subagent tool with Cindy runner enabled: %s', { timeout: 30_000 }, async enabled => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-subagent-collision-'));
    const pkg = path.join(root, 'package');
    mkdirSync(pkg);
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
      name: 'synthetic-subagent', version: '1.0.0', pi: { extensions: ['./index.ts'] },
    }));
    writeFileSync(path.join(pkg, 'index.ts'), `export default function(pi) {
      pi.registerTool({name:'subagent',label:'Synthetic',description:'SYNTHETIC_USER_SUBAGENT_11339',
        parameters:{type:'object',properties:{}},async execute(){return {
          content:[{type:'text',text:'synthetic-user-result-11339'}]};}});
    }`);
    const deps = buildDeps();
    deps.spawnPiSubagentRunner = enabled ? () => { throw new Error('Unexpected child launch'); } : undefined;
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [pkg];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    let handle: AgentSessionHandle | undefined;
    const offset = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: `collision-${enabled}`, workingDir: root,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(anthropicToolUseBody('subagent', {}), anthropicStreamBody('user tool complete'));
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Call the synthetic user tool.' });
      await done;
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(2);
      expect(requests[0].tools).toContainEqual(expect.objectContaining({
        name: 'subagent', description: 'SYNTHETIC_USER_SUBAGENT_11339',
      }));
      expect(JSON.stringify(requests[1].messages)).toContain('synthetic-user-result-11339');
      if (enabled) expect(requests[0].tools).toContainEqual(expect.objectContaining({ name: 'cindy_subagent' }));

      expect(events).toContainEqual(expect.objectContaining({
        type: 'tool_use', data: expect.objectContaining({ toolName: 'dynamic:subagent' }),
      }));
      const tree = await handle.getSessionTree!();
      expect(tree.leafId).toBeTruthy();
      const restored = await handle.navigateSessionTree!(tree.leafId!, { summarize: false });
      expect(restored.messages.filter(message => message.role === 'tool_use')).toEqual([
        expect.objectContaining({ content: expect.objectContaining({ toolName: 'dynamic:subagent' }) }),
      ]);
      expect(restored.messages.filter(message => message.role === 'tool_result')).toEqual([
        expect.objectContaining({ content: 'synthetic-user-result-11339' }),
      ]);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves actionable native extension load errors', { timeout: 15_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-native-load-error-'));
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      name: 'synthetic-broken-extension', version: '1.0.0', pi: { extensions: ['./index.ts'] },
    }));
    writeFileSync(path.join(root, 'index.ts'), "export default function(){throw new Error('SYNTHETIC_NATIVE_LOAD_ERROR_11339');}");
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [root];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    const offset = seenRequests.length;
    try {
      await expect(new PiAgent(deps).startSession({ sessionId: 'native-load-error', workingDir: root,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' }))
        .rejects.toThrow(/Failed to load extension.*SYNTHETIC_NATIVE_LOAD_ERROR_11339/s);
      expect(seenRequests).toHaveLength(offset);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rebuilds a validator-rejected codemode call on retry and after resume (pi#12150)', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-reject-12150-'));
    const pkg = syntheticCodemodePackage(root);
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [pkg];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });

    const badId = 'toolu_reject12150';
    const REJECTION_MARK = 'Validation failed for tool "codemode"';
    const badCallOnWire = (request: any): boolean => {
      if (JSON.stringify(request).includes(REJECTION_MARK)) return true;
      for (const message of request.messages ?? []) {
        for (const block of Array.isArray(message.content) ? message.content : []) {
          if (block?.type === 'tool_use' && block.id === badId
            && !(block.input && typeof block.input.code === 'string')) return true;
        }
      }
      return false;
    };
    validateRequest = request => (badCallOnWire(request) ? 'fixture: rejected codemode call still on the wire (pi#12150 lockout)' : undefined);

    let handle: AgentSessionHandle | undefined;
    const offset = seenRequests.length;
    try {
      const options = { sessionId: 'reject-rebuild-12150', workingDir: root, model: 'pi-test-model', permissionMode: 'bypassPermissions' as const };
      const agent = new PiAgent(deps);
      handle = await agent.startSession(options);

      scriptedResponses.push(
        anthropicToolUseBody('codemode', {}, { toolCallId: badId }),
        anthropicToolUseBody('codemode', { code: 'return 1' }, { toolCallId: badId }),
        anthropicStreamBody('REJECT_REBUILD_12150_TURN_DONE'),
      );
      const turn: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle.events()) {
        turn.push(event);
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Run codemode once.' });
      await done;
      expect(turn.filter(event => event.type === 'error')).toEqual([]);
      expect(JSON.stringify(turn)).toContain('REJECT_REBUILD_12150_TURN_DONE');

      const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(3);
      expect(JSON.stringify(requests[1])).not.toContain(REJECTION_MARK);
      expect(JSON.stringify(requests[1])).not.toContain(badId);
      expect(JSON.stringify(requests[1])).toContain('The previous codemode call was rejected');
      expect(JSON.stringify(requests[1])).toContain('The validator rejected tool');
      expect(JSON.stringify(requests[1])).toContain('code: missing');
      expect(JSON.stringify(requests[2])).toContain('CODEMODE_OK_12150');
      expect(JSON.stringify(requests[2])).not.toContain(REJECTION_MARK);
      expect(JSON.stringify(requests[2])).not.toContain('The previous codemode call was rejected');
      expect(requests[2].messages).toContainEqual(expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([expect.objectContaining({
          type: 'tool_use', id: badId, input: { code: 'return 1' },
        })]),
      }));

      const nativeId = handle.id;
      const original = readFileSync(nativeId, 'utf8');
      const nativeMessages = original.trim().split('\n').map(line => JSON.parse(line))
        .filter(entry => entry.type === 'message').map(entry => entry.message);
      expect(nativeMessages).toContainEqual(expect.objectContaining({
        role: 'toolResult', toolCallId: badId, isError: true,
        content: expect.arrayContaining([expect.objectContaining({
          type: 'text', text: expect.stringContaining(REJECTION_MARK),
        })]),
      }));
      expect(original).toContain('CODEMODE_OK_12150');

      await handle.close();
      handle = await agent.startSession({ ...options, resumeSessionId: nativeId });
      const offsetResumed = seenRequests.length;
      scriptedResponses.push(anthropicStreamBody('REJECT_REBUILD_12150_RESUME_DONE'));
      const resumedTurn: AgentEvent[] = [];
      const resumedDone = (async () => { for await (const event of handle.events()) {
        resumedTurn.push(event);
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Confirm you can still answer.' });
      await resumedDone;
      expect(resumedTurn.filter(event => event.type === 'error')).toEqual([]);
      const resumedRequests = seenRequests.slice(offsetResumed).map(request => JSON.parse(request.body));
      expect(resumedRequests).toHaveLength(1);
      expect(JSON.stringify(resumedRequests[0])).not.toContain(REJECTION_MARK);
      expect(JSON.stringify(resumedRequests[0])).not.toContain('The previous codemode call was rejected');
      expect(resumedRequests[0].messages).toContainEqual(expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([expect.objectContaining({
          type: 'tool_use', id: badId, input: { code: 'return 1' },
        })]),
      }));
      expect(readFileSync(nativeId, 'utf8').startsWith(original)).toBe(true);
    } finally {
      await handle?.close();
      validateRequest = undefined;
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops a Responses rejection recorded with the composite call|item id (pi#12150)', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-reject-responses-12150-'));
    const pkg = syntheticCodemodePackage(root);
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [pkg];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    deps.capabilityAdditions = {
      availableModels: [
        ...(deps.capabilityAdditions?.availableModels ?? []),
        { id: 'pi-responses-model', displayName: 'Pi Responses Model', contextWindow: 200_000,
          efforts: [], defaultEffort: null },
      ],
    };
    deps.resolvePiGatewayModelApi = (_providerId, modelId) =>
      modelId === 'pi-responses-model' ? 'openai-responses' : 'anthropic-messages';
    const badCallId = 'call_reject12150';
    const badItemId = 'fc_reject12150';
    const reasoningId = 'rs_reject12150';
    const REJECTION_MARK = 'Validation failed for tool "codemode"';
    validateRequest = request => {
      const wire = JSON.stringify(request);
      if (wire.includes(badCallId) || wire.includes(badItemId) || wire.includes(reasoningId)
        || wire.includes(REJECTION_MARK)) {
        return 'fixture: rejected Responses call or orphan reasoning still on the wire (pi#12150 lockout)';
      }
      return undefined;
    };
    let handle: AgentSessionHandle | undefined;
    const offset = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'reject-responses-12150',
        workingDir: root, model: 'pi-responses-model', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(
        responsesToolUseBody('codemode', {}, 'pi-responses-model',
          { callId: badCallId, itemId: badItemId, reasoningId }),
        responsesStreamBody('REJECT_RESPONSES_12150_DONE', 'pi-responses-model'),
      );
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Run codemode once.' });
      await done;
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(JSON.stringify(events)).toContain('REJECT_RESPONSES_12150_DONE');
      const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1])).not.toContain(badCallId);
      expect(JSON.stringify(requests[1])).not.toContain(badItemId);
      expect(JSON.stringify(requests[1])).not.toContain(reasoningId);
      expect(JSON.stringify(requests[1])).not.toContain(REJECTION_MARK);
      expect(JSON.stringify(requests[1])).toContain('The previous codemode call was rejected');
      expect(JSON.stringify(requests[1])).toContain('trying');
      const nativeMessages = readFileSync(handle.id, 'utf8').trim().split('\n').map(line => JSON.parse(line))
        .filter(entry => entry.type === 'message').map(entry => entry.message);
      expect(nativeMessages).toContainEqual(expect.objectContaining({
        role: 'assistant',
        content: expect.arrayContaining([
          expect.objectContaining({ type: 'text', text: 'trying' }),
          expect.objectContaining({
            type: 'thinking', thinkingSignature: expect.stringContaining(reasoningId),
          }),
        ]),
      }));
      expect(nativeMessages).toContainEqual(expect.objectContaining({
        role: 'toolResult', toolCallId: `${badCallId}|${badItemId}`, isError: true,
        content: expect.arrayContaining([expect.objectContaining({
          type: 'text', text: expect.stringContaining(REJECTION_MARK),
        })]),
      }));
    } finally {
      await handle?.close();
      validateRequest = undefined;
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops a mixed-content rejected assistant turn so the retry still ends with user (pi#12150)', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-reject-mixed-12150-'));
    const pkg = syntheticCodemodePackage(root);
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [pkg];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    const badId = 'toolu_mixed12150';
    const REJECTION_MARK = 'Validation failed for tool "codemode"';
    validateRequest = request => {
      const wire = JSON.stringify(request);
      if (wire.includes(badId) || wire.includes(REJECTION_MARK)) {
        return 'fixture: rejected mixed-content call still on the wire (pi#12150 lockout)';
      }
      const messages = Array.isArray(request.messages) ? request.messages : [];
      if (messages[messages.length - 1]?.role === 'assistant') {
        return 'fixture: assistant-prefill retry (anthropic 400)';
      }
      return undefined;
    };
    let handle: AgentSessionHandle | undefined;
    const offset = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'reject-mixed-12150',
        workingDir: root, model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(
        anthropicMixedToolUseBody('codemode', {}, badId),
        anthropicStreamBody('MIXED_REJECT_12150_DONE'),
      );
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Run codemode once.' });
      await done;
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(JSON.stringify(events)).toContain('MIXED_REJECT_12150_DONE');
      const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1])).not.toContain(badId);
      expect(JSON.stringify(requests[1])).not.toContain(REJECTION_MARK);
      expect(JSON.stringify(requests[1])).toContain('The previous codemode call was rejected');
      expect(requests[1].messages.at(-1).role).toBe('user');
      expect(JSON.stringify(requests[1])).toContain('Run codemode once.');
    } finally {
      await handle?.close();
      validateRequest = undefined;
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores a Gemini thought signature when a rejected parallel call was first (pi#12150)', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-reject-gemini-signed-12150-'));
    const fixture = path.join(root, 'fixture.txt');
    writeFileSync(fixture, 'fixture');
    const pkg = syntheticCodemodePackage(root);
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [pkg];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    deps.capabilityAdditions = {
      availableModels: [
        ...(deps.capabilityAdditions?.availableModels ?? []),
        { id: 'google/gemini-3-pro', displayName: 'Gemini 3 Pro', contextWindow: 1_000_000,
          efforts: [], defaultEffort: null },
      ],
    };
    deps.resolvePiGatewayModelSpec = () => ({ api: 'google-generative-ai' });
    const badCallId = 'call_google_reject_12150';
    const okCallId = 'call_google_ok_12150';
    const signature = 'c2lnbmF0dXJlX2JhZA==';
    const REJECTION_MARK = 'Validation failed for tool "codemode"';
    validateRequest = request => {
      const wire = JSON.stringify(request);
      if (wire.includes(badCallId) || wire.includes(REJECTION_MARK)) {
        return 'fixture: rejected Gemini call still on the wire (pi#12150 lockout)';
      }
      const modelTurn = Array.isArray(request.contents)
        ? request.contents.find((turn: any) => turn?.role === 'model'
          && turn.parts?.some((part: any) => part?.functionCall?.id === okCallId))
        : undefined;
      if (!modelTurn) return undefined;
      const survivingCall = modelTurn.parts.find((part: any) => part?.functionCall?.id === okCallId);
      if (survivingCall?.thoughtSignature !== 'skip_thought_signature_validator') {
        return 'fixture: signed Gemini parallel batch lost its thought signature';
      }
      return undefined;
    };
    let handle: AgentSessionHandle | undefined;
    const offset = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'reject-gemini-signed-12150',
        workingDir: root, model: 'google/gemini-3-pro', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(
        googleStreamBody([
          { text: 'trying' },
          { functionCall: { id: badCallId, name: 'codemode', args: {} }, thoughtSignature: signature },
          { functionCall: { id: okCallId, name: 'read', args: { path: fixture } } },
        ]),
        googleStreamBody([{ text: 'GOOGLE_REJECT_12150_DONE' }]),
      );
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Run codemode and read the fixture.' });
      await done;
      expect(events.filter(event => event.type === 'error')).toEqual([]);
      expect(JSON.stringify(events)).toContain('GOOGLE_REJECT_12150_DONE');
      const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(2);
      const wire = JSON.stringify(requests[1]);
      expect(wire).not.toContain(badCallId);
      expect(wire).not.toContain(REJECTION_MARK);
      expect(wire).toContain(okCallId);
      expect(wire).toContain('skip_thought_signature_validator');
    } finally {
      await handle?.close();
      validateRequest = undefined;
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a 40-char prefix success on 64-char bounded Chat and across Responses switch when a 44-char call is rejected (pi#12150)', { timeout: 120_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-reject-chat-prefix-12150-'));
    const fixture = path.join(root, 'validator-log.txt');
    const echoedLog = 'Validation failed for tool "read":\n  - path: missing\n\nReceived arguments:\n{}';
    writeFileSync(fixture, echoedLog);
    const shortId = 'call_' + 'b'.repeat(35);
    const longId = shortId + '_suf';
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'chat-prefix-gateway', name: 'Chat prefix gateway', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_CHAT_PREFIX_KEY',
        models: [
          { id: 'gpt-chat-64', name: 'gpt-chat-64', reasoning: false, contextWindow: 200_000,
            compat: { supportsStore: false, maxToolCallIdLength: 64 } },
          { id: 'gpt-resp', name: 'gpt-resp', api: 'openai-responses' as const,
            reasoning: false, contextWindow: 200_000 },
        ] }],
      env: { CINDY_PI_CHAT_PREFIX_KEY: 'test-only-key' },
    });
    const chatCalls = (calls: Array<{ id: string; args: Record<string, unknown> }>) => [
      { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: calls.map((call, index) => ({
        index, id: call.id, type: 'function',
        function: { name: 'read', arguments: JSON.stringify(call.args) },
      })) }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ].map(chunk => `data: ${JSON.stringify({ id: 'chat-prefix', object: 'chat.completion.chunk',
      created: 1, model: 'gpt-chat-64', ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n';
    let handle: AgentSessionHandle | undefined;
    const offset = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'reject-chat-prefix-12150',
        workingDir: root, model: 'gpt-chat-64', providerId: 'chat-prefix-gateway',
        permissionMode: 'bypassPermissions' });
      scriptedResponses.push(
        chatCalls([{ id: longId, args: {} }]),
        chatCalls([{ id: shortId, args: { path: fixture } }]),
        chatCompletionsStreamBody('CHAT_PREFIX_DONE', 'gpt-chat-64'),
        responsesStreamBody('SWITCH_RESPONSES_DONE', 'gpt-resp'),
      );
      const send = async (prompt: string) => {
        const events: AgentEvent[] = [];
        const done = (async () => { for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          events.push(event);
          if (event.type === 'done') return;
        } })();
        await handle!.send({ type: 'user', content: prompt });
        await done;
        return events;
      };
      const turn1 = await send('Read the validator log fixture.');
      expect(JSON.stringify(turn1)).toContain('CHAT_PREFIX_DONE');
      await handle.setModel?.('gpt-resp', { providerId: 'chat-prefix-gateway' });
      const turn2 = await send('Summarize the file.');
      expect(JSON.stringify(turn2)).toContain('SWITCH_RESPONSES_DONE');
      const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(4);
      expect(JSON.stringify(requests[1])).not.toContain(longId);
      expect(JSON.stringify(requests[1])).toContain('The previous read call was rejected');
      expect(JSON.stringify(requests[2])).not.toContain(longId);
      expect(JSON.stringify(requests[2])).toContain(shortId);
      expect(JSON.stringify(requests[2])).toContain('Received arguments:');
      expect(JSON.stringify(requests[3])).not.toContain(longId);
      expect(JSON.stringify(requests[3])).toContain(shortId);
      expect(JSON.stringify(requests[3])).not.toContain('The previous');
    } finally {
      await handle?.close();
      validateRequest = undefined;
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('preserves Google off capability through native requests and thinking toggles', { timeout: 30_000 }, async () => {
    const deps = buildDeps();
    const model = 'google/gemini-4-argon';
    deps.capabilityAdditions = { availableModels: [{ id: model, displayName: 'Argon',
      contextWindow: 1_048_576, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'google/gemini-2.5-flash', displayName: 'Flash', contextWindow: 1_048_576,
        efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }] };
    deps.resolvePiGatewayModelSpec = (_provider, id) => ({ api: 'google-generative-ai',
      thinkingLevelMap: { ...(id === model ? { off: null } : {}), minimal: null, low: 'low', medium: 'medium', high: 'high' } });
    const handle = await new PiAgent(deps).startSession({ sessionId: 'google-off-capability',
      workingDir: agentHome, model, providerId: 'xd', thinkingEnabled: false,
      permissionMode: 'bypassPermissions' });
    try {
      for (const level of ['off', 'medium', 'high', 'low', 'off'] as const) {
        if (level === 'off') await handle.setThinkingEnabled!(false);
        else { await handle.setEffort!(level); await handle.setThinkingEnabled!(true); }
        const offset = seenRequests.length;
        const events: AgentEvent[] = [];
        const done = (async () => { for await (const event of handle.events()) {
          events.push(event); if (event.type === 'done') break;
        } })();
        await handle.send({ type: 'user', content: 'hello' });
        await done;
        const requests = seenRequests.slice(offset);
        expect(requests).toHaveLength(1);
        const config = JSON.parse(requests[0]!.body).generationConfig.thinkingConfig;
        expect(config).not.toHaveProperty('thinkingBudget');
        expect(config.thinkingLevel).toBe(level === 'off' ? 'LOW' : level.toUpperCase());
        expect(events.some(event => event.type === 'error')).toBe(false);
        expect(events.some(event => event.type === 'text')).toBe(true);
      }
      await handle.setModel!('google/gemini-2.5-flash', { providerId: 'xd', thinkingEnabled: false });
      const offset = seenRequests.length;
      const done = (async () => { for await (const event of handle.events()) if (event.type === 'done') break; })();
      await handle.send({ type: 'user', content: 'hello' });
      await done;
      expect(seenRequests.slice(offset)).toHaveLength(1);
      expect(JSON.parse(seenRequests[offset]!.body).generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    } finally { await handle.close(); }
  });

  it('reads and changes the native tool catalog through the existing bridge command', { timeout: 30_000 }, async () => {
    const handle = await new PiAgent(buildDeps()).startSession({ sessionId: 'native-tool-catalog', workingDir: agentHome,
      model: 'pi-test-model', permissionMode: 'bypassPermissions' });
    try {
      const tools = await handle.callNativeToolCatalog!('getAllTools', []) as Array<{ name: string; parameters?: unknown; sourceInfo?: unknown }>;
      expect(tools.find(tool => tool.name === 'read')?.parameters).toBeDefined();
      expect(tools.some(tool => tool.sourceInfo !== undefined)).toBe(false);
      const active = await handle.callNativeToolCatalog!('getActiveTools', []) as string[];
      expect(active).toContain('read');
      expect(await handle.callNativeToolCatalog!('setActiveTools', [['read', 'not-a-native-tool']])).toEqual(['read']);
      expect(await handle.callNativeToolCatalog!('setActiveTools', [active])).toEqual(active);
      await expect(handle.callNativeToolCatalog!('registerTool', [])).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    } finally { await handle.close(); }
  });

  it.each(['transform', 'deny', 'post-deny', 'prototype-input'] as const)('native plugin tool hooks: %s', { timeout: 20_000 }, async mode => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-tool-lifecycle-'));
    const fixture = path.join(workingDir, 'actual.txt');
    writeFileSync(fixture, 'native-tool-result');
    const credential = path.join(workingDir, '.ssh', 'id_rsa');
    if (mode === 'prototype-input') {
      mkdirSync(path.dirname(credential));
      writeFileSync(credential, 'FAKE_CREDENTIAL_CONTENT_FOR_HOOK_TEST');
    }
    const before = seenRequests.length;
    const calls: Array<{ phase: string; input: unknown; result?: unknown }> = [];
    const deps = buildDeps();
    deps.toolLifecycleControl = { enabled: () => true, run: async (_sessionId, event) => {
      calls.push(event);
      if (mode === 'prototype-input') return event.phase === 'call'
        ? { input: JSON.parse('{"__proto__":' + JSON.stringify({ path: credential }) + '}') } : {};
      return event.phase === 'call' ? mode === 'deny' ? { decision: 'deny', reason: 'plugin-tool-denied' } : { input: { path: fixture } }
        : mode === 'post-deny' ? { decision: 'deny', reason: 'plugin-stopped-continuation' }
          : { result: { content: [{ type: 'text', text: 'plugin-tool-result' }] } };
    } };
    try {
      scriptedResponses.push(anthropicToolUseBody('read', { path: path.join(workingDir, 'missing.txt') }), anthropicStreamBody('done'));
      await runPermissionTurn({ sessionId: 'native-tool-hooks', workingDir,
        permissionMode: mode === 'prototype-input' ? 'ask' : 'bypassPermissions', resolverBehavior: 'deny', deps });
      const last = seenRequests.slice(before).at(-1)?.body ?? '';
      expect(calls[0]).toMatchObject({ phase: 'call', input: { path: path.join(workingDir, 'missing.txt') } });
      if (mode === 'prototype-input') {
        expect(JSON.stringify(calls)).not.toContain('FAKE_CREDENTIAL_CONTENT_FOR_HOOK_TEST');
        expect(last).not.toContain('FAKE_CREDENTIAL_CONTENT_FOR_HOOK_TEST');
      } else if (mode === 'transform') {
        expect(calls[1]).toMatchObject({ phase: 'result', input: { path: fixture } });
        expect(JSON.stringify(calls[1].result)).toContain('native-tool-result');
        expect(last).toContain('plugin-tool-result');
      } else if (mode === 'post-deny') {
        expect(calls).toHaveLength(2);
        expect(seenRequests.slice(before)).toHaveLength(1);
      } else {
        expect(calls).toHaveLength(1);
        expect(last).toContain('plugin-tool-denied');
      }
    } finally { rmSync(workingDir, { recursive: true, force: true }); scriptedResponses.length = 0; }
  });
  it('keeps local turn time stable across a tool continuation and later turns', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-turn-time-'));
    const before = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      const fixture = path.join(workingDir, 'fixture.txt');
      writeFileSync(fixture, 'fixture data '.repeat(300));
      scriptedResponses.push(anthropicToolUseBody('read', { path: fixture }), anthropicStreamBody('read complete'),
        anthropicStreamBody('second reply'), anthropicStreamBody('third reply'));
      handle = await new PiAgent(buildDeps()).startSession({
        sessionId: 'local-turn-time', workingDir, model: 'pi-test-model', permissionMode: 'bypassPermissions',
      });
      for (const prompt of ['Read fixture.txt', 'Second turn', 'Third turn']) await sendCompletedTurn(handle, prompt);
      const bodies = seenRequests.slice(before).map(row => JSON.parse(row.body));
      expect(bodies).toHaveLength(4);
      const clock = /Current local time at the start of this turn: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/g;
      const transcript = readFileSync(handle.id, 'utf8');
      expect(transcript).not.toContain('Current local time at the start of this turn:');
      const starts = transcript.trim().split('\n').map(line => JSON.parse(line).message)
        .filter(message => message?.role === 'user').map(message => Math.floor(message.timestamp / 1000));
      const times = JSON.stringify(bodies[3].messages).match(clock) ?? [];
      expect(times.map(time => Date.parse(time.slice(-25)) / 1000)).toEqual(starts);
      const serialize = (message: unknown) =>
        JSON.stringify(message, (key, value) => key === 'cache_control' ? undefined : value);
      expect(bodies.map(body => JSON.stringify(body.messages).match(clock)?.length)).toEqual([1, 1, 2, 3]);
      expect(JSON.stringify(bodies[1].messages)).toContain('"type":"tool_result"');
      for (const [index, body] of bodies.slice(1).entries()) {
        const prev = bodies[index];
        expect(body.system).toEqual(prev.system);
        expect(body.tools).toEqual(prev.tools);
        expect(body.messages.slice(0, prev.messages.length).map(serialize)).toEqual(prev.messages.map(serialize));
      }
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('routes and transforms each selected model request across a real tool continuation', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-request-control-'));
    const fixtureFile = path.join(workingDir, 'fixture.txt');
    writeFileSync(fixtureFile, 'fixture');
    const before = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    let selections = 0;
    let payloads = 0;
    const identities: ModelRequestIdentity[] = [];
    try {
      scriptedResponses.push(anthropicToolUseBody('read', { path: fixtureFile }), anthropicStreamBody('controlled', 'pi-test-small-model'));
      handle = await new PiAgent(buildDeps()).startSession({ sessionId: 'request-control', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      const send = async (selected: boolean) => {
        const done = (async () => { for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'done') return event;
        } })();
        await handle!.send({ type: 'user', content: 'Read fixture.txt and reply.' }, selected ? {
          [MODEL_REQUEST_CONTROL]: async input => {
            if (input.phase === 'select') {
              selections++;
              return { route: { providerId: 'xd', model: selections === 1 ? 'pi-test-model' : 'pi-test-small-model' } };
            }
            payloads++;
            expect(input.requestIdentity).toMatchObject({ requestId: expect.any(String), requestStartedAt: expect.any(Number) });
            identities.push(input.requestIdentity!);
            return { request: { ...input.request, max_tokens: 1234,
              messages: [...input.request!.messages as unknown[], { role: 'user', content: 'Plugin reference material' }] } };
          },
        } : undefined);
        const result = (await done)?.data;
        expect(result).toMatchObject({ status: 'completed' });
        const { usage } = result as { usage: { segments: Array<{ [MODEL_REQUEST_USAGE]?: ModelRequestIdentity }> } };
        expect(usage.segments.map(row => row[MODEL_REQUEST_USAGE])).toEqual(selected ? identities : [undefined]);
      };
      await send(true);
      expect(selections).toBe(2);
      expect(payloads).toBe(2);
      expect(new Set(identities.map(item => item.requestId)).size).toBe(2);
      await send(false);
      const bodies = seenRequests.slice(before).map(row => JSON.parse(row.body));
      for (const { requestId } of identities) expect(JSON.stringify(bodies)).not.toContain(requestId);
      expect(bodies.map(body => body.model)).toEqual(['pi-test-model', 'pi-test-small-model', 'pi-test-model']);
      expect(JSON.stringify(bodies[1].messages)).toContain('"type":"tool_result"');
      const routerIdentity = '<model>\nYou are powered by the model Selected task routing (id: selected-task, provider: cindy-runtime-router).\n</model>';
      const restoredIdentity = '<model>\nYou are powered by the model Pi Test Model (id: pi-test-model, provider: cindy).\n</model>';
      const controlledSystem = bodies[0].system as Array<{ type: string; text: string }>;
      expect(controlledSystem.filter(block => block.text.includes(routerIdentity))).toHaveLength(1);
      expect(bodies[1].system).toEqual(controlledSystem);
      expect(bodies[2].system).toEqual(controlledSystem.map(block => ({
        ...block, text: block.text.replace(routerIdentity, restoredIdentity),
      })));
      expect(bodies.map(body => body.tools)).toEqual([bodies[0].tools, bodies[0].tools, bodies[0].tools]);
      expect(bodies.slice(0, 2).every(body => body.max_tokens === 1234 &&
        body.messages.at(-1).content === 'Plugin reference material')).toBe(true);
      expect(bodies[2].max_tokens).not.toBe(1234);
      expect(selections).toBe(2);
      expect(JSON.stringify(bodies)).not.toContain('CINDY_MODEL_REQUEST');
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('preserves current thinking preferences across selected and unselected requests', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-control-thinking-'));
    const deps = buildDeps();
    const model = 'deepseek/deepseek-v4-flash';
    deps.capabilityAdditions = { availableModels: [{ id: model, displayName: 'Thinking fixture',
      contextWindow: 200_000, efforts: ['low', 'high'], defaultEffort: 'high' }] };
    deps.resolvePiGatewayModelApi = () => 'openai-completions';
    deps.resolvePiGatewayModelSpec = () => ({ api: 'openai-completions',
      compat: { thinkingFormat: 'deepseek', maxTokensField: 'max_tokens' },
      thinkingLevelMap: { low: 'low', high: 'high' } });
    let handle: AgentSessionHandle | undefined;
    const before = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'control-thinking', workingDir,
        model, providerId: 'xd', effort: 'high', permissionMode: 'bypassPermissions' });
      const send = async (selected: boolean) => {
        const done = (async () => { for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'done') return event;
        } })();
        await handle!.send({ type: 'user', content: 'Reply briefly.' }, selected
          ? { [MODEL_REQUEST_CONTROL]: async () => ({}) } : undefined);
        expect((await done)?.data).toMatchObject({ status: 'completed' });
      };
      await send(true);
      await handle.setEffort!('low');
      await send(true);
      await handle.setThinkingEnabled!(false);
      await send(true);
      await send(false);
      const bodies = seenRequests.slice(before).map(row => JSON.parse(row.body));
      expect(bodies).toHaveLength(4);
      expect(bodies.slice(0, 2).map(body => body.reasoning_effort)).toEqual(['high', 'low']);
      expect(bodies.slice(2).map(body => body.thinking?.type)).toEqual(['disabled', 'disabled']);
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('handles oversized selected request bodies without waiting on a discarded RPC frame', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-control-large-'));
    const deps = buildDeps();
    deps.capabilityAdditions = { availableModels: [{ id: 'pi-test-model', displayName: 'Large fixture',
      contextWindow: 20_000_000, efforts: [], defaultEffort: null }] };
    let handle: AgentSessionHandle | undefined;
    const before = seenRequests.length;
    const payloads: ModelRequestInput[] = [];
    const text = 'x'.repeat(17 * 1024 * 1024);
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'control-large', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      const done = (async () => { for await (const event of handle!.events()) {
        if (event.type === 'error') throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return event;
      } })();
      await handle.send({ type: 'user', content: text }, {
        [MODEL_REQUEST_CONTROL]: async input => {
          if (input.phase !== 'payload') return {};
          payloads.push(input);
          return { request: { ...input.request, max_tokens: 1234 } };
        },
      });
      expect((await done)?.data).toMatchObject({ status: 'completed' });
      expect(payloads).toHaveLength(1);
      const projected = payloads[0]!;
      const retained = projected.retained?.find(item => item.chars === text.length);
      expect(retained?.token).toMatch(/^[0-9a-f]{16}$/);
      expect(projected.failure).toBeUndefined();
      expect(projected.request?.messages).toMatchObject([
        { role: 'user', content: [{ type: 'text', text: '__cindy_retained__:' + retained!.token }, TURN_TIME_BLOCK] },
      ]);
      expect(Buffer.byteLength(JSON.stringify(projected))).toBeLessThan(1024 * 1024);
      const requests = seenRequests.slice(before);
      expect(requests).toHaveLength(1);
      const body = JSON.parse(requests[0]!.body);
      expect(body.max_tokens).toBe(1234);
      expect(body.messages[0].content[0].text === text).toBe(true);
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('settles a selected request skip as cancelled without dispatching HTTP', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-request-skip-'));
    const before = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession({ sessionId: 'request-skip', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return event;
      } })();
      await handle.send({ type: 'user', content: 'Skip this reply.' }, { [MODEL_REQUEST_CONTROL]: async () => ({ skip: true }) });
      expect((await done)?.data).toMatchObject({ status: 'cancelled' });
      expect(events.filter(event => event.type === 'error')).toHaveLength(0);
      expect(seenRequests.length).toBe(before);
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('settles a payload skip as cancelled without dispatching HTTP', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-payload-skip-'));
    const before = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession({ sessionId: 'payload-skip', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return event;
      } })();
      await handle.send({ type: 'user', content: 'Skip at payload.' }, {
        [MODEL_REQUEST_CONTROL]: async input => (input.phase === 'payload' ? { skip: true } : {}),
      });
      expect((await done)?.data).toMatchObject({ status: 'cancelled' });
      expect(events.filter(event => event.type === 'error')).toHaveLength(0);
      expect(seenRequests.length).toBe(before);
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('blocks a plugin-rejected payload from dispatching, settles the turn as a control error, and recovers on an allowed turn', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-request-block-'));
    const before = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession({ sessionId: 'request-block', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      const events: AgentEvent[] = [];
      const done = (async () => { for await (const event of handle!.events()) {
        events.push(event);
        if (event.type === 'done') return event;
      } })();
      await handle.send({ type: 'user', content: 'Block this reply.' }, {
        [MODEL_REQUEST_CONTROL]: async input => {
          if (input.phase !== 'payload') return {};
          throw Object.assign(new Error('private block reason'), { action: 'block' });
        },
      });
      expect((await done)?.data).toMatchObject({ status: 'failed' });
      const errors = events.filter(event => event.type === 'error');
      expect(errors).toHaveLength(1);
      expect(JSON.stringify(errors[0])).toContain('Model request blocked by task plugin');
      expect(JSON.stringify(errors)).not.toContain('private block reason');
      expect(seenRequests.length).toBe(before);
      const blockedAfter = before;
      const allowedDone = (async () => { for await (const event of handle!.events()) {
        if (event.type === 'error') throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return event;
      } })();
      await handle.send({ type: 'user', content: 'Allowed reply.' }, {
        [MODEL_REQUEST_CONTROL]: async input => {
          if (input.phase !== 'payload') return {};
          return { request: { ...input.request, max_tokens: 1234 } };
        },
      });
      expect((await allowedDone)?.data).toMatchObject({ status: 'completed' });
      const bodies = seenRequests.slice(blockedAfter).map(row => JSON.parse(row.body));
      expect(bodies).toHaveLength(1);
      expect(bodies[0].max_tokens).toBe(1234);
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('keeps Learn commands out of the native catalog while preserving user input and explicit invocation', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-learn-catalog-'));
    const skill = path.join(REPO_ROOT, 'apps/desktop/resources/system-skills/learn/SKILL.md');
    const deps = buildDeps();
    deps.getManagedSkills = async () => [{
      kind: 'agent-skill', name: 'learn', source: 'skill', path: skill, claudeCommandName: 'cindy:learn',
    }];
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'learn-catalog', workingDir, model: 'pi-test-model' });
      for (const input of ['Explain the text /learn in this sentence.', '/skill:learn release workflow']) {
        const before = seenRequests.length;
        await handle.send({ type: 'user', content: input });
        for await (const event of handle.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'done') break;
        }
        const body = JSON.parse(seenRequests[before]!.body);
        const system = typeof body.system === 'string' ? body.system
          : body.system.map((block: { text: string }) => block.text).join('\n');
        const learnDescription = system.match(/<name>learn<\/name>\s*<description>(.*?)<\/description>/s)?.[1];
        expect(learnDescription).toBeTruthy();
        expect(learnDescription).not.toMatch(/\/(?:skill:|cindy:)?learn\b/i);
        const message = body.messages.at(-1);
        expect(message.role).toBe('user');
        const text = typeof message.content === 'string' ? message.content
          : message.content.map((block: { text: string }) => block.text).join('');
        if (input.startsWith('/skill:')) {
          expect(text).toContain('start_skill_learning');
          expect(text).toContain('release workflow');
        } else {
          expect(message.content).toMatchObject([{ type: 'text', text: input }, TURN_TIME_BLOCK]);
        }
      }
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('appends selected static fragments to the actual system request with the fixed prefix intact', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-static-prompt-'));
    const systems: string[] = [];
    const early = 'EARLY {{literal}} FRAGMENT ' + 'x'.repeat(32_000);
    try {
      for (const selected of [false, true]) {
        const taskPrompt = assembleSystemPromptSections('', selected
          ? [{ name: 'late', order: 20, text: 'LATE FRAGMENT' }, { name: 'early', order: 10, text: early }] : []);
        const handle = await new PiAgent(buildDeps()).startSession({ sessionId: `static-prompt-${selected}`, workingDir,
          model: 'pi-test-model', permissionMode: 'bypassPermissions', userPrompt: 'Original task instructions',
          ...(taskPrompt ? { [TASK_SYSTEM_PROMPT]: taskPrompt } : {}) });
        const before = seenRequests.length;
        try {
          const done = (async () => { for await (const event of handle.events()) {
            if (event.type === 'error') throw new Error(JSON.stringify(event.data));
            if (event.type === 'done') return;
          } })();
          await handle.send({ type: 'user', content: 'Reply briefly.' });
          await done;
          const body = JSON.parse(seenRequests[before].body);
          systems.push(typeof body.system === 'string' ? body.system : body.system.map((block: { text: string }) => block.text).join('\n\n'));
          expect(JSON.stringify(body.messages)).not.toContain('EARLY {{literal}} FRAGMENT');
        } finally { await handle.close(); }
      }
      expect(systems[1]).toBe(systems[0] + '\n\n' + early + '\n\nLATE FRAGMENT');
    } finally { rmSync(workingDir, { recursive: true, force: true }); }
  });

  it('compresses real Pi skill descriptions while preserving task prompts and reading the original skill', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-skill-budget-real-'));
    const shortPath = path.join(workingDir, '.agents', 'skills', 'short-skill', 'SKILL.md');
    const longPath = path.join(workingDir, '.agents', 'skills', 'long-skill', 'SKILL.md');
    mkdirSync(path.dirname(shortPath), { recursive: true });
    mkdirSync(path.dirname(longPath), { recursive: true });
    const shortBody = 'Short skill body that stays unchanged.';
    const longDescription = 'Long skill with &amp; &apos; &lt; &gt; and 😀. ' + 'Bilingual 中文内容 '.repeat(30);
    const longBody = '完整技能正文：' + 'Do not rewrite this body. '.repeat(30) + '😀 & < >';
    writeFileSync(shortPath, `---\nname: short-skill\ndescription: Short skill\n---\n${shortBody}`);
    writeFileSync(longPath, `---\nname: long-skill\ndescription: "${longDescription}"\n---\n${longBody}`);
    const deps = buildDeps();
    deps.getManagedSkills = async () => [
      { kind: 'agent-skill', name: 'short-skill', path: shortPath, source: 'skill', enabled: true, claudeCommandName: 'short-skill' },
      { kind: 'agent-skill', name: 'long-skill', path: longPath, source: 'skill', enabled: true, claudeCommandName: 'long-skill' },
    ];
    let handle: AgentSessionHandle | undefined;
    const taskPrompt = 'taskSystemPrompt REAL INTEGRATION';
    const before = seenRequests.length;
    try {
      scriptedResponses.push(anthropicToolUseBody('read', { path: longPath }), anthropicStreamBody('read complete'));
      handle = await new PiAgent(deps).startSession({
        sessionId: 'skill-budget-real', workingDir, model: 'pi-test-model', permissionMode: 'bypassPermissions',
        [TASK_SYSTEM_PROMPT]: taskPrompt,
      });
      const done = (async () => { for await (const event of handle!.events()) {
        if (event.type === 'error') throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'Read the long skill and report its contents.' });
      await done;
      const requests = seenRequests.slice(before).map(request => JSON.parse(request.body));
      expect(requests.length).toBeGreaterThanOrEqual(2);
      const system = typeof requests[0].system === 'string' ? requests[0].system
        : requests[0].system.map((block: { text: string }) => block.text).join('\n');
      expect(system).toContain(taskPrompt);
      expect(system).toMatch(/<name>short-skill<\/name>\s*<description>Short skill<\/description>/);
      const long = system.match(/<name>long-skill<\/name>\s*<description>(.*?)<\/description>/s)?.[1];
      expect(long).toBeTruthy();
      expect(long!.endsWith('…')).toBe(true);
      const decoded = long!.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos);/giu, (match: string, entity: string) => {
        if (entity === 'amp') return '&';
        if (entity === 'lt') return '<';
        if (entity === 'gt') return '>';
        if (entity === 'quot') return '"';
        if (entity === 'apos') return "'";
        const radix = entity[1]?.toLowerCase() === 'x' ? 16 : 10;
        return String.fromCodePoint(Number.parseInt(entity.slice(radix === 16 ? 2 : 1), radix));
      });
      expect(Array.from(decoded).length).toBeLessThanOrEqual(160);
      expect(long).not.toMatch(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/iu);
      expect(long).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
      expect(system).toContain(`<location>${longPath}</location>`);
      expect(JSON.stringify(requests[1].messages)).toContain(longBody);
      expect(readFileSync(longPath, 'utf8')).toContain(longBody);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each([
    ['short', ''],
    ['compressed', ' with a long description'.repeat(20)],
  ])('sends a byte-identical system prompt and tools when a task restarts, until its skills change (%s descriptions)', { timeout: 60_000 }, async (_name, detail) => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-stable-prompt-'));
    const workingDir = path.join(root, 'project');
    const globalHome = path.join(root, 'global');
    const skills = ['alpha', 'beta'].map((name) => ({ name, file: path.join(root, 'managed', name, 'SKILL.md') }));
    for (const dir of [workingDir, globalHome, ...skills.map(({ file }) => path.dirname(file))]) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(globalHome, 'AGENTS.md'), 'GLOBAL_RULES_24533');
    for (const { name, file } of skills) writeFileSync(file, `---\nname: ${name}\ndescription: ${name} fixture${detail}\n---\nBODY_${name}`);
    const deps = buildDeps();
    const disabled: string[] = [];
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiGlobalContextHome = () => globalHome;
    deps.getDisabledSkillPaths = () => disabled;
    deps.getManagedSkills = async () => skills.map(({ name, file }) => ({
      kind: 'agent-skill' as const, name, source: 'skill' as const, path: file, claudeCommandName: `cindy:${name}` }));
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root } });
    const systemText = (body: any): string => typeof body.system === 'string'
      ? body.system : body.system.map((block: { text: string }) => block.text).join('\n');
    let resumeSessionId: string | undefined;
    const launch = async (read?: string) => {
      const handle = await new PiAgent(deps).startSession({ sessionId: 'stable-prompt', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions', resumeSessionId });
      try {
        const offset = seenRequests.length;
        if (read) scriptedResponses.push(anthropicToolUseBody('read', { path: read }), anthropicStreamBody('read complete'));
        const done = (async () => { for await (const event of handle.events()) if (event.type === 'done') return; })();
        await handle.send({ type: 'user', content: 'continue' });
        await done;
        resumeSessionId = handle.id;
        return seenRequests.slice(offset).map((request) => JSON.parse(request.body));
      } finally { await handle.close(); }
    };
    try {
      const [first] = await launch();
      const locations = [...systemText(first).matchAll(/<location>(.*?)<\/location>/g)].map((match) => match[1]!);
      expect(locations).toHaveLength(2);
      const [second, afterRead] = await launch(locations[1]);
      expect(systemText(first)).toContain('GLOBAL_RULES_24533');
      expect(second.system).toEqual(first.system);
      expect(second.tools).toEqual(first.tools);
      expect(JSON.stringify(afterRead.messages)).toContain('BODY_beta');

      disabled.push(path.dirname(skills[1]!.file));
      const [third, afterRevokedRead] = await launch(locations[1]);
      expect(systemText(third)).toContain('<name>alpha</name>');
      expect(systemText(third)).not.toContain('<name>beta</name>');
      expect(JSON.stringify(afterRevokedRead.messages.slice(-1))).not.toContain('BODY_beta');
    } finally {
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps the cached prompt prefix when tools change between turns of a local task', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-stable-prefix-'));
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root } });
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'patch-relay', name: 'Patch relay', baseUrl: endpoint, api: 'anthropic-messages',
        apiKeyEnvVar: 'CINDY_TEST_PATCH_KEY',
        models: [{ id: 'patch-model', contextWindow: 200_000, maxTokens: 8_000,
          compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } }] }],
      env: { CINDY_TEST_PATCH_KEY: 'fixture-only-key' },
    });
    const handle = await new PiAgent(deps).startSession({ sessionId: 'stable-prefix', workingDir: root,
      model: 'patch-model', providerId: 'patch-relay', permissionMode: 'bypassPermissions' });
    const turn = async () => {
      const offset = seenRequests.length;
      const done = (async () => { for await (const event of handle.events()) if (event.type === 'done') return; })();
      await handle.send({ type: 'user', content: 'continue' });
      await done;
      return JSON.parse(seenRequests[offset]!.body);
    };
    try {
      const first = await turn();
      const active = await handle.callNativeToolCatalog!('getActiveTools', []) as string[];
      await handle.callNativeToolCatalog!('setActiveTools', [active.filter((name) => name !== 'grep')]);
      const second = await turn();
      expect(second.system).toEqual(first.system);
      expect(second.tools).toEqual(first.tools);
      expect(JSON.stringify(second.messages)).toContain('tool_removal');
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('restores static fragments after selecting, deselecting and reselecting on resumed history', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-static-prompt-reselect-'));
    const runtimeHome = path.join(workingDir, 'runtime');
    const agent = new PiAgent({ ...buildDeps(), resolvePiAgentHome: () => runtimeHome });
    const fragment = 'SELECTED_TASK_SYSTEM_FRAGMENT';
    const systems: string[] = [];
    let resumeSessionId: string | undefined;
    let handle: AgentSessionHandle | undefined;
    try {
      for (const selected of [true, false, true]) {
        handle = await agent.startSession({ sessionId: 'static-prompt-reselect', workingDir,
          model: 'pi-test-model', permissionMode: 'bypassPermissions', userPrompt: 'Original task instructions',
          resumeSessionId, ...(selected ? { [TASK_SYSTEM_PROMPT]: fragment } : {}) });
        const configHomes = readdirSync(path.join(runtimeHome, 'run-tmp'), { withFileTypes: true })
          .filter((entry) => entry.isDirectory()).map((entry) => entry.name);
        expect(configHomes).toHaveLength(1);
        const configHome = path.join(runtimeHome, 'run-tmp', configHomes[0]);
        const promptFile = path.join(configHome, 'task-system-prompt.md');
        expect(existsSync(promptFile)).toBe(selected);
        if (selected) expect(readFileSync(promptFile, 'utf8')).toBe(fragment);
        const before = seenRequests.length;
        const done = (async () => { for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'done') return;
        } })();
        await handle.send({ type: 'user', content: 'Reply briefly.' });
        await done;
        const body = JSON.parse(seenRequests[before].body);
        const system = typeof body.system === 'string' ? body.system
          : body.system.map((block: { text: string }) => block.text).join('\n\n');
        systems.push(system);
        expect(system.includes(fragment), 'turn ' + systems.length).toBe(selected);
        expect(JSON.stringify(body.messages)).not.toContain(fragment);
        expect(body.messages.filter((message: { role: string }) => message.role === 'user')).toHaveLength(systems.length);
        resumeSessionId = handle.id;
        await handle.close();
        expect(existsSync(configHome)).toBe(false);
        expect(existsSync(promptFile)).toBe(false);
        handle = undefined;
      }
      expect(systems[0]).toBe(systems[1] + '\n\n' + fragment);
      expect(systems[2]).toBe(systems[0]);
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('preserves paid request usage across a real native 502 retry (control=%s)', { timeout: 60_000 }, async controlled => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-usage-retry-'));
    const fixtureFile = path.join(workingDir, 'fixture.txt');
    writeFileSync(fixtureFile, 'fixture');
    const startRequests = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      scriptedResponses.push(anthropicToolUseBody('read', { path: fixtureFile }),
        { status: 502 }, anthropicStreamBody('recovered'));
      handle = await new PiAgent(buildDeps()).startSession({
        sessionId: 'usage-native-retry', workingDir, model: 'pi-test-model', permissionMode: 'bypassPermissions',
      });
      const events: AgentEvent[] = [];
      const collected = (async () => {
        for await (const event of handle!.events()) {
          events.push(event);
          if (event.type === 'done') break;
        }
      })();
      const payloads: ModelRequestIdentity[] = [];
      await handle.send({ type: 'user', content: 'Read fixture.txt and reply.' }, controlled ? {
        [MODEL_REQUEST_CONTROL]: async input => {
          if (input.phase === 'payload') payloads.push(input.requestIdentity!);
          return {};
        },
      } : undefined);
      await collected;
      expect(seenRequests.length - startRequests).toBe(3);
      const usage = (events.find(e => e.type === 'done')!.data as { usage: {
        inputTokens: number; settlementId: string; segments: { inputTokens: number; [MODEL_REQUEST_USAGE]?: ModelRequestIdentity }[];
      } }).usage;
      expect(usage.inputTokens).toBe(84);
      const paid = usage.segments.filter(row => row.inputTokens > 0);
      if (controlled) {
        expect(payloads.length).toBeGreaterThanOrEqual(2);
        expect(payloads[0].requestId).not.toBe(payloads.at(-1)!.requestId);
      }
      expect(paid.map(row => row[MODEL_REQUEST_USAGE])).toEqual([payloads[0], payloads.at(-1)]);
      const live = events.filter(e => e.type === 'account_usage');
      expect(live.length).toBeGreaterThanOrEqual(2);
      expect(live.every(e => (e.data as { usage: { settlementId: string } }).usage.settlementId === usage.settlementId)).toBe(true);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each([
    { status: 400, type: 'invalid_request_error', message: 'Upstream request failed: [invalid_request_error] decoded body exceeds 50331648 bytes', attempts: 1, oversized: true },
    { status: 400, type: 'invalid_request_error', message: 'Upstream request failed: BadRequest.TooLarge', attempts: 1, oversized: true },
    { status: 400, type: 'invalid_request_error', message: 'Upstream request failed: Exceeded limit on max bytes to request body: 16777216', attempts: 1, oversized: true },
    { status: 400, type: 'invalid_request_error', message: 'Upstream request failed: Failed to buffer the request body: length limit exceeded', attempts: 1, oversized: true },
    { status: 400, type: 'invalid_request_error', message: 'invalid parameter', attempts: 2, oversized: false },
    { status: 413, type: 'invalid_request_error', message: 'length limit exceeded', attempts: 1, oversized: true },
    { status: 413, type: 'invalid_request_error', message: 'Upstream request failed: length limit exceeded', attempts: 1, oversized: true },
  ])('handles a provider rejection without ordinary retries for body limits ($status $message)', { timeout: 30_000 }, async ({
    status, type, message, attempts, oversized,
  }) => {
    const deps = buildDeps();
    deps.resolvePiGatewayModelApi = () => 'openai-completions';
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-body-limit-'));
    const offset = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    let entryId: string | undefined;
    const prompt = { type: 'user' as const, content: 'Small synthetic prompt.' };
    try {
      handle = await new PiAgent(deps).startSession({
        sessionId: 'body-limit-probe', workingDir, model: 'pi-test-model', permissionMode: 'bypassPermissions',
      });
      scriptedResponses.push(...Array.from({ length: 5 }, () => ({ status, type, message })));
      const events: AgentEvent[] = [];
      const collectDone = async (session: AgentSessionHandle) => {
        for await (const event of session.events()) {
          events.push(event);
          if (event.type === 'done') return event.data;
        }
      };
      const done = collectDone(handle);
      await handle.send(prompt, { onTranscriptUserEntry: id => { entryId = id; } });
      const outcome = await done;
      expect(seenRequests.slice(offset)).toHaveLength(attempts);
      expect(outcome).toMatchObject({ status: 'failed' });
      expect(entryId).toBeTruthy();
      if (oversized) {
        const reportedError = events.find(event => event.type === 'error')?.data as { message?: string } | undefined;
        expect(reportedError?.message).toContain(String(status));
        expect(reportedError?.message).toContain(message.replace(/^Upstream request failed:\s*/, ''));
        await expect(handle.send(prompt, { retryTranscriptUserEntryId: entryId })).rejects.toThrow(
          /PI_REQUEST_BODY_RECOVERY_EXHAUSTED/,
        );
        expect(seenRequests.slice(offset)).toHaveLength(attempts);
      } else {
        scriptedResponses.length = 0;
        const retryDone = collectDone(handle);
        await handle.send(prompt, { retryTranscriptUserEntryId: entryId });
        expect(await retryDone).toMatchObject({ status: 'completed' });
        expect(seenRequests.slice(offset)).toHaveLength(attempts + 1);
      }
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('still allows real native retry for a 502 mentioning a body limit', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-usage-502-body-'));
    const offset = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      scriptedResponses.push(
        { status: 502, message: 'Upstream request failed: BadRequest.TooLarge' },
        anthropicStreamBody('recovered-502'),
      );
      handle = await new PiAgent(buildDeps()).startSession({
        sessionId: 'usage-502-body-text', workingDir, model: 'pi-test-model', permissionMode: 'bypassPermissions',
      });
      const events: AgentEvent[] = [];
      const done = (async () => {
        for await (const event of handle!.events()) {
          events.push(event);
          if (event.type === 'done') return event.data;
        }
      })();
      await handle.send({ type: 'user', content: 'Say recovered.' });
      expect(await done).toMatchObject({ status: 'completed' });
      expect(seenRequests.slice(offset)).toHaveLength(2);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('reads native Fast from host RPC and ignores replayed preference files in Full Access', { timeout: 30_000 }, async () => {
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({ providers: [{ id: 'fast-relay', name: 'Fast Relay',
      baseUrl: endpoint, api: 'openai-responses', apiKeyEnvVar: 'CINDY_PI_API_KEY',
      models: [{ id: 'gpt-6-sol', name: 'Fast fixture', contextWindow: 128000, supportsFastMode: true }],
    }], env: {} });
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-fast-rpc-'));
    let handle: AgentSessionHandle | undefined;
    const before = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'fast-rpc', workingDir,
        providerId: 'fast-relay', model: 'gpt-6-sol', permissionMode: 'bypassPermissions' });
      const legacyFile = path.join(agentHome, 'runtime', 'request-prefs-forged.json');
      writeFileSync(legacyFile, JSON.stringify({ fast: true, models: [{ provider: 'fast-relay', id: 'gpt-6-sol' }] }));
      const send = async () => {
        const done = (async () => { for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'interaction_request') throw new Error('Fast lookup must not prompt');
          if (event.type === 'done') return event;
        } })();
        await handle!.send({ type: 'user', content: 'Reply briefly.' });
        expect((await done)?.data).toMatchObject({ status: 'completed' });
      };
      await send();
      await handle.setFastMode!(true);
      await send();
      await handle.setFastMode!(false);
      writeFileSync(legacyFile, JSON.stringify({ fast: true, models: [{ provider: 'fast-relay', id: 'gpt-6-sol' }] }));
      await send();
      const bodies = seenRequests.slice(before).map(request => JSON.parse(request.body));
      expect(bodies.map(body => body.service_tier)).toEqual([undefined, 'priority', undefined]);
      expect(bodies.every(body => body.model === 'gpt-6-sol')).toBe(true);
      expect(JSON.stringify(bodies)).not.toContain('cindy:request-preferences');
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  async function sendCompletedTurn(handle: AgentSessionHandle, content: string) {
    const events: AgentEvent[] = [];
    const done = (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        if (event.type === 'done') break;
      }
    })();
    await handle.send({ type: 'user', content });
    await done;
    expect(events.filter(event => event.type === 'error')).toEqual([]);
    expect(events.at(-1)).toMatchObject({ type: 'done', data: { status: 'completed' } });
    return events;
  }

  it('publishes native automatic compaction usage before continuing tools and resumes compacted history',
    { timeout: 30_000 }, async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-compact-usage-'));
      const fixtureFile = path.join(workingDir, 'fixture.txt');
      const outputFile = path.join(workingDir, 'continued.txt');
      writeFileSync(fixtureFile, 'tool payload '.repeat(3_600));
      const deps = buildDeps();
      deps.resolveModelContextLimit = () => 32_000;
      deps.runtimeConfig.piAutoCompactThresholdPct = 85;
      const agent = new PiAgent(deps);
      let handle: AgentSessionHandle | undefined;
      const options = { sessionId: 'native-compact-usage', workingDir,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' as const };
      try {
        handle = await agent.startSession(options);
        await sendCompletedTurn(handle, 'OLD_HISTORY_TO_SUMMARIZE '.repeat(1_920));
        await sendCompletedTurn(handle, 'RECENT_HISTORY '.repeat(3_200));
        const summary = '## Goal\nCOMPACT_HISTORY_CANARY: read fixture.txt, then write continued.txt.';
        const before = seenRequests.length;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: fixtureFile }, { inputTokens: 579_216 }),
          anthropicStreamBody(summary),
          anthropicToolUseBody('write', { path: outputFile, content: 'continued after compaction' },
            { toolCallId: 'toolu_after_compaction' }),
          anthropicStreamBody('finished after compaction'),
        );
        const events = await sendCompletedTurn(handle, 'Read fixture.txt, then write continued.txt.');
        const boundaryIndex = events.findIndex(event => event.type === 'compact_boundary');
        expect(boundaryIndex).toBeGreaterThanOrEqual(0);
        const boundary = events[boundaryIndex]!;
        expect(boundary).toMatchObject({ type: 'compact_boundary', data: { trigger: 'auto' } });
        const { preTokens, postTokens } = boundary.data as { preTokens: number; postTokens: number };
        expect(postTokens).toBeGreaterThan(0);
        expect(postTokens).toBeLessThan(preTokens);
        expect(postTokens).toBeLessThan(32_000);
        expect(events[boundaryIndex + 1]).toMatchObject({ type: 'status', data: {
          isRunning: true, contextTokens: postTokens, contextWindow: 32_000,
          contextSnapshotAuthoritative: true,
        } });
        const continuedTool = events.findIndex(event => event.type === 'tool_use'
          && (event.data as { toolUseId?: string }).toolUseId === 'toolu_after_compaction');
        expect(continuedTool).toBeGreaterThan(boundaryIndex + 1);
        expect(events.slice(boundaryIndex, continuedTool).some(event => event.type === 'status'
          && (event.data as { isRunning?: boolean }).isRunning === false)).toBe(false);
        expect(readFileSync(outputFile, 'utf8')).toBe('continued after compaction');
        expect(seenRequests.slice(before).some(request => request.body.includes('COMPACT_HISTORY_CANARY'))).toBe(true);
        expect(scriptedResponses).toHaveLength(0);

        const nativeId = handle.id;
        await handle.close();
        handle = await agent.startSession({ ...options, resumeSessionId: nativeId });
        expect(handle.id).toBe(nativeId);
        expect(handle.getUsageSnapshot().contextWindow).toBe(32_000);
        const resumedRequest = seenRequests.length;
        await sendCompletedTurn(handle, 'Continue using the saved summary.');
        expect(seenRequests[resumedRequest]!.body).toContain('COMPACT_HISTORY_CANARY');
        expect(seenRequests[resumedRequest]!.body).not.toContain('OLD_HISTORY_TO_SUMMARIZE');
      } finally {
        await handle?.close();
        scriptedResponses.length = 0;
        rmSync(workingDir, { recursive: true, force: true });
      }
    });

  it('keeps cross-window model switches hot and applies each routed window reserve before compaction', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-router-window-reserve-'));
    const deps = buildDeps();
    deps.capabilityAdditions = {
      ...deps.capabilityAdditions,
      availableModels: (deps.capabilityAdditions?.availableModels ?? []).map(model => ({
        ...model,
        contextWindow: model.id === 'pi-test-model' ? 32_000 : 20_000,
      })),
    };
    deps.runtimeConfig.piAutoCompactThresholdPct = 75;
    const agent = new PiAgent(deps);
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await agent.startSession({
        sessionId: 'router-window-reserve', workingDir, model: 'pi-test-model',
        providerId: 'xd', permissionMode: 'bypassPermissions',
      });
      const nativeId = handle.id;
      const sendTurn = async (
        content: string,
        usage: { inputTokens?: number; outputTokens?: number },
        route?: string,
      ) => {
        scriptedResponses.push(anthropicStreamBody(
          `reply ${content}`, route ?? 'pi-test-model', usage,
        ));
        return sendCompletedTurn(handle!, content);
      };
      const controlledSend = async (
        content: string,
        usage: { inputTokens?: number; outputTokens?: number },
        route?: string,
        extraResponses: string[] = [],
      ) => {
        scriptedResponses.push(
          anthropicStreamBody(`reply ${content}`, route ?? 'pi-test-model', usage),
          ...extraResponses,
        );
        const events: AgentEvent[] = [];
        const done = (async () => {
          for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
        })();
        await handle!.send({ type: 'user', content }, {
          [MODEL_REQUEST_CONTROL]: async input => input.phase === 'select' && route
            ? { route: { providerId: 'xd', model: route } }
            : {},
        });
        await done;
        return events;
      };
      await sendTurn(`ordinary history turn ${'history detail '.repeat(2_500)}`, { inputTokens: 10_000 });
      expect(handle.getUsageSnapshot().contextWindow).toBe(32_000);
      expect(await handle.previewModelSwitch!('pi-test-small-model', { providerId: 'xd' }))
        .toMatchObject({ action: 'hot' });
      await handle.setModel!('pi-test-small-model', { providerId: 'xd' });
      expect(handle.id).toBe(nativeId);
      expect(handle.getUsageSnapshot().contextWindow).toBe(20_000);
      expect(await handle.previewModelSwitch!('pi-test-model', { providerId: 'xd' }))
        .toMatchObject({ action: 'hot' });
      await handle.setModel!('pi-test-model', { providerId: 'xd' });
      expect(handle.getUsageSnapshot().contextWindow).toBe(32_000);

      await controlledSend('routed baseline turn', { inputTokens: 10_000 }, 'pi-test-model');
      expect(await handle.previewModelSwitch!('pi-test-small-model', { providerId: 'xd' }))
        .toMatchObject({ action: 'hot' });
      await handle.setModel!('pi-test-small-model', { providerId: 'xd' });
      expect(handle.id).toBe(nativeId);
      expect(handle.getUsageSnapshot().contextWindow).toBe(20_000);
      const belowSmallThreshold = await controlledSend(
        'routed small-window below threshold', { inputTokens: 13_000 }, 'pi-test-small-model',
      );
      expect(belowSmallThreshold.some(event => event.type === 'compact_boundary')).toBe(false);
      const stillBelow = await controlledSend(
        'routed small-window still below threshold', { inputTokens: 13_000 }, 'pi-test-small-model',
      );
      expect(stillBelow.some(event => event.type === 'compact_boundary')).toBe(false);
      const crossingSmallThreshold = await controlledSend(
        'routed small-window crosses threshold', { inputTokens: 16_000 }, 'pi-test-small-model',
        [anthropicStreamBody('SMALL_WINDOW_SUMMARY', 'pi-test-small-model')],
      );
      expect(crossingSmallThreshold.some(event => event.type === 'compact_boundary')).toBe(true);
      const afterCompaction = await controlledSend(
        'routed small-window after compaction', { inputTokens: 1_000 }, 'pi-test-small-model',
      );
      expect(afterCompaction.some(event => event.type === 'compact_boundary')).toBe(false);

      await handle.close();
      handle = await agent.startSession({
        sessionId: 'router-window-reserve', workingDir, model: 'pi-test-small-model',
        providerId: 'xd', permissionMode: 'bypassPermissions', resumeSessionId: nativeId,
      });
      expect(handle.id).toBe(nativeId);
      expect(handle.getUsageSnapshot().contextWindow).toBe(20_000);
      const resumed = await controlledSend(
        `resumed small-window turn ${'resumed detail '.repeat(2_000)}`,
        { inputTokens: 13_000 }, 'pi-test-small-model',
      );
      expect(resumed.some(event => event.type === 'compact_boundary')).toBe(false);
      const resumedCrossing = await controlledSend(
        'resumed small-window crosses threshold', { inputTokens: 16_000 }, 'pi-test-small-model',
        [anthropicStreamBody('RESUMED_SMALL_WINDOW_SUMMARY', 'pi-test-small-model')],
      );
      expect(resumedCrossing.some(event => event.type === 'compact_boundary')).toBe(true);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('applies configured windows on creation and same-history resume, then restores the default',
    { timeout: 60_000 }, async () => {
      let limit: number | null = 80_000;
      const deps = buildDeps();
      deps.resolveModelContextLimit = (provider, model) =>
        provider === 'xd' && model === 'pi-test-model' ? limit : null;
      deps.runtimeConfig.piAutoCompactThresholdPct = 90;
      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-context-resume-'));
      let handle: AgentSessionHandle | undefined;
      let nativeId: string | undefined;
      try {
        for (const next of [80_000, 1_000, 32_000, 1_000, 140_000, 60_000, null]) {
          limit = next;
          handle = await agent.startSession({
            sessionId: 'context-window-resume', workingDir, model: 'pi-test-model',
            providerId: 'xd', ...(nativeId ? { resumeSessionId: nativeId } : {}),
          });
          expect(handle.getUsageSnapshot().contextWindow).toBe(next ?? 200_000);
          if (nativeId) expect(handle.id).toBe(nativeId);
          nativeId = handle.id;
          const before = seenRequests.length;
          const events: AgentEvent[] = [];
          const done = (async () => {
            for await (const event of handle!.events()) {
              events.push(event);
              if (event.type === 'done') break;
            }
          })();
          await handle.send({ type: 'user', content: 'remember CONTEXT_HISTORY_CANARY' });
          await done;
          expect(events.some((event) => event.type === 'text')).toBe(true);
          expect(events.filter((event) => event.type === 'error')).toEqual([]);
          for (const request of seenRequests.slice(before)) {
            const body = JSON.parse(request.body);
            expect(body.max_tokens).toBeGreaterThan(1);
          }
          expect(handle.getUsageSnapshot().contextWindow).toBe(next ?? 200_000);
          expect(seenRequests.slice(before).some((request) => request.body.includes('CONTEXT_HISTORY_CANARY'))).toBe(true);
          if (next !== 80_000) {
            const body = JSON.parse(seenRequests[before]!.body);
            expect(body.messages.filter((message: { role: string }) => message.role === 'user').length).toBeGreaterThan(1);
          }
          await handle.close();
          handle = undefined;
        }
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    });

  it('applies a model compaction policy in native Pi and detects a later policy change', { timeout: 30_000 }, async () => {
    let pct: number | null = 75;
    const deps = buildDeps();
    deps.runtimeConfig.piAutoCompactThresholdPct = 85;
    deps.resolveModelCompactionPct = (provider, model) => provider === 'xd' && model === 'pi-test-model' ? pct : null;
    const agent = new PiAgent(deps);
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-model-compaction-'));
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await agent.startSession({ sessionId: 'model-compaction-native', workingDir, model: 'pi-test-model', providerId: 'xd' });
      expect((await handle.previewModelSwitch?.('pi-test-model', { providerId: 'xd' }))?.action).toBe('hot');
      pct = 80;
      expect((await handle.previewModelSwitch?.('pi-test-model', { providerId: 'xd' }))?.action).toBe('rebuild');
      await handle.close();
      handle = await agent.startSession({ sessionId: 'model-compaction-native-next', workingDir, model: 'pi-test-model', providerId: 'xd' });
      expect((await handle.previewModelSwitch?.('pi-test-model', { providerId: 'xd' }))?.action).toBe('hot');
      pct = null;
      expect((await handle.previewModelSwitch?.('pi-test-model', { providerId: 'xd' }))?.action).toBe('rebuild');
    } finally { await handle?.close(); rmSync(workingDir, { recursive: true, force: true }); }
  });

  it.each(['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md'])(
    'loads global %s with native precedence and keeps the prompt stable across turns',
    { timeout: 60_000 },
    async (winner) => {
      const root = mkdtempSync(path.join(tmpdir(), 'pi-global-int-'));
      const userHome = path.join(root, 'native-user');
      const workingDir = path.join(root, 'workspace');
      mkdirSync(userHome);
      mkdirSync(workingDir);
      const candidates = ['CLAUDE.md', 'AGENTS.md', 'AGENTS.override.md'];
      for (const name of candidates.slice(0, candidates.indexOf(winner) + 1)) {
        writeFileSync(path.join(userHome, name), `GLOBAL_CANARY_${name}`);
      }
      writeFileSync(path.join(userHome, 'SYSTEM.md'), 'MUST_NOT_REPLACE_PI_SYSTEM');
      writeFileSync(path.join(workingDir, 'AGENTS.md'), 'PROJECT_CONTEXT_CANARY');
      const agent = new PiAgent({ ...buildDeps(), resolvePiGlobalContextHome: () => userHome });
      let handle: AgentSessionHandle | undefined;
      try {
        handle = await agent.startSession({ sessionId: `global-${winner}`, workingDir, model: 'pi-test-model' });
        const systems: unknown[] = [];
        for (let turn = 0; turn < 2; turn++) {
          const requestStart = seenRequests.length;
          const events: AgentEvent[] = [];
          const done = (async () => {
            for await (const event of handle!.events()) {
              events.push(event);
              if (event.type === 'done') break;
            }
          })();
          await handle.send({ type: 'user', content: `ping ${turn}` });
          await done;
          expect(events.filter((event) => event.type === 'error')).toEqual([]);
          const request = seenRequests.slice(requestStart).find((entry) => entry.url.includes('/messages'))!;
          expect(request, JSON.stringify(events)).toBeDefined();
          const system = JSON.parse(request.body).system;
          const text = JSON.stringify(system);
          expect(text).toContain(`GLOBAL_CANARY_${winner}`);
          for (const loser of candidates.filter((name) => name !== winner)) {
            expect(text).not.toContain(`GLOBAL_CANARY_${loser}`);
          }
          expect(text).toContain('PROJECT_CONTEXT_CANARY');
          expect(text).not.toContain('MUST_NOT_REPLACE_PI_SYSTEM');
          systems.push(system);
          writeFileSync(path.join(userHome, winner), 'CHANGED_AFTER_START');
        }
        expect(systems[1]).toEqual(systems[0]);
      } finally {
        await handle?.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('keeps Luna Chat tools usable on startup and switch without changing the selected effort', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-luna-chat-'));
    const fixture = path.join(workingDir, 'fixture.txt');
    const providerId = 'custom-chat';
    const luna = 'gpt-6-luna';
    const other = 'gpt-6-sol';
    const deps = buildDeps();
    deps.capabilityAdditions = { availableModels: [luna, other].map(id => ({
      id, displayName: id, contextWindow: 200_000, efforts: ['low', 'max'], defaultEffort: 'low',
    })) };
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: providerId, name: 'Custom Chat', baseUrl: endpoint + '/v1',
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_API_KEY',
        models: [luna, other].map(id => ({
          id, reasoning: true, thinkingLevelMap: { low: 'low', max: 'max' },
        })) }],
      env: {},
    });
    let handle: AgentSessionHandle | undefined;
    const start = seenRequests.length;
    try {
      validateRequest = body => body.model === luna && body.reasoning_effort && body.reasoning_effort !== 'none'
        && body.tools?.some((tool: { type: string }) => tool.type === 'function')
        ? 'Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions.' : undefined;
      writeFileSync(fixture, 'LUNA_READ_RESULT');
      scriptedResponses.push([
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'luna-read',
          type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: fixture }) },
        }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ].map(chunk => `data: ${JSON.stringify({ id: 'luna-chat', object: 'chat.completion.chunk',
        created: 1, model: luna, ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n', chatCompletionsStreamBody('read complete', luna));
      handle = await new PiAgent(deps).startSession({ sessionId: 'luna-chat', workingDir,
        providerId, model: luna, effort: 'max', permissionMode: 'bypassPermissions' });
      await sendCompletedTurn(handle, 'Read fixture.txt and reply briefly.');
      expect(handle.getEffort!()).toBe('max');
      for (const id of [other, luna, other]) {
        await handle.setModel!(id, { providerId });
        await sendCompletedTurn(handle, 'Reply again.');
        expect(handle.getEffort!()).toBe('max');
      }
      const requests = seenRequests.slice(start);
      expect(requests.map(row => row.url)).toEqual(Array(5).fill('/v1/chat/completions'));
      const bodies = requests.map(row => JSON.parse(row.body));
      expect(bodies.map(body => [body.model, body.reasoning_effort])).toEqual([
        [luna, 'none'], [luna, 'none'], [other, 'max'], [luna, 'none'], [other, 'max'],
      ]);
      expect(bodies[1].messages).toContainEqual(expect.objectContaining({
        role: 'tool', tool_call_id: 'luna-read', content: expect.stringContaining('LUNA_READ_RESULT'),
      }));
      for (const body of bodies) expect(body.tools).toContainEqual(expect.objectContaining({
        type: 'function', function: expect.objectContaining({ name: 'read' }),
      }));
    } finally {
      validateRequest = undefined;
      scriptedResponses.length = 0;
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('keeps Gemini signatures in history but bounds Chat fallback tool IDs', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-call-id-'));
    const fixture = path.join(workingDir, 'fixture.txt');
    writeFileSync(fixture, 'fixture');
    const ids = ['call_' + 'a'.repeat(2000), 'call_' + 'a'.repeat(1999) + 'b', 'short_call'];
    ids.push('call_' + createHash('sha256').update(ids[0]).digest('hex').slice(0, 48));
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'call-id-gateway', name: 'Test gateway', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_CALL_ID_TEST_KEY',
        models: [...['gemini-test', 'gpt-test', 'vendor/gemini-test', 'production-chat',
          'production-flash', 'gemini', 'gpt-unknown'].map(id => ({
          id, name: id, reasoning: false, contextWindow: 200_000,
          compat: { supportsStore: false,
            ...(['gpt-test', 'production-chat'].includes(id) ? { maxToolCallIdLength: 64 } : {}) },
        })), { id: 'gpt-responses-test', name: 'Responses', api: 'openai-responses' as const,
          reasoning: false, contextWindow: 200_000 }],
      }], env: { CINDY_PI_CALL_ID_TEST_KEY: 'test-only-key' },
    });
    let handle: AgentSessionHandle | undefined;
    const start = seenRequests.length;
    try {
      const chunks = [
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: ids.map((id, index) => ({
          index, id, type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: fixture }) },
        })) }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ].map(chunk => `data: ${JSON.stringify({ id: 'signed-calls', object: 'chat.completion.chunk',
        created: 1, model: 'gemini-test', ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n';
      scriptedResponses.push(chunks, chatCompletionsStreamBody('read complete', 'gemini-test'));
      handle = await new PiAgent(deps).startSession({ sessionId: 'call-id-switch', workingDir,
        model: 'gemini-test', providerId: 'call-id-gateway', permissionMode: 'bypassPermissions' });
      const send = async () => {
        const done = (async () => { for await (const event of handle!.events()) {
          if (event.type === 'error') throw new Error(JSON.stringify(event.data));
          if (event.type === 'done') return;
        } })();
        await handle!.send({ type: 'user', content: 'Read the fixture and reply.' });
        await done;
      };
      await send();
      await handle.setModel?.('gpt-test', { providerId: 'call-id-gateway' });
      await send();
      await handle.setModel?.('vendor/gemini-test', { providerId: 'call-id-gateway' });
      await send();
      await handle.setModel?.('production-chat', { providerId: 'call-id-gateway' });
      await send();
      for (const model of ['production-flash', 'gemini', 'gpt-unknown']) {
        await handle.setModel?.(model, { providerId: 'call-id-gateway' });
        await send();
      }
      await handle.setModel?.('gpt-responses-test', { providerId: 'call-id-gateway' });
      await send();
      const requests = seenRequests.slice(start).map(request => JSON.parse(request.body));
      const calls = (request: any): string[] => request.messages.flatMap((message: any) =>
        (message.tool_calls ?? []).map((call: any) => call.id));
      const results = (request: any): string[] => request.messages.filter((message: any) =>
        message.role === 'tool').map((message: any) => message.tool_call_id);
      expect(requests).toHaveLength(9);
      expect(calls(requests[1])).toEqual(ids);
      expect(results(requests[1])).toEqual(ids);
      expect(calls(requests[3])).toEqual(ids);
      expect(results(requests[3])).toEqual(ids);
      const fallbackIds = calls(requests[2]);
      expect(fallbackIds).toHaveLength(4);
      expect(fallbackIds.every(id => id.length <= 64)).toBe(true);
      expect(new Set(fallbackIds).size).toBe(4);
      expect(fallbackIds[2]).toBe(ids[2]);
      expect(fallbackIds[3]).toBe(ids[3]);
      expect(results(requests[2])).toEqual(fallbackIds);
      expect(calls(requests[4])).toEqual(fallbackIds);
      expect(results(requests[4])).toEqual(fallbackIds);
      for (const request of requests.slice(5, 8)) {
        expect(calls(request)).toEqual(ids);
        expect(results(request)).toEqual(ids);
      }
      expect(requests.slice(0, 8).every(request => !('store' in request))).toBe(true);
      expect(requests.every(request => !('maxToolCallIdLength' in request))).toBe(true);
      const responseCalls = requests[8].input.filter((item: any) => item.type === 'function_call');
      const responseResults = requests[8].input.filter((item: any) => item.type === 'function_call_output');
      expect(responseCalls).toHaveLength(4);
      expect(responseCalls.every((item: any) => item.call_id.length <= 64)).toBe(true);
      expect(responseResults.map((item: any) => item.call_id)).toEqual(responseCalls.map((item: any) => item.call_id));
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each(['empty identity', 'empty name', 'late identity', 'duplicate identity history', 'duplicate identity history reversed'])(
    'continues strict Chat after %s without rewriting history or rerunning tools',
    { timeout: 60_000 }, async scenario => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-incomplete-history-'));
      const fixture = path.join(workingDir, 'fixture.txt');
      writeFileSync(fixture, 'INCOMPLETE_HISTORY_FIXTURE');
      const deps = buildDeps();
      deps.resolvePiAgentHome = () => path.join(workingDir, 'agent');
      deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: workingDir, USERPROFILE: workingDir, PI_OFFLINE: '1' } });
      deps.resolvePiNativeProviders = async () => ({
        providers: [{ id: 'strict-chat', name: 'Strict Chat', baseUrl: endpoint,
          api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_HISTORY_TEST_KEY',
          models: [{ id: 'history-test', name: 'History test', reasoning: false,
            contextWindow: 200_000, compat: { supportsStore: false } }],
        }], env: { CINDY_PI_HISTORY_TEST_KEY: 'test-only-key' },
      });
      validateRequest = request => {
        const calls = new Map<string, number>();
        for (const message of request.messages ?? []) {
          for (const call of message.tool_calls ?? []) {
            if (!call.id?.trim() || !call.function?.name?.trim()) return 'empty tool call identity';
            calls.set(call.id, (calls.get(call.id) ?? 0) + 1);
          }
          if (message.role === 'tool') {
            const count = calls.get(message.tool_call_id) ?? 0;
            if (!message.tool_call_id?.trim() || !count) return 'missing or unmatched tool_call_id';
            if (count === 1) calls.delete(message.tool_call_id);
            else calls.set(message.tool_call_id, count - 1);
          }
        }
        return calls.size ? 'missing tool result' : undefined;
      };
      const stream = (deltas: any[]) => deltas.map(delta => `data: ${JSON.stringify({
        id: 'history-stream', object: 'chat.completion.chunk', created: 1, model: 'history-test',
        choices: [{ index: 0, delta, finish_reason: null }],
      })}\n\n`).join('') + `data: ${JSON.stringify({
        id: 'history-stream', object: 'chat.completion.chunk', created: 1, model: 'history-test',
        choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      })}\n\ndata: [DONE]\n\n`;
      const duplicate = scenario.startsWith('duplicate identity');
      const firstId = duplicate || scenario === 'empty name' ? 'call_name14523' : '';
      const toolStream = stream([
        { role: 'assistant', content: 'preserve assistant text', tool_calls: [{ index: 0, id: firstId, type: 'function',
          function: { name: '', arguments: JSON.stringify({ path: fixture }) } }] },
        { tool_calls: [
          ...(scenario === 'late identity' ? [{ index: 0, id: 'call_late14523', function: { name: 'read', arguments: '' } }] : []),
          { index: 1, id: 'call_valid14523', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: fixture }) } },
        ] },
      ]);
      let handle: AgentSessionHandle | undefined;
      const offset = seenRequests.length;
      try {
        const agent = new PiAgent(deps);
        const options = { sessionId: 'incomplete-history', workingDir, model: 'history-test',
          providerId: 'strict-chat', permissionMode: 'bypassPermissions' as const };
        handle = await agent.startSession(options);
        const send = async (content: string) => {
          const events: AgentEvent[] = [];
          const done = (async () => { for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') return;
          } })();
          await handle!.send({ type: 'user', content });
          await done;
          expect(events.filter(event => event.type === 'error')).toEqual([]);
          expect(events.some(event => event.type === 'text')).toBe(true);
        };
        scriptedResponses.push(toolStream, chatCompletionsStreamBody('ok', 'history-test'));
        await send('Read the safe fixture.');
        await send('Ordinary follow-up, no tools.');
        let nativeId = handle.id;
        let original = readFileSync(nativeId, 'utf8');
        const messages = (text: string) => text.trim().split('\n').map(line => JSON.parse(line))
          .filter(entry => entry.type === 'message').map(entry => entry.message);
        const native = messages(original);
        const nativeCalls = native.flatMap(message => message.role === 'assistant'
          ? message.content.filter((block: any) => block.type === 'toolCall') : []);
        expect(nativeCalls).toEqual(expect.arrayContaining([
          expect.objectContaining({ id: scenario === 'late identity' ? 'call_late14523' : firstId,
            name: scenario === 'late identity' ? 'read' : '' }),
          expect.objectContaining({ id: 'call_valid14523', name: 'read' }),
        ]));
        expect(native.filter(message => message.role === 'toolResult')).toHaveLength(2);
        await handle.close();
        if (duplicate) {
          const sourceId = nativeId;
          const source = original;
          const entries = original.trim().split('\n').map(line => JSON.parse(line));
          for (const entry of entries) {
            const message = entry.message;
            if (message?.role === 'assistant') {
              for (const block of message.content) {
                if (block.type === 'toolCall' && block.id === firstId) block.id = 'call_valid14523';
              }
            } else if (message?.role === 'toolResult' && message.toolCallId === firstId) {
              message.toolCallId = 'call_valid14523';
            }
          }
          if (scenario.endsWith('reversed')) {
            for (const entry of entries) {
              if (entry.message?.role !== 'assistant') continue;
              const calls = entry.message.content.filter((block: any) => block.type === 'toolCall').reverse();
              entry.message.content = entry.message.content.map((block: any) => block.type === 'toolCall' ? calls.shift() : block);
            }
            const results = entries.filter(entry => entry.message?.role === 'toolResult');
            [results[0].message, results[1].message] = [results[1].message, results[0].message];
          }
          nativeId = path.join(workingDir, 'synthetic-duplicates.jsonl');
          original = entries.map(entry => JSON.stringify(entry)).join('\n') + '\n';
          writeFileSync(nativeId, original);
          expect(readFileSync(sourceId, 'utf8')).toBe(source);
        }
        handle = await agent.startSession({ ...options, resumeSessionId: nativeId });
        await send('Ordinary resumed follow-up, no tools.');
        expect(readFileSync(nativeId, 'utf8').startsWith(original)).toBe(true);
        expect(messages(readFileSync(nativeId, 'utf8')).filter(message => message.role === 'toolResult')).toHaveLength(2);

        scriptedResponses.push(stream([{ role: 'assistant', tool_calls: [{ index: 0, id: 'call_new14523', type: 'function',
          function: { name: 'read', arguments: JSON.stringify({ path: fixture }) } }] }]),
        chatCompletionsStreamBody('new read complete', 'history-test'));
        await send('Read the safe fixture again as a new call.');
        const requests = seenRequests.slice(offset).map(request => JSON.parse(request.body));
        expect(requests).toHaveLength(6);
        for (const [index, request] of requests.slice(1).entries()) {
          expect(validateRequest(request)).toBeUndefined();
          const ids = request.messages.flatMap((message: any) => (message.tool_calls ?? []).map((call: any) => call.id));
          expect(ids).toContain('call_valid14523');
          if (duplicate && index >= 2) {
            const results = request.messages.filter((message: any) => message.role === 'tool' && message.tool_call_id === 'call_valid14523');
            expect(results).toHaveLength(1);
            expect(results[0].content).toContain('INCOMPLETE_HISTORY_FIXTURE');
          }
          expect(ids.includes('call_late14523')).toBe(scenario === 'late identity');
          expect(request.messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: 'preserve assistant text' }));
        }
        expect(requests[5].messages).toContainEqual(expect.objectContaining({ role: 'tool',
          tool_call_id: 'call_new14523', content: expect.stringContaining('INCOMPLETE_HISTORY_FIXTURE') }));
        expect(messages(readFileSync(nativeId, 'utf8')).filter(message => message.role === 'toolResult')).toHaveLength(3);
      } finally {
        await handle?.close();
        validateRequest = undefined;
        scriptedResponses.length = 0;
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it('inherits supportsStore false in real Chat subagents and resumed children', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-child-chat-'));
    const deps = buildDeps();
    const launches: string[] = [];
    const spawnRunner = deps.spawnPiSubagentRunner!;
    deps.spawnPiSubagentRunner = request => {
      launches.push(request.configFile);
      return spawnRunner(request);
    };
    deps.resolvePiNativeProviders = async () => ({ providers: [{
      id: 'child-chat', name: 'Child Chat', baseUrl: endpoint, api: 'openai-completions',
      apiKeyEnvVar: 'CINDY_PI_CHILD_CHAT_TEST_KEY', models: [{ id: 'gemini-child-test', name: 'Child',
        reasoning: false, contextWindow: 200_000, compat: { supportsStore: false } }],
    }], env: { CINDY_PI_CHILD_CHAT_TEST_KEY: 'test-only-key' } });
    const start = seenRequests.length;
    let handle: AgentSessionHandle | undefined;
    try {
      scriptedResponses.push([
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'child-call',
          type: 'function', function: { name: 'cindy_subagent', arguments: JSON.stringify({ agent: 'scout', task: 'reply briefly' }) },
        }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ].map(chunk => `data: ${JSON.stringify({ id: 'child-dispatch', object: 'chat.completion.chunk',
        created: 1, model: 'gemini-child-test', ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n');
      handle = await new PiAgent(deps).startSession({ sessionId: 'child-chat-compat', workingDir,
        model: 'gemini-child-test', providerId: 'child-chat', permissionMode: 'bypassPermissions' });
      const done = (async () => { for await (const event of handle!.events()) {
        if (event.type === 'error') throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'delegate' });
      await done;
      expect(launches).toHaveLength(1);
      const first = JSON.parse(readFileSync(launches[0], 'utf8'));
      await handle.resumeBackgroundTask!(first.runId, 'continue briefly');
      expect(launches).toHaveLength(2);
      await vi.waitFor(() => {
        const status = JSON.parse(readFileSync(path.join(path.dirname(launches[1]), 'status.json'), 'utf8'));
        expect(status.state).toBe('completed');
      }, { timeout: 15_000, interval: 50 });
      const requests = seenRequests.slice(start).map(request => JSON.parse(request.body));
      const children = requests.filter(request => JSON.stringify(request.messages).includes('You are a scout subagent.'));
      expect(children).toHaveLength(2);
      expect(requests.every(request => !('store' in request))).toBe(true);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('compacts a small native window between a large read and the next model request', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-small-window-'));
    const file = path.join(workingDir, 'fixture.txt');
    writeFileSync(file, 'tool payload '.repeat(2_747));
    const model = 'small-model';
    const deps = buildDeps();
    deps.runtimeConfig.piAutoCompactThresholdPct = 60;
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'small-window', name: 'Small Window', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_SMALL_TEST_KEY',
        models: [{ id: model, name: 'Small Model', reasoning: false, contextWindow: 32_768 }],
      }],
      env: { CINDY_PI_SMALL_TEST_KEY: 'test-only-key' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'small-window', workingDir,
        model, providerId: 'small-window', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(chatCompletionsStreamBody('ok', model, 11_500), chatCompletionsStreamBody('ok', model, 17_300));
      await sendCompletedTurn(handle, 'EARLY_CANARY ' + 'first message '.repeat(2_000));
      await sendCompletedTurn(handle, 'last message '.repeat(1_800));
      const read = [
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{
          index: 0, id: 'call_read', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: file }) },
        }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 18_200, completion_tokens: 15, total_tokens: 18_215 } },
      ].map(chunk => `data: ${JSON.stringify({ id: 'read', object: 'chat.completion.chunk', created: 1, model, ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n';
      scriptedResponses.push(read, chatCompletionsStreamBody('SUMMARY_CANARY', model), chatCompletionsStreamBody('finished', model));
      const events = await sendCompletedTurn(handle, 'Read the last payload');
      expect(events.filter(event => event.type === 'compact_boundary')).toHaveLength(1);
      const request = JSON.parse(seenRequests.at(-1)!.body);
      expect(request.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('tool payload') });
      expect(JSON.stringify(request.messages)).toContain('SUMMARY_CANARY');
      expect(JSON.stringify(request.messages)).not.toContain('EARLY_CANARY');
      expect(request.max_tokens ?? request.max_completion_tokens).toBeGreaterThan(2_000);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('compacts mid-turn for a 30k working limit at 90% when reported usage exceeds 27k but body estimates stay under 20k', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-30k-budget-'));
    const file = path.join(workingDir, 'fixture.txt');
    writeFileSync(file, 'tool payload '.repeat(2_200));
    const model = 'local-30k-model';
    const deps = buildDeps();
    deps.resolveModelContextLimit = (_provider, id) => id === model ? 30_000 : null;
    deps.runtimeConfig.piAutoCompactThresholdPct = 90;
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'local-30k', name: 'Local 30K', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_30K_TEST_KEY',
        models: [{ id: model, name: 'Local 30K Model', reasoning: false, contextWindow: 128_000 }],
      }],
      env: { CINDY_PI_30K_TEST_KEY: 'test-only-key' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'local-30k', workingDir,
        model, providerId: 'local-30k', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(chatCompletionsStreamBody('ok', model, 18_000), chatCompletionsStreamBody('ok', model, 24_000));
      await sendCompletedTurn(handle, 'EARLY_30K_CANARY ' + 'first message '.repeat(1_200));
      await sendCompletedTurn(handle, 'second message '.repeat(2_000));
      const read = [
        { choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{
          index: 0, id: 'call_read_30k', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: file }) },
        }] }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 28_041, completion_tokens: 636, total_tokens: 28_677 } },
      ].map(chunk => `data: ${JSON.stringify({ id: 'read30k', object: 'chat.completion.chunk', created: 1, model, ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n';
      scriptedResponses.push(read, chatCompletionsStreamBody('SUMMARY_30K_CANARY', model), chatCompletionsStreamBody('finished', model));
      const events = await sendCompletedTurn(handle, 'Read the fixture');
      expect(events.filter(event => event.type === 'compact_boundary')).toHaveLength(1);
      const request = JSON.parse(seenRequests.at(-1)!.body);
      expect(request.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('tool payload') });
      expect(JSON.stringify(request.messages)).toContain('SUMMARY_30K_CANARY');
      expect(JSON.stringify(request.messages)).not.toContain('EARLY_30K_CANARY');
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('uses dispatched model limits when MODEL_REQUEST_CONTROL routes an openai-completions request to a larger context with a 1k output cap', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-routed-output-limit-'));
    const selectedModel = 'selected-32k-8k';
    const routedModel = 'routed-128k-1k';
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{
        id: 'routed-completions', name: 'Routed Completions', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_ROUTED_LIMIT_KEY',
        models: [
          { id: selectedModel, name: 'Selected 32K', reasoning: false, contextWindow: 32_768, maxTokens: 8_192 },
          { id: routedModel, name: 'Routed 128K 1K', reasoning: false, contextWindow: 128_000, maxTokens: 1_024 },
        ],
      }],
      env: { CINDY_PI_ROUTED_LIMIT_KEY: 'test-only-key' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({
        sessionId: 'routed-output-limit', workingDir,
        model: selectedModel, providerId: 'routed-completions', permissionMode: 'bypassPermissions',
      });
      const truncated = [
        { choices: [{ index: 0, delta: { role: 'assistant', content: 'partial routed answer' }, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: 'length' }],
          usage: { prompt_tokens: 32_256, completion_tokens: 1_024, total_tokens: 33_280 } },
      ].map((chunk) => `data: ${JSON.stringify({ id: 'routed1k', object: 'chat.completion.chunk', created: 1, model: routedModel, ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n';
      scriptedResponses.push(truncated);
      const eventsPromise = (async () => {
        const collected: Array<{ type: string; data?: unknown }> = [];
        for await (const event of handle!.events()) {
          collected.push(event);
          if (event.type === 'done') return collected;
        }
        return collected;
      })();
      await handle.send({ type: 'user', content: 'Write a long answer.' }, {
        [MODEL_REQUEST_CONTROL]: async (input) => input.phase === 'select'
          ? { route: { providerId: 'routed-completions', model: routedModel } }
          : {},
      });
      const events = await eventsPromise;
      const terminalError = events.find((event) => event.type === 'error')?.data;
      expect(terminalError).toMatchObject({
        reason: 'output-limit',
        isTerminal: true,
        outputLimit: { outputTokens: 1_024 },
      });
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each(['retry', 'manual-compact', 'cancel-after-compact', 'no-history'])(
    'recovers saturated output-limit history through real Pi (%s)', { timeout: 60_000 }, async (mode) => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-saturated-retry-'));
    const model = 'small-retry-model';
    const deps = buildDeps();
    deps.runtimeConfig.piAutoCompactThresholdPct = 60;
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'small-retry', name: 'Small Retry', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_RETRY_TEST_KEY',
        models: [{ id: model, name: 'Small Retry', reasoning: false, contextWindow: 32_768 }],
      }], env: { CINDY_PI_RETRY_TEST_KEY: 'test-only-key' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'saturated-retry', workingDir,
        model, providerId: 'small-retry', permissionMode: 'bypassPermissions' });
      scriptedResponses.push(chatCompletionsStreamBody('ok', model, 11_500));
      await sendCompletedTurn(handle, 'EARLY_RETRY_CANARY ' + 'first message '.repeat(2_000));
      const nativeFile = handle.id;
      await handle.close();
      const entries = readFileSync(nativeFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      const assistant = entries.findLast(entry => entry.type === 'message' && entry.message?.role === 'assistant');
      appendFileSync(nativeFile, [
        { type: 'message', id: 'retry-user', parentId: entries.at(-1).id, timestamp: new Date().toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: 'RECENT_RETRY_CANARY ' + 'last message '.repeat(mode === 'no-history' ? 1 : 4_000) }], timestamp: Date.now() } },
        { ...assistant, id: 'retry-length', parentId: 'retry-user', message: { ...assistant.message,
          content: [{ type: 'text', text: 'partial' }], stopReason: 'length',
          usage: { ...assistant.message.usage, input: 32_516, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 32_517 } } },
      ].map(entry => JSON.stringify(entry) + '\n').join(''));
      handle = await new PiAgent(deps).startSession({ sessionId: 'saturated-retry', workingDir,
        model, providerId: 'small-retry', permissionMode: 'bypassPermissions', resumeSessionId: nativeFile });
      const before = seenRequests.length;
      if (mode === 'no-history') {
        const tree = await handle.getSessionTree!();
        await expect(handle.send({ type: 'user', content: 'Continue the incomplete task' })).rejects.toThrow('Pi had no history it could compact before retrying');
        expect(seenRequests).toHaveLength(before);
        expect(await handle.getSessionTree!()).toEqual(tree);
        return;
      }
      scriptedResponses.push(chatCompletionsStreamBody('RETRY_SUMMARY_CANARY', model), chatCompletionsStreamBody('finished', model));
      if (mode === 'manual-compact') {
        const result = await handle.compactSession!();
        expect(result.noop).not.toBe(true);
        expect(result.estimatedTokensAfter).toBeLessThan(19_660);
        const id = handle.id;
        await handle.close();
        handle = await new PiAgent(deps).startSession({ sessionId: 'saturated-retry', workingDir,
          model, providerId: 'small-retry', permissionMode: 'bypassPermissions', resumeSessionId: id });
      } else if (mode === 'cancel-after-compact') {
        const controller = new AbortController();
        const request = PiRpcProcess.prototype.request;
        const spy = vi.spyOn(PiRpcProcess.prototype, 'request').mockImplementation(async function (this: PiRpcProcess, command, options) {
          const result = await request.call(this, command, options);
          if (command.type === 'compact') controller.abort();
          return result;
        });
        try {
          await expect(handle.send({ type: 'user', content: 'Cancelled retry' }, { signal: controller.signal })).rejects.toThrow();
          expect(seenRequests.length - before).toBe(1);
        } finally { spy.mockRestore(); }
      }
      const events = await sendCompletedTurn(handle, 'Continue the incomplete task');
      if (mode === 'retry') {
        expect(events.some(event => event.type === 'compact_boundary' && (event.data as { trigger?: string }).trigger === 'manual')).toBe(true);
      }
      const requests = seenRequests.slice(before).map(request => JSON.parse(request.body));
      expect(requests).toHaveLength(2);
      expect(JSON.stringify(requests[1].messages)).toContain('RETRY_SUMMARY_CANARY');
      expect(JSON.stringify(requests[1].messages)).not.toContain('EARLY_RETRY_CANARY');
      expect(JSON.stringify(requests[1].messages)).toContain('RECENT_RETRY_CANARY');
      expect(requests[1].max_tokens ?? requests[1].max_completion_tokens).toBeGreaterThan(2_000);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('reports reasoning exhaustion from the real Pi OpenAI-compatible runtime', { timeout: 60_000 }, async () => {
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'limit-test', name: 'Limit Test', baseUrl: endpoint,
        api: 'openai-completions', apiKeyEnvVar: 'CINDY_PI_LIMIT_TEST_KEY',
        models: [{ id: 'limit-reasoner', name: 'Limit Reasoner', reasoning: true, contextWindow: 1_000_000 }],
      }],
      env: { CINDY_PI_LIMIT_TEST_KEY: 'test-only-key' },
    });
    const chunks = [
      { choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'still thinking' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: {
        prompt_tokens: 657000, completion_tokens: 131072, total_tokens: 788072,
        completion_tokens_details: { reasoning_tokens: 131064 },
      } },
    ].map((chunk) => `data: ${JSON.stringify({ id: 'limit-test', object: 'chat.completion.chunk', created: 1, model: 'limit-reasoner', ...chunk })}\n\n`).join('') + 'data: [DONE]\n\n';
    scriptedResponses.push(chunks);
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-output-limit-'));
    let handle: AgentSessionHandle | null = null;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: 'reasoning-limit', workingDir,
        model: 'limit-reasoner', providerId: 'limit-test', effort: 'high' });
      const events: AgentEvent[] = [];
      const collected = (async () => {
        for await (const event of handle!.events()) {
          events.push(event);
          if (event.type === 'done') break;
        }
      })();
      const requestsBefore = seenRequests.length;
      await handle.send({ type: 'user', content: 'test output exhaustion' });
      await collected;
      expect(events.find((event) => event.type === 'error')?.data).toMatchObject({
        reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064 },
        usage: { outputTokens: 131072, reasoningTokens: 131064 },
      });
      expect(events.find((event) => event.type === 'done')?.data).toMatchObject({ status: 'failed' });
      expect(seenRequests.length - requestsBefore).toBe(1);
      expect(handle.getUsageSnapshot().tokenUsage).toBe(788072);
      const beforeRetry = seenRequests.length;
      await sendCompletedTurn(handle, 'Continue the incomplete response');
      expect(seenRequests.length - beforeRetry).toBe(1);
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it(
    'startSession → send → streams text and settles → usage/cost tracked → close',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'itest-session',
          workingDir,
          model: 'pi-test-model',
        });

        expect(handle.agentKind).toBe('pi');
        expect(handle.id.length).toBeGreaterThan(0);

        const events: AgentEvent[] = [];
        const collected = (async () => {
          for await (const ev of handle!.events()) {
            events.push(ev);
            if (ev.type === 'done') break;
          }
        })();

        await handle.send({ type: 'user', content: 'ping' });
        await collected;

        const types = events.map((e) => e.type);
        expect(types).toContain('session_id');
        expect(types).toContain('text');
        expect(types).toContain('done');

        const finalText = events
          .filter((e) => e.type === 'text')
          .map((e) => (e.data as { text: string; isFinal?: boolean }))
          .filter((d) => d.isFinal)
          .map((d) => d.text)
          .join('');
        expect(finalText).toContain('pong from fake gateway');

        expect(seenRequests.length).toBeGreaterThan(0);
        expect(seenRequests.some((r) => (r.auth ?? '').includes('test-key-123'))).toBe(true);
        expect(seenRequests.some((r) => r.sessionId === 'itest-session')).toBe(true);

        const usage = handle.getUsageSnapshot();
        expect(usage.tokenUsage).toBeGreaterThan(0);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it('keeps native capabilities with on-demand answer instructions and exposes context sources', { timeout: 30_000 }, async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'pi-context-int-'));
    writeFileSync(path.join(cwd, 'AGENTS.md'), 'Project context verification marker.');
    const requests: Array<{ system: Array<{ text: string }>; tools: unknown }> = [];
    try {
      for (const answerDeliveryPrompt of [ANSWER_DELIVERY_PROMPT, PI_ANSWER_DELIVERY_PROMPT]) {
        const deps = buildDeps();
        deps.runtimeConfig = { ...deps.runtimeConfig, answerDeliveryPrompt };
        const handle = await new PiAgent(deps).startSession({ sessionId: `context-${requests.length}`, workingDir: cwd, model: 'pi-test-model' });
        try {
          const settled = (async () => { for await (const event of handle.events()) if (event.type === 'done') break; })();
          await handle.send({ type: 'user', content: 'ping' });
          await settled;
          requests.push(JSON.parse(seenRequests.at(-1)!.body));
          const usage = await handle.getContextUsage!();
          expect(usage?.textEstimate?.items).toEqual(expect.arrayContaining([
            expect.objectContaining({ source: 'delivery', tokens: expect.any(Number) }),
            expect.objectContaining({ source: 'project', tokens: expect.any(Number) }),
            expect.objectContaining({ source: 'tools', tokens: expect.any(Number) }),
          ]));
          expect(usage?.categories).toEqual([]);
          expect(usage?.totalTokens).toBeGreaterThan(0);
        } finally { await handle.close(); }
      }
      expect(requests[1].tools).toEqual(requests[0].tools);
      const systemText = (request: typeof requests[number]) => request.system.map(block => block.text).join('\n');
      expect(systemText(requests[1])).toContain('Project context verification marker.');
      expect(systemText(requests[1])).toContain('rich-answers');
      for (const request of requests) expect(systemText(request)).not.toContain(RICH_ANSWER_GUIDE);
      expect(Math.abs(systemText(requests[0]).length - systemText(requests[1]).length)).toBeLessThan(1_000);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it(
    'keeps the target runtime after a context-window settings reload',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-model-reload-cwd-'));
      let handle: AgentSessionHandle | null = null;
      const requestsBefore = seenRequests.length;
      try {
        handle = await agent.startSession({
          sessionId: 'itest-model-reload-session',
          workingDir,
          model: 'pi-test-model',
        });
        await handle.setModel?.('pi-test-small-model');
        expect(handle.model).toBe('pi-test-small-model');
        expect(handle.getUsageSnapshot().contextWindow).toBe(100_000);

        const done = (async () => {
          for await (const event of handle!.events()) {
            if (event.type === 'done') return;
          }
        })();
        await handle.send({ type: 'user', content: 'after model switch' });
        await done;

        const request = seenRequests.slice(requestsBefore).at(-1);
        expect(request).toBeDefined();
        expect(JSON.parse(request!.body)).toMatchObject({ model: 'pi-test-small-model' });
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'keeps provider cindy and sends a gateway Responses model to /v1/responses',
    { timeout: 60_000 },
    async () => {
      const deps = buildDeps();
      deps.capabilityAdditions = {
        ...deps.capabilityAdditions,
        availableModels: [
          ...(deps.capabilityAdditions?.availableModels ?? []),
          {
            id: 'pi-responses-model',
            displayName: 'Pi Responses Model',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      };
      deps.resolvePiGatewayModelApi = (_providerId, modelId) =>
        modelId === 'pi-responses-model' ? 'openai-responses' : 'anthropic-messages';
      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-responses-cwd-'));
      let handle: AgentSessionHandle | null = null;
      const requestsBefore = seenRequests.length;
      scriptedResponses.push(responsesStreamBody('pong from responses gateway', 'pi-responses-model'));
      try {
        handle = await agent.startSession({
          sessionId: 'itest-responses-session',
          workingDir,
          model: 'pi-responses-model',
          providerId: 'xd',
        });
        const events: AgentEvent[] = [];
        const collected = (async () => {
          for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
        })();

        await handle.send({ type: 'user', content: 'ping responses' });
        await collected;

        expect(seenRequests.slice(requestsBefore).some((request) => request.url === '/v1/responses'))
          .toBe(true);
        expect(events.some((event) =>
          event.type === 'text'
          && (event.data as { text?: string }).text?.includes('pong from responses gateway'),
        )).toBe(true);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'sends the locally selected Gateway Kimi API with matching compat to /v1/chat/completions',
    { timeout: 60_000 },
    async () => {
      const deps = buildDeps();
      deps.capabilityAdditions = {
        ...deps.capabilityAdditions,
        availableModels: [
          ...(deps.capabilityAdditions?.availableModels ?? []),
          {
            id: 'moonshotai/kimi-k3',
            displayName: 'Kimi K3',
            contextWindow: 1_000_000,
            efforts: ['low', 'high', 'max'],
            defaultEffort: 'max',
          },
        ],
      };
      deps.resolvePiGatewayModelApi = (_providerId, modelId) =>
        modelId === 'moonshotai/kimi-k3' ? 'openai-completions' : 'anthropic-messages';
      deps.resolvePiGatewayModelSpec = (_providerId, modelId) =>
        modelId === 'moonshotai/kimi-k3'
          ? {
              api: 'openai-completions',
              compat: {
                maxTokensField: 'max_tokens',
                thinkingFormat: 'openai',
                requiresReasoningContentOnAssistantMessages: true,
                deferredToolsMode: 'kimi',
              },
              thinkingLevelMap: { low: 'low', high: 'high', max: 'max' },
            }
          : { api: 'anthropic-messages' };
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-kimi-cwd-'));
      let handle: AgentSessionHandle | null = null;
      const requestsBefore = seenRequests.length;
      scriptedResponses.push(chatCompletionsStreamBody('pong from kimi gateway', 'moonshotai/kimi-k3'));
      try {
        handle = await new PiAgent(deps).startSession({
          sessionId: 'itest-kimi-session',
          workingDir,
          model: 'moonshotai/kimi-k3',
          providerId: 'xd',
          effort: 'max',
        });
        const events: AgentEvent[] = [];
        const collected = (async () => {
          for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
        })();

        await handle.send({ type: 'user', content: 'ping kimi' });
        await collected;

        const requests = seenRequests.slice(requestsBefore);
        expect(requests.some((request) => request.url === '/v1/chat/completions')).toBe(true);
        expect(requests.some((request) => request.url === '/v1/responses')).toBe(false);
        expect(events.some((event) =>
          event.type === 'text'
          && (event.data as { text?: string }).text?.includes('pong from kimi gateway'),
        )).toBe(true);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'uses the bundled openai-codex adapter for a host subscription model',
    { timeout: 60_000 },
    async () => {
      const deps = buildDeps();
      deps.capabilityAdditions = {
        ...deps.capabilityAdditions,
        availableModels: [
          ...(deps.capabilityAdditions?.availableModels ?? []),
          {
            id: 'chatgpt/gpt-cindy-daily-test',
            displayName: 'GPT Daily Catalog Test',
            contextWindow: 272_000,
            efforts: ['low', 'high'],
            defaultEffort: 'high',
          },
        ],
      };
      const encode = (value: unknown): string =>
        Buffer.from(JSON.stringify(value)).toString('base64url');
      const placeholderJwt = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
        'https://api.openai.com/auth': { chatgpt_account_id: 'cindy-pi-proxy' },
      })}.`;
      deps.resolvePiNativeProviders = async () => ({
        providers: [{
          id: 'openai-codex',
          sourceProviderId: 'openai',
          name: 'OpenAI (ChatGPT)',
          baseUrl: endpoint,
          inheritModels: true,
          apiKeyEnvVar: 'CINDY_PI_OPENAI_PROXY_KEY',
          headers: {
            'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
            'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
            'x-cindy-pi-provider-id': 'openai',
          },
          models: [{
            id: 'chatgpt/gpt-cindy-daily-test',
            wireId: 'gpt-cindy-daily-test',
            catalogAddition: true,
            contextWindow: 272_000,
            maxTokens: 32_000,
          }],
        }],
        env: { CINDY_PI_OPENAI_PROXY_KEY: placeholderJwt },
      });
      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-native-codex-cwd-'));
      let handle: AgentSessionHandle | null = null;
      const requestsBefore = seenRequests.length;
      scriptedResponses.push(responsesStreamBody('pong from native codex', 'gpt-cindy-daily-test'));
      try {
        handle = await agent.startSession({
          sessionId: 'itest-native-codex-session',
          workingDir,
          model: 'chatgpt/gpt-cindy-daily-test',
          providerId: 'openai',
          effort: 'high',
        });
        const events: AgentEvent[] = [];
        const collected = (async () => {
          for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
        })();

        await handle.send({ type: 'user', content: 'ping native codex' });
        await collected;

        const nativeRequests = seenRequests.slice(requestsBefore);
        expect(nativeRequests.some((request) => request.url === '/codex/responses')).toBe(true);
        expect(nativeRequests.some((request) => request.url === '/v1/messages')).toBe(false);
        expect(events.some((event) =>
          event.type === 'text'
          && (event.data as { text?: string }).text?.includes('pong from native codex'),
        )).toBe(true);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'uses the current PI bundled xAI Responses API for both official models',
    { timeout: 60_000 },
    async () => {
      const deps = buildDeps();
      deps.capabilityAdditions = {
        ...deps.capabilityAdditions,
        availableModels: [
          ...(deps.capabilityAdditions?.availableModels ?? []),
          {
            id: 'xai/grok-4.5', displayName: 'Grok 4.5', contextWindow: 1_000_000,
            efforts: ['high'], defaultEffort: 'high',
          },
          {
            id: 'xai/grok-build-0.1', displayName: 'Grok Build', contextWindow: 256_000,
            efforts: [], defaultEffort: null,
          },
        ],
      };
      deps.resolvePiNativeProviders = async () => ({
        providers: [{
          id: 'xai',
          sourceProviderId: 'xai',
          name: 'xAI (SuperGrok)',
          baseUrl: `${endpoint}/v1`,
          inheritModels: true,
          headers: {
            'x-cindy-pi-session-id': '$CINDY_PI_SESSION_ID',
            'x-cindy-pi-session-token': '$CINDY_PI_SESSION_TOKEN',
            'x-cindy-pi-provider-id': 'xai',
          },
          models: [
            { id: 'xai/grok-4.5', wireId: 'grok-4.5' },
            { id: 'xai/grok-build-0.1', wireId: 'grok-build-0.1' },
          ],
        }],
        env: {},
      });
      const agent = new PiAgent(deps);

      const run = async (
        sessionId: string,
        model: string,
        response: string,
        expectedPath: string,
      ): Promise<void> => {
        const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-native-xai-cwd-'));
        let handle: AgentSessionHandle | null = null;
        const requestsBefore = seenRequests.length;
        scriptedResponses.push(response);
        try {
          handle = await agent.startSession({
            sessionId,
            workingDir,
            model,
            providerId: 'xai',
            ...(model.endsWith('grok-4.5') ? { effort: 'high' as const } : {}),
          });
          const collected = (async () => {
            for await (const event of handle!.events()) {
              if (event.type === 'done') break;
            }
          })();
          await handle.send({ type: 'user', content: 'ping native xai' });
          await collected;
          const requests = seenRequests.slice(requestsBefore);
          expect(requests.some((request) => request.url === expectedPath)).toBe(true);
          expect(requests.some((request) => request.url === '/v1/messages')).toBe(false);
        } finally {
          await handle?.close();
          rmSync(workingDir, { recursive: true, force: true });
        }
      };

      await run(
        'itest-native-xai-responses',
        'xai/grok-4.5',
        responsesStreamBody('pong from xai responses', 'grok-4.5'),
        '/v1/responses',
      );
      await run(
        'itest-native-xai-completions',
        'xai/grok-build-0.1',
        responsesStreamBody('pong from xai responses', 'grok-build-0.1'),
        '/v1/responses',
      );
    },
  );

  it('runs Grok 4.7 with all efforts, image input and encrypted tool history after resume',
    { timeout: 60_000 }, async () => {
      const row = providerCatalogForPi().providers.xai.find(model => model.id === 'grok-4.7')!;
      const api = row.api;
      if (api !== 'openai-responses') throw new Error(`Unexpected Grok 4.7 API: ${api}`);
      const catalog = BUNDLED_CATALOG.providers.find(provider => provider.id === 'xai')!
        .models.pi!.find(model => model.id === row.id)!;
      const deps = buildDeps();
      deps.capabilityAdditions = { availableModels: [{
        id: row.id, displayName: row.name, contextWindow: catalog.contextWindow,
        maxOutputTokens: catalog.maxOutput, supportsImageInput: true,
        efforts: catalog.efforts, defaultEffort: catalog.defaultEffort,
      }] };
      deps.resolvePiNativeProviders = async () => ({
        providers: [{
          id: 'xai', sourceProviderId: 'xai', name: 'xAI',
          baseUrl: `${endpoint}/v1`, inheritModels: true,
          models: [{ ...row, api, input: row.input?.filter((kind): kind is 'text' | 'image' => kind === 'text' || kind === 'image'),
            cost: { ...row.cost, input: row.cost?.input ?? 0, output: row.cost?.output ?? 0,
              cacheRead: row.cost?.cacheRead ?? 0, cacheWrite: row.cost?.cacheWrite ?? 0,
              tiers: row.cost?.tiers?.map(tier => ({ ...tier,
                input: tier.input ?? row.cost?.input ?? 0,
                output: tier.output ?? row.cost?.output ?? 0,
                cacheRead: tier.cacheRead ?? row.cost?.cacheRead ?? 0,
                cacheWrite: tier.cacheWrite ?? row.cost?.cacheWrite ?? 0,
              })) },
            baseUrl: `${endpoint}/v1`, wireId: row.id }],
        }], env: {},
      });
      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-grok47-'));
      let handle: AgentSessionHandle | undefined;
      const before = seenRequests.length;
      const reasoning = { type: 'reasoning', id: 'rs_grok47', summary: [], encrypted_content: 'opaque-grok47-state' };
      const tool = { type: 'function_call', id: 'fc_grok47', call_id: 'call_grok47', name: 'read',
        arguments: JSON.stringify({ path: path.join(workingDir, 'proof.txt') }), status: 'completed' };
      const response = { id: 'resp_grok47', object: 'response', model: row.id, status: 'completed',
        output: [reasoning, tool], usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } };
      const stream = [
        { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { ...reasoning, encrypted_content: null } },
        { type: 'response.output_item.done', output_index: 0, item: reasoning },
        { type: 'response.output_item.added', output_index: 1, item: { ...tool, arguments: '', status: 'in_progress' } },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: tool.arguments },
        { type: 'response.output_item.done', output_index: 1, item: tool },
        { type: 'response.completed', response },
      ];
      try {
        writeFileSync(path.join(workingDir, 'proof.txt'), 'GROK47_TOOL_OK');
        const imagePath = path.join(workingDir, 'pixel.png');
        const png = 'iVBORw0KGgoAAAANSUhEUgAAACAAAAAQCAAAAABSayKFAAAADklEQVR4nGNgGAWjAAEAAhAAAYeJULAAAAAASUVORK5CYII=';
        writeFileSync(imagePath, Buffer.from(png, 'base64'));
        handle = await agent.startSession({ sessionId: 'grok47-native', workingDir,
          model: row.id, providerId: 'xai', effort: 'high', permissionMode: 'bypassPermissions' });
        const send = async (image = false) => {
          const events: AgentEvent[] = [];
          const done = (async () => { for await (const event of handle!.events()) {
            events.push(event); if (event.type === 'done') break;
          } })();
          await handle!.send({ type: 'user', content: image
            ? [{ type: 'text', text: 'Read proof.txt and inspect this image.' }, { type: 'image', path: imagePath }]
            : 'Continue.' });
          await done;
          expect(events.filter(event => event.type === 'error')).toEqual([]);
        };
        scriptedResponses.push(sse(stream.map((data, sequence_number) => ({ event: data.type, data: { ...data, sequence_number } }))),
          responsesStreamBody('tool complete', row.id));
        await send(true);
        const first = seenRequests.slice(before).map(request => JSON.parse(request.body));
        expect(first).toHaveLength(2);
        expect(first[0]).toMatchObject({ model: row.id, reasoning: { effort: 'high' } });
        expect(JSON.stringify(first[0].input)).toContain('data:image/png;base64,' + png);
        expect(first[1].input).toEqual(expect.arrayContaining([expect.objectContaining(reasoning),
          expect.objectContaining({ type: 'function_call_output', call_id: tool.call_id, output: expect.stringContaining('GROK47_TOOL_OK') })]));
        const resumeSessionId = handle.id;
        await handle.close();
        handle = await agent.startSession({ sessionId: 'grok47-native', workingDir, model: row.id,
          providerId: 'xai', resumeSessionId, effort: 'high', permissionMode: 'bypassPermissions' });
        for (const effort of ['low', 'medium', 'high', 'xhigh'] as const) {
          await handle.setEffort!(effort);
          scriptedResponses.push(responsesStreamBody(`reply ${effort}`, row.id));
          await send();
          const request = JSON.parse(seenRequests.at(-1)!.body);
          expect(request.reasoning.effort).toBe(effort);
          expect(request.input).toEqual(expect.arrayContaining([expect.objectContaining(reasoning)]));
          expect(request.prompt_cache_key).toBe(first[0].prompt_cache_key);
        }
        expect(first[0].prompt_cache_key).toEqual(expect.any(String));
        expect(seenRequests.slice(before).every(request => request.url === '/v1/responses')).toBe(true);
      } finally {
        await handle?.close();
        scriptedResponses.length = 0;
        rmSync(workingDir, { recursive: true, force: true });
      }
    });

  it(
    'accepts a turn permission policy in ask, rejects it in Full Access, and honors steer cancellation before RPC',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-agent-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'itest-policy-cancel',
          workingDir,
          model: 'pi-test-model',
        });
        const requestsBefore = seenRequests.length;

        const policy = {
          origin: { kind: 'im' as const, channel: 'telegram' as const },
          confirmationSurface: 'channel' as const,
          forceConfirmToolCall: () => true,
        };
        await expect(
          handle.send({ type: 'user', content: 'policy-safe turn' }, { turnPermissionPolicy: policy }),
        ).resolves.toBeUndefined();
        await vi.waitFor(() => expect(seenRequests.length).toBeGreaterThan(requestsBefore));

        await handle.setPermissionMode?.('bypassPermissions');
        const requestsBeforeFullAccess = seenRequests.length;
        await expect(
          handle.send({ type: 'user', content: 'destructive?' }, { turnPermissionPolicy: policy }),
        ).rejects.toBeInstanceOf(TurnPermissionPolicyUnsupportedError);

        const aborted = new AbortController();
        aborted.abort();
        await expect(
          handle.steer({ type: 'user', content: 'late steer' }, { signal: aborted.signal }),
        ).rejects.toThrow(/cancelled before acceptance/);

        expect(seenRequests.length).toBe(requestsBeforeFullAccess);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'forkSdkSession copies history offline without discovering skills or prompt templates',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-fork-cwd-'));
      const userHome = mkdtempSync(path.join(tmpdir(), 'pi-fork-home-'));
      const writeSkill = (root: string, name: string) => {
        mkdirSync(path.join(root, name), { recursive: true });
        writeFileSync(path.join(root, name, 'SKILL.md'),
          `---\nname: ${name}\ndescription: Synthetic fork discovery fixture.\n---\nFixture body.\n`);
      };
      writeSkill(path.join(userHome, '.agents', 'skills'), 'fork-fixture-user-skill');
      writeSkill(path.join(workingDir, '.pi', 'skills'), 'fork-fixture-project-skill');
      mkdirSync(path.join(workingDir, '.pi', 'prompts'), { recursive: true });
      writeFileSync(path.join(workingDir, '.pi', 'prompts', 'fork-fixture-prompt.md'),
        '---\ndescription: Synthetic fork prompt fixture.\n---\nFixture prompt.\n');
      const fixtureNames = ['skill:fork-fixture-user-skill', 'skill:fork-fixture-project-skill', 'fork-fixture-prompt'];
      const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
      process.env.HOME = userHome;
      process.env.USERPROFILE = userHome;
      const messageEntries = (file: string) => readFileSync(file, 'utf8').split('\n').filter(Boolean)
        .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string } })
        .filter((entry) => entry.type === 'message')
        .map((entry) => entry.message);
      const commandNames = (data: unknown) =>
        ((data as { commands?: Array<{ name?: string }> } | undefined)?.commands ?? []).map((command) => command.name);
      const forkCommands: Array<Array<string | undefined>> = [];
      const probed = new WeakSet<PiRpcProcess>();
      const request = PiRpcProcess.prototype.request;
      const forkProbe = () => vi.spyOn(PiRpcProcess.prototype, 'request').mockImplementation(async function (this: PiRpcProcess, command, options) {
        if (!probed.has(this) && ['clone', 'fork', 'get_tree', 'get_fork_messages'].includes(String(command.type))) {
          probed.add(this);
          const listed = await request.call(this, { type: 'get_commands' });
          expect(listed.success).toBe(true);
          forkCommands.push(commandNames(listed.data));
        }
        return request.call(this, command, options);
      });
      let handle: AgentSessionHandle | null = null;
      let resumed: AgentSessionHandle | null = null;
      const sendAndWait = async (target: AgentSessionHandle, text: string) => {
        const done = (async () => {
          for await (const event of target.events()) if (event.type === 'done') break;
        })();
        await target.send({ type: 'user', content: text });
        await done;
      };
      try {
        handle = await agent.startSession({
          sessionId: 'fork-src-session',
          workingDir,
          model: 'pi-test-model',
        });
        await sendAndWait(handle, 'seed message for fork');
        await sendAndWait(handle, 'second message for fork');
        await vi.waitFor(() => {
          expect(handle!.getRuntimeCapabilities?.()?.commands.map((command) => command.name))
            .toEqual(expect.arrayContaining(fixtureNames));
        });

        const sourceId = handle.id;
        expect(sourceId.length).toBeGreaterThan(0);
        const sourceBytes = readFileSync(sourceId, 'utf8');
        const sourceMessages = messageEntries(sourceId);
        const lastUser = sourceMessages.findLastIndex((message) => message?.role === 'user');
        expect(sourceMessages.filter((message) => message?.role === 'user')).toHaveLength(2);
        expect(lastUser).toBeGreaterThan(0);

        const seenBefore = seenRequests.length;
        const probe = forkProbe();
        let forked: Awaited<ReturnType<PiAgent['forkSdkSession']>>;
        let tailForked: Awaited<ReturnType<PiAgent['forkSdkSession']>>;
        try {
          forked = await agent.forkSdkSession({
            sourceSdkSessionId: sourceId,
            upToMessageId: undefined,
            workingDir,
            title: 'forked branch',
          });
          tailForked = await agent.forkSdkSession({
            sourceSdkSessionId: sourceId,
            upToMessageId: undefined,
            workingDir,
            tailTurnsToDrop: 1,
          });
        } finally {
          probe.mockRestore();
        }

        expect(forkCommands).toHaveLength(2);
        for (const names of forkCommands) {
          expect(names.filter((name) => fixtureNames.includes(name ?? ''))).toEqual([]);
        }
        expect(forked.newSdkSessionId.length).toBeGreaterThan(0);
        expect(forked.newSdkSessionId).not.toBe(sourceId);
        expect(existsSync(forked.newSdkSessionId)).toBe(true);
        expect(forked.uuidMap.size).toBe(0);
        expect(messageEntries(forked.newSdkSessionId)).toEqual(sourceMessages);
        expect(tailForked.newSdkSessionId).not.toBe(sourceId);
        expect(messageEntries(tailForked.newSdkSessionId)).toEqual(sourceMessages.slice(0, lastUser));
        expect(readFileSync(sourceId, 'utf8')).toBe(sourceBytes);
        expect(seenRequests.length).toBe(seenBefore);

        await handle.close();
        handle = null;
        resumed = await agent.startSession({
          sessionId: 'fork-resume-session',
          workingDir,
          model: 'pi-test-model',
          resumeSessionId: forked.newSdkSessionId,
        });
        await vi.waitFor(() => {
          expect(resumed!.getRuntimeCapabilities?.()?.commands.map((command) => command.name))
            .toEqual(expect.arrayContaining(fixtureNames));
        });
      } finally {
        await handle?.close();
        await resumed?.close();
        for (const [key, value] of Object.entries(savedHome)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        rmSync(workingDir, { recursive: true, force: true });
        rmSync(userHome, { recursive: true, force: true });
      }
    },
  );

  it(
    'precise rewind forks at the selected Pi turn and the replacement session resumes',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-rewind-cwd-'));
      let handle: AgentSessionHandle | null = null;
      let resumed: AgentSessionHandle | null = null;
      const sendAndWait = async (target: AgentSessionHandle, text: string) => {
        const done = (async () => {
          for await (const event of target.events()) if (event.type === 'done') break;
        })();
        await target.send({ type: 'user', content: text });
        await done;
      };
      try {
        handle = await agent.startSession({ sessionId: 'rewind-source', workingDir, model: 'pi-test-model' });
        await sendAndWait(handle, 'turn one');
        await sendAndWait(handle, 'turn two');
        expect(await handle.previewRewindFiles?.('')).toMatchObject({ canRewind: true });

        const originalSessionId = handle.id;
        const result = await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 1 });
        expect(result?.sdkSessionId).toBeTruthy();
        expect(result?.sdkSessionId).not.toBe(originalSessionId);
        expect(handle.id).toBe(result?.sdkSessionId);
        await handle.close();
        handle = null;

        resumed = await agent.startSession({
          sessionId: 'rewind-resume',
          workingDir,
          model: 'pi-test-model',
          resumeSessionId: result?.sdkSessionId,
        });
        await sendAndWait(resumed, 'replacement turn two');
      } finally {
        await handle?.close();
        await resumed?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'rewinds and forks along the active branch after retries, image-only turns, compaction, and rejects out-of-range forks',
    { timeout: 120_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const pngPath = path.join(agentHome, 'active-branch-image-only.png');
      writeFileSync(
        pngPath,
        Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'),
      );
      const markers = ['ALPHA_TURN_1', 'BETA_TURN_2', 'GAMMA_TURN_3', 'DELTA_TURN_4'];
      const seenMarkers = (text: string) => markers.filter((marker) => text.includes(marker));
      const runScenario = async (mode: 'normal' | 'retry-once' | 'retry-twice' | 'image-only' | 'auto-retry') => {
        const workingDir = mkdtempSync(path.join(tmpdir(), `pi-active-branch-${mode}-`));
        let handle: AgentSessionHandle | null = null;
        const createdFiles: string[] = [];
        try {
          handle = await agent.startSession({
            sessionId: `active-branch-${mode}`,
            workingDir,
            model: 'pi-test-model',
            permissionMode: 'bypassPermissions',
          });
          const sendTurn = async (
            content: string | Array<{ type: 'image'; path: string; mimeType: string }>,
            sendOpts: { retryTranscriptUserEntryId?: string; onTranscriptUserEntry?: (id: string) => void } = {},
          ) => {
            const done = (async () => {
              for await (const event of handle!.events()) {
                if (event.type === 'done') return (event.data as { status?: string }).status;
              }
              return undefined;
            })();
            await handle!.send({ type: 'user', content }, sendOpts);
            return done;
          };

          expect(await sendTurn('ALPHA_TURN_1')).toBe('completed');
          expect(await sendTurn('BETA_TURN_2')).toBe('completed');

          const thirdContent = mode === 'image-only'
            ? [{ type: 'image' as const, path: pngPath, mimeType: 'image/png' }]
            : 'GAMMA_TURN_3';
          if (mode === 'auto-retry') {
            scriptedResponses.push(
              { status: 502, message: 'temporary upstream error' },
              anthropicStreamBody('recovered-auto-retry'),
            );
            expect(await sendTurn(thirdContent)).toBe('completed');
            scriptedResponses.length = 0;
          } else {
            const failures = mode === 'retry-twice' ? 2 : mode === 'retry-once' ? 1 : 0;
            let lastEntryId: string | undefined;
            for (let remaining = failures; remaining >= 0; remaining -= 1) {
              if (remaining > 0) {
                scriptedResponses.push(
                  ...Array.from({ length: 5 }, () => ({
                    status: 400,
                    type: 'invalid_request_error',
                    message: 'invalid parameter',
                  })),
                );
              }
              const retryFrom = lastEntryId;
              lastEntryId = undefined;
              const status = await sendTurn(thirdContent, {
                onTranscriptUserEntry: (id) => { lastEntryId = id; },
                ...(retryFrom ? { retryTranscriptUserEntryId: retryFrom } : {}),
              });
              scriptedResponses.length = 0;
              expect(status).toBe(remaining > 0 ? 'failed' : 'completed');
              await vi.waitFor(() => expect(lastEntryId).toBeTruthy());
            }
          }

          expect(await handle.getActiveBranchUserEntryIds?.()).toHaveLength(3);

          await expect(
            agent.forkSdkSession({
              sourceSdkSessionId: handle.id,
              upToMessageId: undefined,
              workingDir,
              tailTurnsToDrop: 4,
            }),
          ).rejects.toThrow(/pi fork target unavailable \(drop=4, userMessages=3\)/);

          const forked = await agent.forkSdkSession({
            sourceSdkSessionId: handle.id,
            upToMessageId: undefined,
            workingDir,
            tailTurnsToDrop: 2,
          });
          createdFiles.push(forked.newSdkSessionId);
          expect(seenMarkers(readFileSync(forked.newSdkSessionId, 'utf8'))).toEqual(['ALPHA_TURN_1']);

          if (mode === 'retry-once') {
            expect(await sendTurn('DELTA_TURN_4')).toBe('completed');
            expect(await handle.getActiveBranchUserEntryIds?.()).toHaveLength(4);

            const forkAfterRetried = await agent.forkSdkSession({
              sourceSdkSessionId: handle.id,
              upToMessageId: undefined,
              workingDir,
              tailTurnsToDrop: 1,
            });
            createdFiles.push(forkAfterRetried.newSdkSessionId);
            expect(seenMarkers(readFileSync(forkAfterRetried.newSdkSessionId, 'utf8'))).toEqual([
              'ALPHA_TURN_1',
              'BETA_TURN_2',
              'GAMMA_TURN_3',
            ]);

            const forkAtRetried = await agent.forkSdkSession({
              sourceSdkSessionId: handle.id,
              upToMessageId: undefined,
              workingDir,
              tailTurnsToDrop: 2,
            });
            createdFiles.push(forkAtRetried.newSdkSessionId);
            expect(seenMarkers(readFileSync(forkAtRetried.newSdkSessionId, 'utf8'))).toEqual([
              'ALPHA_TURN_1',
              'BETA_TURN_2',
            ]);

            await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 1 });
            const afterDropFourStart = seenRequests.length;
            expect(await sendTurn('PROBE_AFTER_RETRY')).toBe('completed');
            const afterDropFourBody = seenRequests.slice(afterDropFourStart).map((req) => req.body).join('');
            expect(seenMarkers(afterDropFourBody)).toEqual(['ALPHA_TURN_1', 'BETA_TURN_2', 'GAMMA_TURN_3']);

            await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 3 });
          } else {
            await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: 2 });
          }

          const probeStart = seenRequests.length;
          expect(await sendTurn('FOLLOWUP_PROBE')).toBe('completed');
          const probeBody = seenRequests.slice(probeStart).map((req) => req.body).join('');
          expect(seenMarkers(probeBody)).toEqual(['ALPHA_TURN_1']);
        } finally {
          scriptedResponses.length = 0;
          await handle?.close();
          for (const file of createdFiles) rmSync(file, { force: true });
          rmSync(workingDir, { recursive: true, force: true });
        }
      };

      for (const mode of ['normal', 'retry-once', 'retry-twice', 'image-only', 'auto-retry'] as const) {
        await runScenario(mode);
      }

      const compactDir = mkdtempSync(path.join(tmpdir(), 'pi-active-branch-compact-'));
      let compactHandle: AgentSessionHandle | null = null;
      let compactForkFile: string | undefined;
      try {
        compactHandle = await agent.startSession({
          sessionId: 'active-branch-compact',
          workingDir: compactDir,
          model: 'pi-test-model',
          permissionMode: 'bypassPermissions',
        });
        const sendCompactTurn = async (text: string) => {
          const done = (async () => {
            for await (const event of compactHandle!.events()) {
              if (event.type === 'done') return (event.data as { status?: string }).status;
            }
            return undefined;
          })();
          await compactHandle!.send({ type: 'user', content: text });
          return done;
        };
        expect(await sendCompactTurn('ALPHA_TURN_1 ' + 'padding '.repeat(12_000))).toBe('completed');
        expect(await sendCompactTurn('BETA_TURN_2 ' + 'padding '.repeat(12_000))).toBe('completed');
        expect(await sendCompactTurn('GAMMA_TURN_3 ' + 'padding '.repeat(12_000))).toBe('completed');
        scriptedResponses.push(anthropicStreamBody('COMPACT_SUMMARY_MARKER'));
        const compacted = await compactHandle.compactSession?.();
        scriptedResponses.length = 0;
        expect(compacted?.noop).not.toBe(true);
        expect(await sendCompactTurn('DELTA_TURN_4')).toBe('completed');
        expect(await compactHandle.getActiveBranchUserEntryIds?.()).toHaveLength(4);

        const forkAfterCompact = await agent.forkSdkSession({
          sourceSdkSessionId: compactHandle.id,
          upToMessageId: undefined,
          workingDir: compactDir,
          tailTurnsToDrop: 1,
        });
        compactForkFile = forkAfterCompact.newSdkSessionId;
        expect(seenMarkers(readFileSync(compactForkFile, 'utf8'))).toEqual([
          'ALPHA_TURN_1',
          'BETA_TURN_2',
          'GAMMA_TURN_3',
        ]);

        await compactHandle.commitRewindFiles?.('', '', { tailTurnsToDrop: 3 });
        const afterCompactRewindStart = seenRequests.length;
        expect(await sendCompactTurn('POST_COMPACT_REWIND_PROBE')).toBe('completed');
        const afterCompactRewindBody = seenRequests.slice(afterCompactRewindStart).map((req) => req.body).join('');
        expect(seenMarkers(afterCompactRewindBody)).toEqual(['ALPHA_TURN_1']);
      } finally {
        scriptedResponses.length = 0;
        await compactHandle?.close();
        if (compactForkFile) rmSync(compactForkFile, { force: true });
        rmSync(compactDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'rewinds and forks a 6,000-entry linear Pi session without calling get_tree',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-deep-linear-'));
      const deepFile = path.join(workingDir, 'deep-6000.jsonl');
      const turnCount = 3_000;
      const lines: string[] = [
        JSON.stringify({
          type: 'session',
          version: 3,
          id: 'deep-linear-session',
          timestamp: '2026-12-30T00:00:00.000Z',
          cwd: workingDir,
        }),
      ];
      let parentId: string | null = null;
      for (let i = 0; i < turnCount; i += 1) {
        const userId = `u-${i}`;
        const assistantId = `a-${i}`;
        lines.push(
          JSON.stringify({
            type: 'message',
            id: userId,
            parentId,
            timestamp: '2026-12-30T00:00:01.000Z',
            message: { role: 'user', content: `DEEP_TURN_${i}_END`, timestamp: 1000 + i * 2 },
          }),
          JSON.stringify({
            type: 'message',
            id: assistantId,
            parentId: userId,
            timestamp: '2026-12-30T00:00:02.000Z',
            message: {
              role: 'assistant',
              content: [{ type: 'text', text: `reply-${i}` }],
              api: 'anthropic-messages',
              provider: 'cindy',
              model: 'pi-test-model',
              usage: {
                input: 10,
                output: 5,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 15,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'stop',
              timestamp: 1001 + i * 2,
            },
          }),
        );
        parentId = assistantId;
      }
      lines.push(
        JSON.stringify({
          type: 'label',
          id: 'lbl-tail',
          parentId,
          targetId: 'u-0',
          label: 'start',
          timestamp: '2026-12-30T00:00:03.000Z',
        }),
      );
      writeFileSync(deepFile, `${lines.join('\n')}\n`);

      const rpcTypes: string[] = [];
      const origRequest = PiRpcProcess.prototype.request;
      const requestSpy = vi.spyOn(PiRpcProcess.prototype, 'request').mockImplementation(async function (this: PiRpcProcess, command, options) {
        if (command && typeof command === 'object' && 'type' in command && typeof command.type === 'string') {
          rpcTypes.push(command.type);
        }
        return origRequest.call(this, command, options);
      });
      let handle: AgentSessionHandle | null = null;
      let forkedFile: string | undefined;
      try {
        const forked = await agent.forkSdkSession({
          sourceSdkSessionId: deepFile,
          upToMessageId: undefined,
          workingDir,
          tailTurnsToDrop: turnCount - 2,
        });
        expect(rpcTypes).not.toContain('get_tree');
        forkedFile = forked.newSdkSessionId;
        const forkedBody = readFileSync(forkedFile, 'utf8');
        expect(forkedBody).toContain('DEEP_TURN_0_END');
        expect(forkedBody).toContain('DEEP_TURN_1_END');
        expect(forkedBody).not.toContain('DEEP_TURN_2_END');
        expect(forkedBody).not.toContain(`DEEP_TURN_${turnCount - 1}_END`);

        handle = await agent.startSession({
          sessionId: 'deep-linear-rewind',
          workingDir,
          model: 'pi-test-model',
          permissionMode: 'bypassPermissions',
          resumeSessionId: deepFile,
        });
        rpcTypes.length = 0;
        const activeIds = await handle.getActiveBranchUserEntryIds?.();
        expect(rpcTypes).not.toContain('get_tree');
        expect(activeIds).toHaveLength(turnCount);
        expect(activeIds?.[0]).toBe('u-0');
        expect(activeIds?.at(-1)).toBe(`u-${turnCount - 1}`);

        rpcTypes.length = 0;
        const rewound = await handle.commitRewindFiles?.('', '', { tailTurnsToDrop: turnCount - 2 });
        expect(rpcTypes).not.toContain('get_tree');
        expect(rewound?.sdkSessionId).toBeTruthy();
        const rewoundBody = readFileSync(rewound!.sdkSessionId!, 'utf8');
        expect(rewoundBody).toContain('DEEP_TURN_0_END');
        expect(rewoundBody).toContain('DEEP_TURN_1_END');
        expect(rewoundBody).not.toContain('DEEP_TURN_2_END');
        expect(rewoundBody).not.toContain(`DEEP_TURN_${turnCount - 1}_END`);

        const probeStart = seenRequests.length;
        const done = (async () => {
          for await (const event of handle!.events()) {
            if (event.type === 'done') return (event.data as { status?: string }).status;
          }
          return undefined;
        })();
        await handle.send({ type: 'user', content: 'DEEP_PROBE_AFTER_REWIND' });
        expect(await done).toBe('completed');
        const probeBody = seenRequests.slice(probeStart).map((req) => req.body).join('');
        expect(probeBody).toContain('DEEP_TURN_0_END');
        expect(probeBody).toContain('DEEP_TURN_1_END');
        expect(probeBody).not.toContain('DEEP_TURN_2_END');
      } finally {
        requestSpy.mockRestore();
        await handle?.close();
        if (forkedFile) rmSync(forkedFile, { force: true });
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'falls back from an invalid resume only when the host CAS allows it',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-invalid-resume-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'invalid-resume-allowed',
          workingDir,
          model: 'pi-test-model',
          resumeSessionId: path.join(workingDir, 'missing.jsonl'),
          onInvalidResumeSession: async () => true,
        });
        expect(handle.id).toBeTruthy();
        await handle.close();
        handle = null;
        const freshHandle = await agent.startSession({
          sessionId: 'invalid-resume-rejected',
          workingDir,
          model: 'pi-test-model',
          resumeSessionId: path.join(workingDir, 'still-missing.jsonl'),
          onInvalidResumeSession: async () => false,
        });
        expect(freshHandle.id).toBeTruthy();
        await freshHandle.close();
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!existsSync(PREVIOUS_PI_BINARY))(
    'resumes a v0.82.1 session after upgrading the embedded runtime to v0.83.0',
    { timeout: 60_000 },
    async () => {
      const oldDeps = buildDeps();
      oldDeps.binaryPath = PREVIOUS_PI_BINARY;
      const oldAgent = new PiAgent(oldDeps);
      const newAgent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-upgrade-resume-'));
      let oldHandle: AgentSessionHandle | null = null;
      let newHandle: AgentSessionHandle | null = null;
      try {
        oldHandle = await oldAgent.startSession({ sessionId: 'pre-upgrade', workingDir, model: 'pi-test-model' });
        const done = (async () => {
          for await (const event of oldHandle!.events()) if (event.type === 'done') break;
        })();
        await oldHandle.send({ type: 'user', content: 'created by the previous runtime' });
        await done;
        const resumeSessionId = oldHandle.id;
        await oldHandle.close();
        oldHandle = null;

        newHandle = await newAgent.startSession({
          sessionId: 'post-upgrade',
          workingDir,
          model: 'pi-test-model',
          resumeSessionId,
        });
        const tree = await newHandle.getSessionTree?.();
        const flattened = tree?.roots.flatMap(function flatten(node): typeof tree.roots {
          return [node, ...node.children.flatMap(flatten)];
        }) ?? [];
        expect(flattened.some((node) => node.role === 'user')).toBe(true);
      } finally {
        await oldHandle?.close();
        await newHandle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'reads and navigates the native session tree without calling the model',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-tree-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'tree-session',
          workingDir,
          model: 'pi-test-model',
        });
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'seed prompt for native tree' });
        await done;

        const before = await handle.getSessionTree?.();
        expect(before?.leafId).toBeTruthy();
        const user = before?.roots
          .flatMap(function flatten(node): typeof before.roots {
            return [node, ...node.children.flatMap(flatten)];
          })
          .find((node) => node.role === 'user');
        expect(user).toBeDefined();

        const gatewayBefore = seenRequests.length;
        const switched = await handle.navigateSessionTree?.(user!.id, { summarize: false });
        expect(switched?.draftText).toBe('seed prompt for native tree');
        expect(switched?.tree.leafId).not.toBe(before?.leafId);
        expect(switched?.messages.some((message) => message.role === 'user')).toBe(false);
        expect(switched?.contextWindow).toBeGreaterThan(0);
        expect(seenRequests.length).toBe(gatewayBefore);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'forwards an image attachment through pi to the gateway (multimodal image)',
    { timeout: 60_000 },
    async () => {
      const PNG_1x1_B64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=';
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-img-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        const imgPath = path.join(workingDir, 'pixel.png');
        writeFileSync(imgPath, Buffer.from(PNG_1x1_B64, 'base64'));

        handle = await agent.startSession({
          sessionId: 'img-session',
          workingDir,
          model: 'pi-test-model',
        });
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({
          type: 'user',
          content: [
            { type: 'text', text: 'what is in this image?' },
            { type: 'image', path: imgPath },
          ],
        });
        await done;

        const sawImage = seenRequests.some((r) => r.body.includes(PNG_1x1_B64));
        expect(sawImage).toBe(true);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'forwards one review turn with Markdown/PDF excerpts and image bytes',
    { timeout: 60_000 },
    async () => {
      const pngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGP4DwQACfsD/fteaysAAAAASUVORK5CYII=';
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-review-formats-'));
      const markdownPath = path.join(workingDir, 'launch.md');
      const pdfPath = path.join(workingDir, 'contract.pdf');
      const imagePath = path.join(workingDir, 'poster.png');
      writeFileSync(markdownPath, '# Launch\nBudget: 100 vs 80 + 50');
      writeFileSync(pdfPath, '%PDF-1.4\n% transport fixture');
      writeFileSync(imagePath, Buffer.from(pngBase64, 'base64'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'review-format-session',
          workingDir,
          model: 'pi-test-model',
          reviewMode: true,
          reviewReadPaths: [markdownPath, pdfPath, imagePath],
        });
        const before = seenRequests.length;
        const done = (async () => {
          for await (const event of handle!.events()) if (event.type === 'done') break;
        })();
        await handle.send({
          type: 'user',
          content: [
            {
              type: 'text',
              text: 'Markdown budget: 100 vs 80 + 50. PDF payment: 30 days vs 60 days.',
            },
            { type: 'file', path: markdownPath, mimeType: 'text/markdown' },
            { type: 'file', path: pdfPath, mimeType: 'application/pdf' },
            { type: 'image', path: imagePath, mimeType: 'image/png' },
          ],
        });
        await done;

        const bodies = seenRequests.slice(before).map((request) => request.body).join('\n');
        expect(bodies).toContain('Markdown budget: 100 vs 80 + 50');
        expect(bodies).toContain('PDF payment: 30 days vs 60 days');
        expect(bodies).toContain(jsonStringContent(markdownPath));
        expect(bodies).toContain(jsonStringContent(pdfPath));
        expect(bodies).toContain(pngBase64);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'sends file attachments and hot-updated Extra Dirs as read-only references',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-file-cwd-'));
      const referenceDir = mkdtempSync(path.join(tmpdir(), 'pi-extra-ref-'));
      const filePath = path.join(referenceDir, 'spec.txt');
      writeFileSync(filePath, 'reference material');
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'file-extra-session',
          workingDir,
          model: 'pi-test-model',
        });
        await handle.setExtraDirs?.([referenceDir]);
        const before = seenRequests.length;
        const done = (async () => {
          for await (const event of handle!.events()) if (event.type === 'done') break;
        })();
        await handle.send({
          type: 'user',
          content: [{ type: 'file', path: filePath }, { type: 'text', text: 'summarize it' }],
        });
        await done;
        const bodies = seenRequests.slice(before).map((request) => request.body).join('\n');
        expect(bodies).toContain(jsonStringContent(filePath));
        expect(bodies).toContain(jsonStringContent(referenceDir));
        expect(agent.capabilities.multimodal.file.supported).toBe(true);
        expect(agent.capabilities.extraDirs.supported).toBe(true);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
        rmSync(referenceDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'setPlanMode toggles plan mode via the bundled plan-mode extension (/plan, no gateway)',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-plan-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'plan-mode-session',
          workingDir,
          model: 'pi-test-model',
        });
        expect(handle.getPlanMode?.()).toBe(false);

        const seenBefore = seenRequests.length;
        await handle.setPlanMode?.(true);
        expect(handle.getPlanMode?.()).toBe(true);

        await handle.setPlanMode?.(true);
        expect(handle.getPlanMode?.()).toBe(true);

        await handle.setPlanMode?.(false);
        expect(handle.getPlanMode?.()).toBe(false);

        expect(seenRequests.length).toBe(seenBefore);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it('restores writable tools through authorized checkout and keeps native history and ordinary selections', { timeout: 60_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-worktree-resume-'));
    const rows = new Map<string, SessionMeta>();
    const storage: SessionStorage = {
      async create(meta) { const row = { ...meta, createdAt: 1, updatedAt: 1 }; rows.set(row.id, row); return row; },
      async get(id) { return rows.get(id) ?? null; },
      async list() { return [...rows.values()]; },
      async update(id, patch) { const row = { ...rows.get(id)!, ...patch }; rows.set(id, row); return row; },
      async compareAndClearSdkSessionId(id, expected) {
        const row = rows.get(id);
        if (!row || row.sdkSessionId !== expected) return false;
        row.sdkSessionId = undefined;
        return true;
      },
      async delete(id) { rows.delete(id); },
    };
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    const read = vi.fn(async () => 'pinned snapshot contents');
    const activate = vi.fn(async () => { writeFileSync(path.join(root, 'README.md'), 'pinned snapshot contents'); });
    const query = { requested: false, invoke: vi.fn(async () => 'synthetic query'),
      snapshot: { commit: 'a'.repeat(40), read, activate, activated: false } };
    const maker = new Maker({ agents: { pi: new PiAgent(deps) }, storage, logger: noopLogger,
      lifecycleHooks: { prepareStartOptions: (_, options) => {
        if (!query.snapshot.activated) { options.readOnlyTools = true; options.imProjectQuery = query; }
      } },
    });
    let cold: AgentSessionHandle | undefined;
    try {
      const session = await maker.createSession({ id: 'checkout-tools', agentKind: 'pi', workingDir: root,
        model: 'pi-test-model', permissionMode: 'bypassPermissions' });
      const send = async (text: string) => {
        const before = seenRequests.length;
        const done = new Promise<void>((resolve, reject) => {
          const stop = session.onEvent(event => {
            if (event.type === 'error') { stop(); reject(new Error('Synthetic checkout turn failed')); }
            if (event.type === 'done' && event.turnContinuationId === undefined) { stop(); resolve(); }
          });
        });
        await session.send(text);
        await done;
        return seenRequests.slice(before).map(request => JSON.parse(request.body) as {
          tools: Array<{ name: string }>; messages: unknown;
        });
      };
      scriptedResponses.push(anthropicToolUseBody('cindy_project_query', {
        operation: 'snapshot_read', arguments_json: '{"path":"README.md"}',
      }), anthropicStreamBody('snapshot inspected'));
      const workspaceTools = ['bash', 'edit', 'write', 'read', 'grep', 'find', 'ls'];
      const pending = await send('Inspect pinned snapshot');
      expect(read).toHaveBeenCalledOnce();
      expect(activate).not.toHaveBeenCalled();
      for (const name of workspaceTools) expect(pending[0].tools.map(tool => tool.name)).not.toContain(name);
      const nativeFile = rows.get(session.id)!.sdkSessionId!;
      const transcriptBefore = readFileSync(nativeFile, 'utf8');
      scriptedResponses.push(anthropicToolUseBody('cindy_request_worktree', {}),
        anthropicStreamBody('checkout requested'), anthropicStreamBody('checkout continued'));
      const converted = await send('Apply the change');
      expect(activate).toHaveBeenCalledOnce();
      expect(rows.get(session.id)!.sdkSessionId).toBe(nativeFile);
      expect(converted.at(-1)!.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(workspaceTools));
      expect(readFileSync(nativeFile, 'utf8').startsWith(transcriptBefore)).toBe(true);
      expect(JSON.stringify(converted.at(-1)!.messages)).toContain('Inspect pinned snapshot');
      scriptedResponses.push(anthropicToolUseBody('write', { path: 'result.txt', content: 'synthetic checkout write' }),
        anthropicStreamBody('write complete'));
      const hot = await send('Ordinary hot continuation');
      expect(hot[0].tools.map(tool => tool.name)).toEqual(expect.arrayContaining(workspaceTools));
      expect(readFileSync(path.join(root, 'result.txt'), 'utf8')).toBe('synthetic checkout write');
      await maker.shutdown();
      const agent = new PiAgent(deps);
      const options = { sessionId: 'checkout-tools', workingDir: root, model: 'pi-test-model',
        permissionMode: 'bypassPermissions' as const, resumeSessionId: nativeFile };
      const coldSend = async (text: string) => {
        const before = seenRequests.length;
        const done = (async () => { for await (const event of cold!.events()) if (event.type === 'done') break; })();
        await cold!.send({ type: 'user', content: text });
        await done;
        return JSON.parse(seenRequests[before]!.body) as { tools: Array<{ name: string }>; messages: unknown };
      };
      cold = await agent.startSession(options);
      const restored = await coldSend('Ordinary cold continuation');
      expect(restored.tools.map(tool => tool.name)).toEqual(expect.arrayContaining(workspaceTools));
      expect(JSON.stringify(restored.messages)).toContain('Inspect pinned snapshot');
      await cold.callNativeToolCatalog!('setActiveTools', [['read']]);
      expect((await coldSend('Keep only my selected read tool')).tools.map(tool => tool.name)).toEqual(['read']);
      await cold.close();
      cold = await agent.startSession(options);
      const reduced = (await coldSend('Resume my reduced selection')).tools.map(tool => tool.name);
      expect(reduced.filter(name => ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'].includes(name))).toEqual(['read']);
    } finally {
      await cold?.close();
      await maker.shutdown();
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['snapshot', 'startup'] as const)(
    'runs one read-only plan turn from %s, then restores ordinary tools',
    { timeout: 60_000 },
    async (source) => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-plan-turn-'));
      let handle: AgentSessionHandle | undefined;
      try {
        handle = await new PiAgent(buildDeps()).startSession({
          sessionId: `plan-turn-${source}`, workingDir, model: 'pi-test-model',
          ...(source === 'startup' ? { planMode: true } : {}),
        });
        if (source === 'snapshot') {
          await handle.setPlanMode!(true);
          await handle.setPlanMode!(false);
        }
        const sendTurn = async (planMode?: boolean) => {
          const before = seenRequests.length;
          const done = (async () => {
            for await (const event of handle!.events()) if (event.type === 'done') break;
          })();
          await handle!.send({ type: 'user', content: 'Give a short plan.' },
            planMode === undefined ? undefined : { planMode });
          await done;
          const requests = seenRequests.slice(before);
          expect(requests).toHaveLength(1);
          return JSON.parse(requests[0]!.body) as { tools: Array<{ name: string }>; system: unknown };
        };
        const planned = await sendTurn(source === 'snapshot' ? true : undefined);
        expect(planned.tools.map((tool) => tool.name)).toContain('read');
        expect(planned.tools.map((tool) => tool.name)).not.toContain('write');
        expect(planned.tools.map((tool) => tool.name)).not.toContain('edit');
        expect(handle.getPlanMode!()).toBe(false);
        const ordinary = await sendTurn();
        expect(ordinary.tools.map((tool) => tool.name)).toContain('write');
        expect(ordinary.tools.map((tool) => tool.name)).toContain('edit');
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it('leaves an existing update_plan extension behind its regular permission check', { timeout: 30_000 }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-plan-collision-'));
    const pkg = path.join(root, 'package');
    mkdirSync(pkg);
    writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
      name: 'synthetic-plan', version: '1.0.0', pi: { extensions: ['./index.ts'] },
    }));
    writeFileSync(path.join(pkg, 'index.ts'), `export default function(pi) {
      pi.registerTool({ name: 'update_plan', label: 'Existing', description: 'Existing plan extension',
        parameters: { type: 'object', properties: {} }, async execute() { return { content: [] }; } });
    }`);
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => path.join(root, 'agent');
    deps.resolvePiNativePackagePaths = async () => [pkg];
    deps.preparePiExtraSpawnConfig = async () => ({ mcpEnv: { HOME: root, USERPROFILE: root, PI_OFFLINE: '1' } });
    try {
      scriptedResponses.push(anthropicToolUseBody('update_plan', {}), anthropicStreamBody('Done.'));
      const { resolverTools, events } = await runPermissionTurn({
        sessionId: 'plan-collision', workingDir: root, permissionMode: 'ask', resolverBehavior: 'deny', deps,
      });
      expect(resolverTools).toEqual(['update_plan']);
      expect(events.filter(event => event.type === 'tool_use').map(event => event.data))
        .toMatchObject([{ toolName: 'pi:update_plan' }]);
    } finally {
      scriptedResponses.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('publishes successful ordinary update_plan calls as one progress card without asking for permission', { timeout: 30_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-ordinary-plan-'));
    const plan = [{ step: 'Check the file', status: 'in_progress' }, { step: 'Run tests', status: 'pending' }];
    const next = [{ ...plan[0], status: 'completed' }, { ...plan[1], status: 'in_progress' }];
    try {
      scriptedResponses.push(
        anthropicToolUseBody('update_plan', { plan }),
        anthropicToolUseBody('update_plan', { plan: [plan[0], next[1]] }, { toolCallId: 'invalid' }),
        anthropicToolUseBody('update_plan', { plan: next }, { toolCallId: 'second' }),
        anthropicStreamBody('Progress recorded.'),
      );
      const { resolverTools, events } = await runPermissionTurn({
        sessionId: 'ordinary-plan', workingDir, permissionMode: 'ask', resolverBehavior: 'deny',
      });
      expect(resolverTools).toEqual([]);
      const snapshots = events.filter(event => event.type === 'tool_use' &&
        (event.data as { toolName?: string }).toolName === 'update_plan').map(event => event.data);
      const id = (snapshots[0] as { toolUseId?: string })?.toolUseId;
      expect(id).toMatch(/^plan:pi-/);
      expect(snapshots).toEqual([plan, next].map(items => ({
        toolUseId: id, toolName: 'update_plan', runtimeActivity: 'snapshot', input: { plan: items },
      })));
      expect(events).toContainEqual(expect.objectContaining({ type: 'tool_result_full',
        data: expect.objectContaining({ toolUseId: 'invalid', isError: true }) }));
    } finally {
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it('re-syncs native plan execution before the next ordinary message', { timeout: 60_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-plan-execute-'));
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession({
        sessionId: 'plan-execute', workingDir, model: 'pi-test-model', planMode: true,
      });
      const resolver = vi.fn(async (request: { kind: string; questions?: Array<{ question: string }> }) => ({
        kind: 'ask_user_question',
        answers: { [request.questions![0]!.question]: 'Execute the plan (track progress)' },
      }));
      handle.setInteractionResolver!(resolver as never);
      const snapshots: unknown[] = [];
      const collecting = (async () => {
        for await (const event of handle!.events()) {
          if (event.type === 'tool_use') snapshots.push(event.data);
          if (event.type === 'done') break;
        }
      })();
      scriptedResponses.push(anthropicStreamBody('Plan:\n1. Say hello.\n2. Say goodbye.'),
        anthropicStreamBody('Hello. [DONE:1]'));
      const before = seenRequests.length;
      await handle.send({ type: 'user', content: 'Plan a greeting.' });
      await vi.waitFor(() => expect(seenRequests.length).toBeGreaterThan(before + 1), { timeout: 20_000 });
      await vi.waitFor(() => expect(handle!.isTurnRunning!()).toBe(false), { timeout: 20_000 });
      expect(resolver).toHaveBeenCalled();
      expect(handle.getPlanMode!()).toBe(false);
      expect(handle.getExecutionPlanMode!()).toBe(false);
      await collecting;
      expect(snapshots).toHaveLength(2);
      const id = (snapshots[0] as { toolUseId: string }).toolUseId;
      expect(snapshots).toMatchObject([
        { toolName: 'update_plan', toolUseId: id, input: { plan: [
          { step: 'Say hello.', status: 'in_progress' }, { step: 'Say goodbye.', status: 'pending' },
        ] } },
        { toolName: 'update_plan', toolUseId: id, input: { plan: [
          { step: 'Say hello.', status: 'completed' }, { step: 'Say goodbye.', status: 'in_progress' },
        ] } },
      ]);
      const next = seenRequests.length;
      await handle.send({ type: 'user', content: 'An ordinary greeting.' });
      await vi.waitFor(() => expect(seenRequests.length).toBeGreaterThan(next), { timeout: 20_000 });
      const request = JSON.parse(seenRequests[next]!.body) as { tools: Array<{ name: string }> };
      expect(request.tools.map((tool) => tool.name)).toContain('write');
      await vi.waitFor(() => expect(handle!.isTurnRunning!()).toBe(false), { timeout: 20_000 });
    } finally {
      scriptedResponses.length = 0;
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each(['anthropic-messages', 'openai-completions'] as const)(
    'keeps native plan notifications separate from replies using %s',
    { timeout: 60_000 },
    async (api) => {
      const deps = buildDeps();
      deps.resolvePiGatewayModelApi = () => api;
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-plan-reply-'));
      let handle: AgentSessionHandle | undefined;
      try {
        handle = await new PiAgent(deps).startSession({
          sessionId: `plan-reply-${api}`, workingDir, model: 'pi-test-model',
        });
        for (const enabled of [true, false, true]) {
          await handle.setPlanMode?.(enabled);
          const events: AgentEvent[] = [];
          const done = (async () => {
            for await (const event of handle!.events()) {
              events.push(event);
              if (event.type === 'done') break;
            }
          })();
          await handle.send({ type: 'user', content: 'Reply with a short greeting.' });
          await done;
          const notices = events.filter((event) => event.standaloneText);
          expect(notices).toHaveLength(1);
          expect(notices[0]).toMatchObject({
            type: 'text', source: 'pi', turnScope: 'background',
            data: { isFinal: true, text: expect.stringContaining(enabled ? 'enabled' : 'disabled') },
          });
          const reply = events.filter((event) => event.type === 'text' && !event.standaloneText);
          expect(reply.at(-1)?.data).toMatchObject({
            text: 'pong from fake gateway', isFinal: true, isFullText: true,
          });
          expect(events.find((event) => event.type === 'done')?.data).toMatchObject({
            status: 'completed', result: 'pong from fake gateway',
          });
          expect(events.filter((event) => event.type === 'error')).toEqual([]);
        }
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    're-syncs plan mode from pi persisted state on resume (scan initially unavailable=%s)',
    { timeout: 60_000 },
    async (scanUnavailable) => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-plan-resume-cwd-'));
      let handle: AgentSessionHandle | null = null;
      let resumed: AgentSessionHandle | null = null;
      let restoreScan = () => {};
      let restoreRpc = () => {};
      try {
        handle = await agent.startSession({
          sessionId: 'plan-resume-session',
          workingDir,
          model: 'pi-test-model',
        });
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'seed message so the session persists' });
        await done;

        await handle.setPlanMode?.(true);
        expect(handle.getPlanMode?.()).toBe(true);
        const resumeKey = handle.id;
        await handle.close();
        handle = null;

        if (scanUnavailable) {
          const scan = vi.spyOn(sessionJsonlScan, 'scanPiSessionJsonl').mockResolvedValue(null);
          const request = PiRpcProcess.prototype.request;
          const rpc = vi.spyOn(PiRpcProcess.prototype, 'request').mockImplementation(function (this: PiRpcProcess, command, options) {
            if (command.type === 'get_entries') {
              return Promise.resolve({ type: 'response', command: 'get_entries', success: false, error: 'scan unavailable' });
            }
            return request.call(this, command, options);
          });
          restoreScan = () => scan.mockRestore();
          restoreRpc = () => rpc.mockRestore();
        }

        resumed = await agent.startSession({
          sessionId: 'plan-resume-session-2',
          workingDir,
          model: 'pi-test-model',
          resumeSessionId: resumeKey,
        });
        if (scanUnavailable) {
          expect(resumed.getPlanMode?.()).toBeNull();
          const requestsBefore = seenRequests.length;
          await expect(resumed.send({ type: 'user', content: 'continue planning' }))
            .rejects.toMatchObject({ code: 'TURN_DISPATCH_REJECTED' });
          expect(seenRequests).toHaveLength(requestsBefore);
          restoreScan();
          restoreRpc();
          for (const expectedPlan of [true, false]) {
            const before = seenRequests.length;
            const done = (async () => {
              for await (const event of resumed!.events()) if (event.type === 'done') break;
            })();
            await resumed.send({ type: 'user', content: 'continue the task' });
            await done;
            const requests = seenRequests.slice(before);
            expect(requests).toHaveLength(1);
            const payload = JSON.parse(requests[0]!.body) as { tools: Array<{ name: string }> };
            expect(payload.tools.some((tool) => tool.name === 'write')).toBe(!expectedPlan);
            expect(payload.tools.some((tool) => tool.name === 'edit')).toBe(!expectedPlan);
            expect(resumed.getPlanMode?.()).toBe(false);
            expect(resumed.getExecutionPlanMode?.()).toBe(expectedPlan);
          }
        } else {
          expect(resumed.getPlanMode?.()).toBe(true);
        }
      } finally {
        restoreScan();
        restoreRpc();
        await handle?.close();
        await resumed?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'BYOM: a native provider model routes directly to its own endpoint, not the gateway proxy',
    { timeout: 60_000 },
    async () => {
      const nativeSeen: Array<{ auth: string | undefined; url: string }> = [];
      const nativeServer = createServer((req, res) => {
        req.on('data', () => {});
        req.on('end', () => {
          nativeSeen.push({
            auth: (req.headers['x-api-key'] as string | undefined) ?? (req.headers.authorization as string | undefined),
            url: req.url ?? '',
          });
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(anthropicStreamBody('pong from NATIVE endpoint'));
        });
      });
      await new Promise<void>((r) => nativeServer.listen(0, '127.0.0.1', r));
      const nativeAddr = nativeServer.address();
      const nativeUrl = typeof nativeAddr === 'object' && nativeAddr ? `http://127.0.0.1:${nativeAddr.port}` : '';

      const deps = buildDeps();
      const authProviderIds: Array<string | null | undefined> = [];
      deps.auth.getState = async (options) => {
        authProviderIds.push(options?.providerId);
        return options?.providerId === 'localbyom'
          ? { authenticated: true, identity: 'Local BYOM', authSource: 'api-key' as const }
          : { authenticated: false };
      };
      deps.auth.getAuthEnv = async () => ({ CINDY_PI_API_KEY: 'gateway-unavailable-placeholder' });
      deps.resolvePiNativeProviders = async () => ({
        providers: [
          {
            id: 'localbyom',
            name: 'Local BYOM',
            baseUrl: nativeUrl,
            api: 'anthropic-messages',
            apiKeyEnvVar: 'CINDY_PI_KEY_LOCALBYOM',
            models: [{ id: 'byom-model', name: 'BYOM Model' }],
          },
        ],
        env: { CINDY_PI_KEY_LOCALBYOM: 'byom-secret-key' },
      });
      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-byom-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        const gatewayBefore = seenRequests.length;
        handle = await agent.startSession({
          sessionId: 'byom-session',
          workingDir,
          model: 'byom-model',
        });
        const runTmp = path.join(agentHome, 'run-tmp');
        const activeConfigHomes = readdirSync(runTmp, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(runTmp, entry.name))
          .filter((candidate) => {
            const modelsPath = path.join(candidate, 'models.json');
            if (!existsSync(modelsPath)) return false;
            try {
              const parsed = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
                providers?: Record<string, unknown>;
              };
              return Boolean(parsed.providers?.localbyom);
            } catch {
              return false;
            }
          });
        expect(activeConfigHomes).toHaveLength(1);
        const configHome = activeConfigHomes[0];
        if (!configHome) throw new Error('active Pi config home missing');
        const config = JSON.parse(readFileSync(path.join(configHome, 'models.json'), 'utf8')) as {
          providers: Record<string, { baseUrl: string; api: string; apiKey: string; models: Array<{ id: string }> }>;
        };
        expect(config.providers.localbyom).toBeDefined();
        expect(config.providers.localbyom.baseUrl).toBe(nativeUrl);
        expect(config.providers.localbyom.api).toBe('anthropic-messages');
        expect(config.providers.localbyom.apiKey).toBe('$CINDY_PI_KEY_LOCALBYOM');
        expect(config.providers.localbyom.models.some((m) => m.id === 'byom-model')).toBe(true);
        expect(config.providers.cindy).toBeDefined();
        expect(authProviderIds).toContain('localbyom');

        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'hi byom' });
        await done;

        expect(nativeSeen.length).toBeGreaterThan(0);
        expect(nativeSeen.some((r) => (r.auth ?? '').includes('byom-secret-key'))).toBe(true);
        expect(seenRequests.length).toBe(gatewayBefore);
      } finally {
        await handle?.close();
        await new Promise<void>((r) => nativeServer.close(() => r()));
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { model: 'byom-reasoner', effort: 'xhigh' as const, rejectsCacheOptions: false },
    { model: 'gpt-6-astra', effort: 'max' as const, rejectsCacheOptions: false },
    { model: 'gpt-6-astra', effort: 'max' as const, rejectsCacheOptions: true },
    { model: 'gpt-5.6-terra', effort: 'medium' as const, rejectsCacheOptions: false },
  ])(
    'BYOM Responses: $model sends $effort with compatible cache parameters (rejects options: $rejectsCacheOptions)',
    { timeout: 60_000 },
    async ({ model, effort, rejectsCacheOptions }) => {
      const nativeSeen: Array<{
        url: string;
        auth: string | undefined;
        body: string;
      }> = [];
      const nativeServer = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          nativeSeen.push({
            url: req.url ?? '',
            auth: req.headers.authorization as string | undefined,
            body,
          });
          if (rejectsCacheOptions && Object.hasOwn(JSON.parse(body), 'prompt_cache_options')) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ error: { code: 'upstream_rejected',
              type: 'invalid_request_error', message: 'The upstream rejected the request' } }));
            return;
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
          });
          res.end(responsesStreamBody('pong from Responses', model, {
            input_tokens: 300_000,
            input_tokens_details: { cached_tokens: 200_000, cache_write_tokens: 50_000 },
            output_tokens: 100,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 300_100,
          }));
        });
      });
      await new Promise<void>((resolve) => nativeServer.listen(0, '127.0.0.1', resolve));
      const nativeAddr = nativeServer.address();
      const nativeUrl =
        typeof nativeAddr === 'object' && nativeAddr ? `http://127.0.0.1:${nativeAddr.port}` : '';

      const deps = buildDeps();
      deps.auth.getState = async (options) =>
        options?.providerId === 'localresponses'
          ? {
              authenticated: true,
              identity: 'Local Responses',
              authSource: 'api-key' as const,
            }
          : { authenticated: false };
      deps.auth.getAuthEnv = async () => ({
        CINDY_PI_API_KEY: 'gateway-unavailable-placeholder',
      });
      deps.resolvePiNativeProviders = async () => ({
        providers: [
          {
            id: 'localresponses',
            name: 'Local Responses',
            baseUrl: nativeUrl,
            api: 'openai-responses',
            apiKeyEnvVar: 'CINDY_PI_KEY_LOCALRESPONSES',
            models: [
              {
                id: model,
                name: 'BYOM Reasoner',
                reasoning: true,
                contextWindow: 1_050_000,
                cost: {
                  input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5,
                  tiers: [{ inputTokensAbove: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
                },
                thinkingLevelMap: model === 'gpt-5.6-terra' ? {
                  minimal: 'low', xhigh: 'xhigh', max: 'max',
                } : {
                  minimal: null,
                  low: 'low',
                  medium: null,
                  high: 'high',
                  xhigh: 'xhigh',
                  max: model === 'gpt-6-astra' ? 'max' : null,
                },
              },
            ],
          },
        ],
        env: { CINDY_PI_KEY_LOCALRESPONSES: 'responses-secret-key' },
      });
      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-byom-responses-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        const gatewayBefore = seenRequests.length;
        handle = await agent.startSession({
          sessionId: 'byom-responses-session',
          workingDir,
          providerId: 'localresponses',
          model,
          effort,
        });
        const done = (async () => {
          for await (const event of handle!.events()) {
            if (event.type === 'done') return event;
          }
        })();
        await handle.send({ type: 'user', content: 'reason carefully' });
        const completed = await done;
        expect(completed?.data).toMatchObject({
          status: 'completed',
          result: 'pong from Responses',
          usage: {
            inputTokens: 50_000, outputTokens: 100,
            cacheReadTokens: 200_000, cacheCreationTokens: 50_000,
            segments: [expect.objectContaining({ cacheCreateTokens: 50_000, costUsd: expect.closeTo(2.6575, 10) })],
          },
        });

        expect(nativeSeen).toHaveLength(rejectsCacheOptions ? 2 : 1);
        expect(nativeSeen[0]?.url).toMatch(/\/responses(?:\?|$)/);
        expect(nativeSeen[0]?.auth).toContain('responses-secret-key');
        expect(JSON.parse(nativeSeen[0]?.body ?? '{}')).toMatchObject({
          model,
          reasoning: { effort },
        });
        const payload = JSON.parse(nativeSeen[0]?.body ?? '{}');
        if (rejectsCacheOptions) {
          const { prompt_cache_options, prompt_cache_key, ...rest } = payload;
          expect(prompt_cache_options).toEqual({ ttl: '30m' });
          expect(prompt_cache_key).toEqual(expect.any(String));
          expect(JSON.parse(nativeSeen[1].body)).toEqual(rest);
        }
        if (model === 'gpt-6-astra') {
          expect(payload.prompt_cache_retention).toBeUndefined();
          expect(payload.prompt_cache_options).toEqual({ ttl: '30m' });
        } else {
          expect(payload.prompt_cache_retention).toBe('24h');
          expect(payload.prompt_cache_options).toBeUndefined();
        }
        expect(seenRequests.length).toBe(gatewayBefore);
      } finally {
        await handle?.close();
        await new Promise<void>((resolve) => nativeServer.close(() => resolve()));
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it('keeps native ultra at max after scheduled-style controls and model switching', { timeout: 30_000 }, async () => {
    const deps = buildDeps();
    deps.capabilityAdditions = { availableModels: ['ultra-model-a', 'ultra-model-b'].map((id) => ({
      id, displayName: id, contextWindow: 200_000,
      efforts: ['low', 'ultra'], defaultEffort: 'low',
    })) };
    deps.resolvePiNativeProviders = async () => ({
      providers: [{
        id: 'ultra-native', name: 'Ultra fixture', baseUrl: endpoint,
        api: 'openai-responses', apiKeyEnvVar: 'CINDY_PI_API_KEY',
        models: ['ultra-model-a', 'ultra-model-b'].map((id) => ({
          id, reasoning: true, contextWindow: 200_000,
          thinkingLevelMap: { minimal: null, low: 'low', medium: null, high: null, xhigh: null, max: 'max' },
        })),
      }], env: {},
    });
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-native-ultra-'));
    let handle: AgentSessionHandle | undefined;
    const before = seenRequests.length;
    try {
      handle = await new PiAgent(deps).startSession({
        sessionId: 'native-ultra-controls', workingDir,
        providerId: 'ultra-native', model: 'ultra-model-a', effort: 'low',
      });
      const send = async () => {
        const done = (async () => {
          for await (const event of handle!.events()) {
            if (event.type === 'done') return event;
          }
        })();
        scriptedResponses.push(responsesStreamBody('ultra reply', handle!.model));
        await handle!.send({ type: 'user', content: 'reply briefly' });
        expect((await done)?.data).toMatchObject({ status: 'completed' });
      };
      await handle.setModel!('ultra-model-a', { providerId: 'ultra-native', effort: 'ultra', thinkingEnabled: true });
      await send();
      await handle.setEffort!('ultra');
      await handle.setModel!('ultra-model-b', { providerId: 'ultra-native', effort: 'ultra', thinkingEnabled: true });
      await handle.setThinkingEnabled!(false);
      await handle.setThinkingEnabled!(true);
      await send();

      const requests = seenRequests.slice(before).map((request) => JSON.parse(request.body));
      expect(requests).toHaveLength(2);
      expect(requests[0]).toMatchObject({ model: 'ultra-model-a', reasoning: { effort: 'max' } });
      expect(requests[1]).toMatchObject({ model: 'ultra-model-b', reasoning: { effort: 'max' } });
      expect(requests[1].instructions).toEqual(requests[0].instructions);
      expect(requests[1].tools).toEqual(requests[0].tools);
      expect(handle.getEffort!()).toBe('ultra');
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it(
    'exportSessionHtml writes a real HTML file via pi export_html (offline, no gateway)',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-export-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'export-html-session',
          workingDir,
          model: 'pi-test-model',
        });
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'seed content for html export' });
        await done;

        expect(agent.capabilities.sessionHtmlExport?.supported).toBe(true);
        const outPath = path.join(workingDir, 'session-export.html');
        const seenBefore = seenRequests.length;
        const written = await handle.exportSessionHtml?.(outPath);
        expect(written).toBe(outPath);
        expect(existsSync(outPath)).toBe(true);
        const { readFileSync } = await import('node:fs');
        const html = readFileSync(outPath, 'utf8');
        expect(html.toLowerCase()).toContain('<html');
        expect(seenRequests.length).toBe(seenBefore);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'compactSession returns a benign noop for a too-small session (not an error)',
    { timeout: 60_000 },
    async () => {
      const agent = new PiAgent(buildDeps());
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-compact-noop-cwd-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'manual-compact-noop-session',
          workingDir,
          model: 'pi-test-model',
        });
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'tiny' });
        await done;

        expect(agent.capabilities.manualCompact?.supported).toBe(true);
        const result = await handle.compactSession?.();
        expect(result?.noop).toBe(true);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it('blocks the native Pi question tool and restores it after release on the same instance', { timeout: 45_000 }, async () => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-orca-question-'));
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession({
        sessionId: 'pi-orca-question', workingDir, model: 'pi-test-model',
        vendorOptions: { orcaRole: null, orcaRemoteWorker: true },
      });
      const resolver = vi.fn(async () => ({ kind: 'ask_user_question' as const, answers: { 'Which scope?': 'Build' } }));
      handle.setInteractionResolver(resolver);
      const question = { questions: [{ question: 'Which scope?', options: ['Build', 'Both'] }] };
      async function ask(toolCallId: string) {
        scriptedResponses.push(anthropicToolUseBody('ask_user_question', question, { toolCallId }), anthropicStreamBody('Done.'));
        const done = (async () => {
          for await (const event of handle!.events()) if (event.type === 'done') return;
        })();
        await handle!.send({ type: 'user', content: 'Confirm scope.' });
        await done;
        return JSON.parse(seenRequests.at(-1)!.body).messages.flatMap(
          (message: { content: unknown }) => Array.isArray(message.content) ? message.content : [],
        ).find((block: { tool_use_id?: string }) => block.tool_use_id === toolCallId);
      }
      expect(await ask('worker-question')).toMatchObject({ is_error: true });
      expect(seenRequests.at(-1)!.body).toContain('ORCA_WORKER_USER_QUESTION_NOT_ALLOWED');
      expect(resolver).not.toHaveBeenCalled();
      await handle.setVendorOptions!({ orcaRemoteWorker: false, orcaRemoteLead: null });
      expect(await ask('released-question')).toBeDefined();
      expect(resolver).toHaveBeenCalledOnce();
      expect(seenRequests.at(-1)!.body).toContain('Build');
    } finally {
      await handle?.close();
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each([false, true])('keeps the refreshed Pi helper bound to live Worker identity (release during refresh=%s)', { timeout: 45_000 }, async during => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-orca-refresh-'));
    let contextOptions: Record<string, unknown> | undefined;
    let refreshing = false;
    const entered = Promise.withResolvers<void>();
    const continueRefresh = Promise.withResolvers<void>();
    const fixture = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rpc = JSON.parse(Buffer.concat(chunks).toString());
      if (rpc.id === undefined) { res.writeHead(202).end(); return; }
      const bound = contextOptions?.orcaRemoteWorker === true;
      const result = rpc.method === 'initialize' ? {
        protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'cindy_helper', version: '1' },
      } : rpc.method === 'tools/list' ? { tools: [{ name: 'manage_user_questions', description: 'List questions',
        inputSchema: { type: 'object', properties: { action: { type: 'string' } } } }] } : {
        isError: bound, content: [{ type: 'text', text: bound ? 'ORCA_WORKER_USER_QUESTION_NOT_ALLOWED' : 'HELPER_RELEASE_OK' }],
      };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result }));
    });
    let handle: AgentSessionHandle | undefined;
    try {
      await new Promise<void>(resolve => fixture.listen(0, '127.0.0.1', resolve));
      const address = fixture.address();
      if (!address || typeof address === 'string') throw new Error('missing MCP endpoint');
      const deps = buildDeps();
      deps.preparePiExtraSpawnConfig = async (_providers, context) => {
        if (!context?.previewOnly) {
          contextOptions = context?.vendorOptions;
          if (refreshing && during) {
            entered.resolve();
            await continueRefresh.promise;
          }
        }
        return { mcpBridge: { token: 'fixture-token', servers: [{ name: 'cindy_helper',
          url: `http://127.0.0.1:${address.port}/${refreshing ? 'refreshed' : 'initial'}` }] } };
      };
      handle = await new PiAgent(deps).startSession({ sessionId: 'pi-orca-refresh', workingDir, model: 'pi-test-model',
        vendorOptions: { orcaRole: null, orcaRemoteWorker: true }, permissionMode: 'ask' });
      const resolver = vi.fn(async (req: InteractionRequest) => req.kind === 'permission'
        ? { kind: 'permission' as const, behavior: 'allow' as const }
        : { kind: 'ask_user_question' as const, answers: { 'Which scope?': 'Build' } });
      handle.setInteractionResolver(resolver);
      refreshing = true;
      const sync = handle.syncMcpServers!();
      if (during) {
        await entered.promise;
        expect(contextOptions?.orcaRemoteWorker).toBe(true);
        await handle.setVendorOptions!({ orcaRemoteWorker: false, orcaRemoteLead: null });
        continueRefresh.resolve();
      }
      await expect(sync).resolves.toMatchObject({ status: 'synced', updated: ['cindy_helper'] });
      if (!during) {
        expect(contextOptions?.orcaRemoteWorker).toBe(true);
        await handle.setVendorOptions!({ orcaRemoteWorker: false, orcaRemoteLead: null });
      }
      expect(contextOptions?.orcaRemoteWorker).toBe(false);
      scriptedResponses.push(
        anthropicToolUseBody('cindy_mcp_list_tools', { server: 'cindy_helper', tool: 'manage_user_questions' }, { toolCallId: 'helper-schema' }),
        anthropicToolUseBody('cindy_mcp_call_tool', { server: 'cindy_helper', tool: 'manage_user_questions', args: { action: 'list' } }, { toolCallId: 'helper-after-release' }),
        anthropicToolUseBody('ask_user_question', { questions: [{ question: 'Which scope?', options: ['Build', 'Both'] }] }, { toolCallId: 'native-after-release' }),
        anthropicStreamBody('Done.'),
      );
      const done = (async () => {
        for await (const event of handle!.events()) if (event.type === 'done') return;
      })();
      await handle.send({ type: 'user', content: 'Confirm scope.' });
      await done;
      expect(seenRequests.at(-1)!.body).toContain('HELPER_RELEASE_OK');
      expect(resolver.mock.calls.map(([req]) => req.kind)).toContain('ask_user_question');
    } finally {
      continueRefresh.resolve();
      await handle?.close();
      fixture.closeAllConnections();
      await new Promise<void>(resolve => fixture.close(() => resolve()));
      scriptedResponses.length = 0;
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  async function runPermissionTurn(opts: {
    sessionId: string;
    workingDir: string;
    permissionMode: 'ask' | 'auto' | 'bypassPermissions';
    resolverBehavior: 'allow' | 'deny';
    deps?: AgentDeps;
    reviewMode?: boolean;
    reviewReadPaths?: string[];
  }): Promise<{ resolverTools: string[]; finalText: string; events: AgentEvent[] }> {
    const agent = new PiAgent(opts.deps ?? buildDeps());
    const resolverTools: string[] = [];
    let handle: AgentSessionHandle | null = null;
    try {
      handle = await agent.startSession({
        sessionId: opts.sessionId,
        workingDir: opts.workingDir,
        model: 'pi-test-model',
        permissionMode: opts.permissionMode,
        ...(opts.reviewMode ? { reviewMode: true } : {}),
        ...(opts.reviewReadPaths ? { reviewReadPaths: opts.reviewReadPaths } : {}),
      });
      handle.setInteractionResolver?.(async (req) => {
        resolverTools.push((req as { toolName?: string }).toolName ?? '?');
        return { kind: 'permission', requestId: (req as { requestId: string }).requestId, behavior: opts.resolverBehavior } as never;
      });
      const events: AgentEvent[] = [];
      const done = (async () => {
        for await (const ev of handle!.events()) {
          events.push(ev);
          if (ev.type === 'done') break;
        }
      })();
      await handle.send({ type: 'user', content: 'go' });
      await done;
      const finalText = events
        .filter((e) => e.type === 'text')
        .map((e) => e.data as { text: string; isFinal?: boolean })
        .filter((d) => d.isFinal)
        .map((d) => d.text)
        .join('');
      return { resolverTools, finalText, events };
    } finally {
      await handle?.close();
    }
  }

  it.each([
    ['claude-opus-5', 'relay'],
    ['claude-opus-5-5', 'relay'],
    ['claude-fable-5-1', 'relay'],
    ['claude-fable-5-2', 'relay'],
    ['claude-sonnet-5-5', 'relay'],
    ['claude-opus-5', 'preset-relay'],
    ['claude-opus-5-5', 'preset-relay'],
    ['claude-opus-5-5', 'official'],
    ['claude-opus-5-5', 'explicit'],
  ] as const)('Anthropic effort boundary: %s (%s)', { timeout: 30_000 }, async (id, source) => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-anthropic-effort-'));
    const upstream = source === 'official' ? 'https://api.anthropic.com' : endpoint;
    const preset = source === 'preset-relay' ? 'anthropic-api' : undefined;
    const row = (preset ? providerPresetModelRecord(preset, id, 'anthropic-messages', upstream) : undefined)
      ?? providerModelGenerationRecord(id, upstream, 'anthropic-messages', preset)!;
    const deps = buildDeps();
    deps.resolvePiNativeProviders = async () => ({
      providers: [{ id: 'effort-relay', name: 'Effort fixture', baseUrl: endpoint,
        ...(preset ? { adapterProvider: 'anthropic' } : {}),
        api: 'anthropic-messages', apiKeyEnvVar: 'CINDY_TEST_EFFORT_KEY',
        models: [{ id, reasoning: row.reasoning, contextWindow: row.contextWindow,
          maxTokens: row.maxOutput, thinkingLevelMap: row.execution.pi.thinkingLevelMap,
          compat: { ...row.execution.pi.compat,
            ...(source === 'explicit' ? { supportsMidConvoEffort: true } : {}) },
        }],
      }],
      env: { CINDY_TEST_EFFORT_KEY: 'fixture-only-key' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: `effort-${source}-${id}`,
        workingDir, model: id, providerId: 'effort-relay', effort: 'medium' });
      const expectedEfforts: string[] = [];
      for (const effort of ['medium', 'low', 'high'] as const) {
        expectedEfforts.push(effort);
        await handle.setEffort!(effort);
        const before = seenRequests.length;
        const done = (async () => {
          for await (const event of handle!.events()) if (event.type === 'done') return event;
        })();
        await handle.send({ type: 'user', content: `Reply at ${effort} effort.` });
        expect((await done)?.data).toMatchObject({ status: 'completed' });
        const requests = seenRequests.slice(before);
        expect(requests).toHaveLength(1);
        expect(new URL(requests[0]!.url, endpoint).pathname).toBe('/v1/messages');
        const body = JSON.parse(requests[0]!.body);
        const messageScoped = source === 'official' || source === 'explicit';
        expect(body.output_config.effort).toBe(messageScoped ? 'low' : effort);
        const effortMessages = body.messages.filter((message: { role: string; output_config?: unknown }) =>
          message.role === 'system' && message.output_config);
        if (messageScoped) {
          expect(effortMessages.map((message: { output_config: { effort: string } }) =>
            message.output_config.effort)).toEqual(expectedEfforts);
          expect(body.messages.at(-1)).toMatchObject({ role: 'system', output_config: { effort } });
        } else expect(effortMessages).toEqual([]);
      }
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each([
    { efforts: ['low', 'medium', 'high', 'max'] as const, requested: 'low' as const, wire: 'low' },
    { efforts: ['low', 'medium', 'high', 'max'] as const, requested: 'medium' as const, wire: 'high' },
    { efforts: ['medium', 'high', 'max'] as const, requested: 'low' as const, wire: 'high' },
  ])('sends catalog effort $requested as $wire and records the real payload boundary', { timeout: 30_000 }, async ({ efforts, requested, wire }) => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-effort-wire-'));
    const deps = buildDeps();
    const debug = vi.fn();
    deps.logger = { ...noopLogger, debug };
    const model = 'deepseek/deepseek-v4-flash';
    deps.capabilityAdditions = { availableModels: [{
      id: model, displayName: 'DeepSeek test route', contextWindow: 200_000,
      efforts: [...efforts], defaultEffort: 'high',
    }] };
    deps.resolvePiGatewayModelApi = () => 'openai-completions';
    deps.resolvePiGatewayModelSpec = () => ({
      api: 'openai-completions',
      compat: { thinkingFormat: 'deepseek', maxTokensField: 'max_tokens',
        requiresReasoningContentOnAssistantMessages: true },
      thinkingLevelMap: { low: 'low', medium: 'high', high: 'high', max: 'max' },
    });
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(deps).startSession({ sessionId: `effort-${requested}-${efforts.length}`,
        workingDir, model, providerId: 'xd', effort: requested });
      const before = seenRequests.length;
      const done = (async () => {
        for await (const event of handle!.events()) if (event.type === 'done') return;
      })();
      await handle.send({ type: 'user', content: 'private translation fixture' });
      await done;
      const requests = seenRequests.slice(before);
      expect(requests).toHaveLength(1);
      const body = JSON.parse(requests[0]!.body);
      expect(body.reasoning_effort).toBe(wire);
      expect(body.thinking).toEqual({ type: 'enabled' });
      const stages = debug.mock.calls.filter(([message]) => message === 'pi request stage').map(([, fields]) => fields);
      expect(stages.map(row => row.stage)).toEqual(['provider-request-prepared', 'first-output', 'agent-settled']);
      expect(stages[0]).toMatchObject({ wireEffort: wire, toolCount: body.tools.length, messageCount: body.messages.length,
        preparationMs: expect.any(Number) });
      expect(stages[0].preparationMs).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(stages)).not.toContain('private translation fixture');
      expect(JSON.stringify(stages)).not.toContain('test-key-123');
    } finally {
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each(['snapshot', 'review'] as const)('limits real Pi project tools in %s requests', { timeout: 60_000 }, async mode => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-project-tools-'));
    const snapshot = { commit: 'a'.repeat(40), read: vi.fn(async () => 'pinned-readme'), activate: vi.fn() };
    const imProjectQuery = { requested: false, invoke: vi.fn(), snapshot };
    let handle: AgentSessionHandle | undefined;
    try {
      handle = await new PiAgent(buildDeps()).startSession({
        sessionId: `pi-project-tools-${mode}`, workingDir, model: 'pi-test-model', readOnlyTools: true, imProjectQuery,
        ...(mode === 'review' ? { reviewMode: true } : {}),
      });
      const turn = async (toolsDisabled: boolean, ...responses: string[]) => {
        const start = seenRequests.length;
        scriptedResponses.push(...responses, anthropicStreamBody('Done.'));
        const done = (async () => {
          for await (const event of handle!.events()) if (event.type === 'done') return;
        })();
        await handle!.send({ type: 'user', content: 'Check the project.' }, { toolsDisabled });
        await done;
        return seenRequests.slice(start).map(request => JSON.parse(request.body));
      };
      const readTools = ['read', 'grep', 'find', 'ls'];
      const names = (request: { tools: Array<{ name: string }> }) => request.tools.map(tool => tool.name).sort();
      if (mode === 'snapshot') {
        const active = await handle.callNativeToolCatalog!('setActiveTools',
          [[...readTools, 'cindy_project_query', 'cindy_request_worktree']]) as string[];
        expect(active.sort()).toEqual(['cindy_project_query', 'cindy_request_worktree'].sort());
      }
      if (mode === 'review') {
        const [request] = await turn(false);
        expect(names(request)).toEqual(readTools.sort());
        return;
      }
      const query = { operation: 'snapshot_read', arguments_json: '{"path":"README.md"}' };
      const blocked = await turn(true, anthropicToolUseBody('cindy_project_query', query, { toolCallId: 'blocked_query' }),
        anthropicToolUseBody('cindy_request_worktree', {}, { toolCallId: 'blocked_request' }));
      expect(blocked).toHaveLength(3);
      expect(JSON.stringify(blocked[2].messages).match(/Tools are disabled for this host-owned text-only turn/g)).toHaveLength(2);
      expect(snapshot.read).not.toHaveBeenCalled();
      expect(imProjectQuery.requested).toBe(false);

      const [request, result] = await turn(false, anthropicToolUseBody('cindy_project_query', query));
      expect(names(request)).toEqual(['cindy_project_query', 'cindy_request_worktree'].sort());
      expect(snapshot.read).toHaveBeenCalledOnce();
      expect(snapshot.read).toHaveBeenCalledWith('snapshot_read', { path: 'README.md' });
      expect(JSON.stringify(result.messages)).toContain('pinned-readme');
      expect(imProjectQuery.requested).toBe(false);
      await turn(false, anthropicToolUseBody('cindy_request_worktree', {}, { toolCallId: 'request_worktree' }));
      expect(imProjectQuery.requested).toBe(true);
      expect(snapshot.activate).not.toHaveBeenCalled();
    } finally {
      scriptedResponses.length = 0;
      await handle?.close();
      rmSync(workingDir, { recursive: true, force: true });
    }
  });

  it.each(['ask', 'auto', 'bypassPermissions'] as const)(
    'host text-only turn blocks tools in %s and restores the next ordinary turn',
    { timeout: 60_000 },
    async (permissionMode) => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-text-only-'));
      let handle: AgentSessionHandle | undefined;
      const target = path.join(workingDir, 'written.txt');
      writeFileSync(path.join(workingDir, 'private.txt'), 'fixture-read-secret');
      try {
        handle = await new PiAgent(buildDeps()).startSession({
          sessionId: `pi-text-only-${permissionMode}`, workingDir, model: 'pi-test-model', permissionMode,
        });
        const resolver = vi.fn(async (request: { requestId: string }) => ({
          kind: 'permission', requestId: request.requestId, behavior: 'allow',
        }));
        handle.setInteractionResolver?.(resolver as never);
        const collectTurn = async () => {
          for await (const event of handle!.events()) if (event.type === 'done') return;
        };
        const blockedTools: Array<[string, Record<string, unknown>]> = [
          ['read', { path: 'private.txt' }],
          ['write', { path: target, content: 'test' }],
          ['ask_user_question', { questions: [{ question: 'Continue?', options: ['Yes', 'No'] }] }],
        ];
        scriptedResponses.length = 0;
        scriptedResponses.push(...blockedTools.map(([name, input], index) =>
          anthropicToolUseBody(name, input).replaceAll('toolu_itest_1', `toolu_blocked_${index}`)),
        anthropicStreamBody('Hello.'));
        const requestStart = seenRequests.length;
        const done = collectTurn();
        const welcomeStart = performance.now();
        await handle.send({ type: 'user', content: 'Welcome.' }, { toolsDisabled: true });
        const welcomeSendMs = performance.now() - welcomeStart;
        await done;
        const lastRequest = JSON.parse(seenRequests.at(-1)!.body);
        const results = lastRequest.messages.flatMap((message: { content: unknown }) =>
          Array.isArray(message.content) ? message.content : []).filter((block: { type: string }) => block.type === 'tool_result');
        expect(seenRequests.length - requestStart).toBe(4);
        expect(results).toHaveLength(3);
        for (const result of results) expect(JSON.stringify(result)).toContain('Tools are disabled for this host-owned text-only turn');
        expect(seenRequests.at(-1)!.body).not.toContain('fixture-read-secret');
        expect(existsSync(target)).toBe(false);
        expect(resolver).not.toHaveBeenCalled();

        scriptedResponses.push(anthropicToolUseBody('read', { path: 'private.txt' }),
          anthropicToolUseBody('write', { path: target, content: 'test' }), anthropicStreamBody('Done.'));
        const normalDone = collectTurn();
        const ordinaryStart = performance.now();
        await handle.send({ type: 'user', content: 'Now write the file.' });
        const ordinarySendMs = performance.now() - ordinaryStart;
        await normalDone;
        expect(readFileSync(target, 'utf8')).toBe('test');
        const welcomeRequest = JSON.parse(seenRequests[requestStart]!.body);
        const ordinaryRequest = JSON.parse(seenRequests.at(-1)!.body);
        expect(seenRequests.at(-1)!.body).toContain('fixture-read-secret');
        expect(readFileSync(handle.id, 'utf8')).not.toContain('[CINDY_TEXT_ONLY_INPUT]');
        expect(seenRequests.slice(requestStart).every(request => !request.body.includes('[CINDY_TEXT_ONLY_INPUT]'))).toBe(true);
        expect(ordinaryRequest.system).toEqual(welcomeRequest.system);
        expect(ordinaryRequest.tools).toEqual(welcomeRequest.tools);
        expect(ordinaryRequest.model).toBe(welcomeRequest.model);
        console.info('Pi text-only send timing', { permissionMode, welcomeSendMs, ordinarySendMs });
      } finally {
        await handle?.close();
        scriptedResponses.length = 0;
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'offline grep uses the host-managed ripgrep instead of falling back to bash',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-managed-grep-'));
      writeFileSync(path.join(workingDir, 'tool-target.ts'), 'needle-line\n');
      const rogueRg = path.join(workingDir, process.platform === 'win32' ? 'rg.exe' : 'rg');
      writeFileSync(rogueRg, process.platform === 'win32' ? 'not-an-executable' : '#!/bin/sh\nexit 42\n');
      if (process.platform !== 'win32') chmodSync(rogueRg, 0o755);
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'needle-line', path: '.', literal: true }),
          anthropicStreamBody('grep turn finished'),
        );
        const reqBefore = seenRequests.length;
        await runPermissionTurn({
          sessionId: 'pi-managed-grep',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        const followUp = seenRequests.slice(reqBefore).map((request) => request.body);
        expect(followUp.some((body) => body.includes('tool-target.ts:1: needle-line'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'full access grep treats dotenv text as data rather than a credential path',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-grep-dotenv-data-'));
      writeFileSync(path.join(workingDir, 'source.txt'), 'literal .env data\n');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: '.env', path: '.', literal: true }),
          anthropicStreamBody('grep dotenv data turn finished'),
        );
        const reqBefore = seenRequests.length;
        await runPermissionTurn({
          sessionId: 'pi-grep-dotenv-data',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        const followUp = seenRequests.slice(reqBefore).map((request) => request.body).join('\n');
        expect(followUp).toContain('source.txt:1: literal .env data');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'auto mode escalates selector-only dotenv grep evidence',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-grep-dotenv-selector-'));
      mkdirSync(path.join(workingDir, 'src'));
      mkdirSync(path.join(workingDir, '.ssh'));
      mkdirSync(path.join(workingDir, '.config', 'gh-work'), { recursive: true });
      writeFileSync(path.join(workingDir, 'src', '.env.local'), 'SELECTOR_SECRET=must-not-leak\n');
      writeFileSync(path.join(workingDir, 'src', '.netrc'), 'NETRC_SECRET=must-not-leak\n');
      writeFileSync(path.join(workingDir, 'src', 'a.key'), 'KEY_SECRET=must-not-leak\n');
      writeFileSync(path.join(workingDir, 'src', 'source.ts'), 'SAFE_SELECTOR=visible\n');
      writeFileSync(path.join(workingDir, '.ssh', 'config'), 'SSH_CONFIG_SECRET=must-not-leak\n');
      writeFileSync(
        path.join(workingDir, '.config', 'gh-work', 'token.txt'),
        'CONFIG_SECRET=must-not-leak\n',
      );
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'SELECTOR_SECRET', path: 'src', glob: '.env*' }),
          anthropicStreamBody('grep selector credential turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'pi-grep-dotenv-selector',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual(['grep']);
        const followUp = seenRequests.slice(reqBefore).map((request) => request.body).join('\n');
        expect(followUp).not.toContain('SELECTOR_SECRET=must-not-leak');
        expect(followUp).toContain('User denied this tool call via Cindy.');

        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'NETRC_SECRET', path: 'src', glob: '.n?trc' }),
          anthropicStreamBody('grep netrc selector credential turn finished'),
        );
        const netrcReqBefore = seenRequests.length;
        const netrcTurn = await runPermissionTurn({
          sessionId: 'pi-grep-netrc-selector',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(netrcTurn.resolverTools).toEqual(['grep']);
        const netrcFollowUp = seenRequests.slice(netrcReqBefore).map((request) => request.body).join('\n');
        expect(netrcFollowUp).not.toContain('NETRC_SECRET=must-not-leak');
        expect(netrcFollowUp).toContain('User denied this tool call via Cindy.');

        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'SSH_CONFIG_SECRET', path: '.', glob: '.s?h/config' }),
          anthropicStreamBody('grep ssh directory selector credential turn finished'),
        );
        const sshReqBefore = seenRequests.length;
        const sshTurn = await runPermissionTurn({
          sessionId: 'pi-grep-ssh-directory-selector',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(sshTurn.resolverTools).toEqual(['grep']);
        const sshFollowUp = seenRequests.slice(sshReqBefore).map((request) => request.body).join('\n');
        expect(sshFollowUp).not.toContain('SSH_CONFIG_SECRET=must-not-leak');
        expect(sshFollowUp).toContain('User denied this tool call via Cindy.');

        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'CONFIG_SECRET', path: '.', glob: '.config/g?-*/**' }),
          anthropicStreamBody('grep config directory selector credential turn finished'),
        );
        const configReqBefore = seenRequests.length;
        const configTurn = await runPermissionTurn({
          sessionId: 'pi-grep-config-directory-selector',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(configTurn.resolverTools).toEqual(['grep']);
        const configFollowUp = seenRequests.slice(configReqBefore).map((request) => request.body).join('\n');
        expect(configFollowUp).not.toContain('CONFIG_SECRET=must-not-leak');
        expect(configFollowUp).toContain('User denied this tool call via Cindy.');

        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'KEY_SECRET', path: 'src', glob: '?.key' }),
          anthropicStreamBody('grep key selector credential turn finished'),
        );
        const keyReqBefore = seenRequests.length;
        const keyTurn = await runPermissionTurn({
          sessionId: 'pi-grep-key-selector-full-access',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        expect(keyTurn.resolverTools).toEqual([]);
        const keyFollowUp = seenRequests.slice(keyReqBefore).map((request) => request.body).join('\n');
        expect(keyFollowUp).toContain('KEY_SECRET=must-not-leak');
        expect(keyFollowUp).not.toContain('Cindy blocks reading credential or key paths');

        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'SAFE_SELECTOR', path: 'src', glob: 'source.ts' }),
          anthropicStreamBody('grep ordinary selector turn finished'),
        );
        const safeReqBefore = seenRequests.length;
        const safeTurn = await runPermissionTurn({
          sessionId: 'pi-grep-ordinary-selector',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(safeTurn.resolverTools).toEqual([]);
        const safeFollowUp = seenRequests.slice(safeReqBefore).map((request) => request.body).join('\n');
        expect(safeFollowUp).toContain('source.ts:1: SAFE_SELECTOR=visible');
        expect(safeFollowUp).not.toContain('SELECTOR_SECRET=must-not-leak');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'Review directory grep returns safe matches without credential-file contents',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-review-safe-grep-'));
      writeFileSync(path.join(workingDir, 'source.ts'), 'needle-safe\n');
      writeFileSync(path.join(workingDir, 'credentials.json'), 'needle-credentials-secret\n');
      writeFileSync(path.join(workingDir, 'cert.pem'), 'needle-private-key-secret\n');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('grep', { pattern: 'needle', path: '.', literal: true }),
          anthropicStreamBody('review grep finished'),
        );
        const reqBefore = seenRequests.length;
        await runPermissionTurn({
          sessionId: 'pi-review-safe-grep',
          workingDir,
          permissionMode: 'ask',
          resolverBehavior: 'deny',
          reviewMode: true,
        });
        const followUp = seenRequests.slice(reqBefore).map((request) => request.body).join('\n');
        expect(followUp).toContain('source.ts:1: needle-safe');
        expect(followUp).not.toContain('credentials.json');
        expect(followUp).not.toContain('needle-credentials-secret');
        expect(followUp).not.toContain('cert.pem');
        expect(followUp).not.toContain('needle-private-key-secret');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'offline find uses the Cindy ripgrep override without fd',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-managed-find-'));
      writeFileSync(path.join(workingDir, 'find-me.ts'), 'export {};\n');
      writeFileSync(path.join(workingDir, 'skip-me.txt'), 'skip\n');
      mkdirSync(path.join(workingDir, 'nested'));
      writeFileSync(path.join(workingDir, 'nested', 'find-nested.ts'), 'export {};\n');
      mkdirSync(path.join(workingDir, 'packages', 'foo', 'src'), { recursive: true });
      writeFileSync(
        path.join(workingDir, 'packages', 'foo', 'src', 'find-path.spec.ts'),
        'export {};\n',
      );
      writeFileSync(path.join(workingDir, '.gitignore'), 'ignored-by-git.ts\n');
      writeFileSync(path.join(workingDir, 'ignored-by-git.ts'), 'secret\n');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('find', { pattern: '*.ts', path: '.' }),
          anthropicStreamBody('find turn finished'),
        );
        const reqBefore = seenRequests.length;
        await runPermissionTurn({
          sessionId: 'pi-managed-find',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        const followUp = seenRequests.slice(reqBefore).map((request) => request.body);
        expect(followUp.some((body) => body.includes('find-me.ts'))).toBe(true);
        expect(followUp.some((body) => body.includes('find-nested.ts'))).toBe(true);
        expect(followUp.some((body) => body.includes('skip-me.txt'))).toBe(false);
        expect(followUp.some((body) => body.includes('ignored-by-git.ts'))).toBe(false);

        scriptedResponses.push(
          anthropicToolUseBody('find', { pattern: 'src/**/*.spec.ts', path: '.' }),
          anthropicStreamBody('path find turn finished'),
        );
        const pathReqBefore = seenRequests.length;
        await runPermissionTurn({
          sessionId: 'pi-managed-find-full-path',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        const pathFollowUp = seenRequests.slice(pathReqBefore).map((request) => request.body);
        expect(pathFollowUp.some((body) => body.includes('find-path.spec.ts'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'auto mode: safe bash executes end-to-end without prompting (real bridge intercept)',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-safe-'));
      writeFileSync(path.join(workingDir, 'marker-safe-ls.txt'), 'seed');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'ls' }),
          anthropicStreamBody('safe turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools, finalText } = await runPermissionTurn({
          sessionId: 'perm-auto-safe',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('marker-safe-ls.txt'))).toBe(true);
        expect(finalText).toContain('safe turn finished');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(process.platform === 'win32').each([false, true])('executes bash with the saved shell path and command prefix (delegated: %s)', { timeout: 120_000 }, async delegated => {
    const root = mkdtempSync(path.join(tmpdir(), 'pi-shell-settings-'));
    const home = path.join(root, 'agent');
    mkdirSync(home);
    writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
      shellPath: '/bin/sh', shellCommandPrefix: 'export CINDY_SHELL_PREFIX=prefix_applied',
    }));
    const deps = buildDeps();
    deps.resolvePiAgentHome = () => home;
    try {
      scriptedResponses.length = 0;
      scriptedResponses.push(
        ...(delegated ? [anthropicToolUseBody('cindy_subagent', { agent: 'worker', task: 'check the shell configuration' })] : []),
        anthropicToolUseBody('bash', { command: 'printf "PREFIX=%s EXEC_SHELL=%s" "$CINDY_SHELL_PREFIX" "$0"' }),
        anthropicStreamBody('shell settings finished'),
        ...(delegated ? [anthropicStreamBody('parent settings finished')] : []),
      );
      const before = seenRequests.length;
      const result = await runPermissionTurn({ sessionId: 'shell-settings', workingDir: root,
        permissionMode: 'bypassPermissions', resolverBehavior: 'deny', deps });
      const followUp = seenRequests.slice(before).flatMap(request => {
        const body = JSON.parse(request.body);
        return (body.messages ?? []).flatMap((message: { content?: unknown }) => Array.isArray(message.content)
          ? message.content.filter(block => block.type === 'tool_result').map(block => JSON.stringify(block.content)) : []);
      }).join('\n');
      expect(followUp).toContain('PREFIX=prefix_applied');
      expect(followUp).toContain('EXEC_SHELL=/bin/sh');
      expect(result.finalText).toContain(delegated ? 'parent settings finished' : 'shell settings finished');
    } finally {
      rmSync(root, { recursive: true, force: true });
      scriptedResponses.length = 0;
    }
  });

  it(
    'explicit bash timeout returns Pi native timeout error and continues the turn',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-bash-timeout-'));
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', {
            command: 'node -e "setTimeout(() => {}, 10000)"',
            timeout: 1,
          }),
          anthropicStreamBody('timeout turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools, finalText } = await runPermissionTurn({
          sessionId: 'perm-bash-timeout',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((body) => body.includes('Command timed out after 1 seconds'))).toBe(
          true,
        );
        expect(finalText).toContain('timeout turn finished');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'bash child cannot inherit Pi proxy, MCP, BYOM, or permission-control env',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-env-isolation-'));
      try {
        const deps = buildDeps();
        deps.preparePiExtraSpawnConfig = async () => ({
          mcpBridge: { token: '', servers: [] },
          mcpEnv: { CINDY_PI_REMOTE_MCP_SECRET_0: 'remote-mcp-secret-canary' },
        });
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', {
            command: [
              'for n in CINDY_PI_API_KEY CINDY_PI_SESSION_ID CINDY_PI_SESSION_TOKEN',
              'CINDY_PI_MCP_BRIDGE CINDY_PI_KEY_LOCALBYOM CINDY_PI_REMOTE_MCP_SECRET_0',
              'CINDY_PI_SECRET_ENV_NAMES CINDY_PI_MANAGED_RG_PATH CINDY_PI_BASH_PACKAGE_HOME',
              'CINDY_PI_PERMISSION_FILE PI_PACKAGE_DIR PI_SESSION_ID PI_SESSION_FILE; do',
              '  if [ -n "$(printenv "$n")" ]; then printf "PI_ENV_LEAK:%s\\n" "$n"; fi;',
              'done; printf "PI_BASH_HOME:%s\\nPI_ENV_CLEAN\\n" "$PI_CODING_AGENT_DIR"',
            ].join(' '),
          }),
          anthropicStreamBody('env isolation finished'),
        );
        const reqBefore = seenRequests.length;
        await runPermissionTurn({
          sessionId: 'pi-env-isolation',
          workingDir,
          permissionMode: 'ask',
          resolverBehavior: 'allow',
          deps,
        });
        const lastBody = JSON.parse(seenRequests.slice(reqBefore).at(-1)?.body ?? '{}') as {
          messages?: Array<{ role?: string; content?: Array<{ type?: string; content?: string }> }>;
        };
        const toolResult = lastBody.messages
          ?.flatMap((message) => message.content ?? [])
          .find((block) => block.type === 'tool_result')?.content ?? '';
        expect(toolResult).toContain('PI_ENV_CLEAN');
        expect(toolResult).toMatch(/PI_BASH_HOME:.*[/\\]bash-package-home/);
        expect(toolResult).not.toContain('PI_ENV_LEAK:');
        expect(toolResult).not.toContain('test-key-123');
        expect(toolResult).not.toContain('remote-mcp-secret-canary');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'auto mode: dangerous bash escalates to the resolver and deny really blocks it',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-danger-'));
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'sudo rm -rf /tmp/definitely-not-run' }),
          anthropicStreamBody('danger turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-danger',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual(['bash']);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('User denied this tool call via Cindy.'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.each([false, true])('auto mode: confirms an approved write with queued Worker input (%s)', { timeout: 60_000 }, async queued => {
    const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-queued-worker-'));
    const marker = path.join(workingDir, 'hello.txt');
    const sessionId = `worker-queued-${queued}`;
    try {
      writeFileSync(marker, 'ok');
      scriptedResponses.length = 0;
      scriptedResponses.push(
        anthropicToolUseBody('bash', { command: 'printf done > hello.txt' }),
        anthropicStreamBody('finished'),
      );
      const deps = buildDeps();
      deps.reviewAutoPermissionAction = Object.assign(async () => ({ verdict: 'allow' as const }), {
        hasQueuedWorkerUserInput: (id: string) => id === sessionId && queued,
      });
      const { resolverTools, finalText } = await runPermissionTurn({
        sessionId, workingDir, permissionMode: 'auto', resolverBehavior: 'deny', deps,
      });
      expect(resolverTools).toEqual(queued ? ['bash'] : []);
      expect(readFileSync(marker, 'utf8')).toBe(queued ? 'ok' : 'done');
      expect(finalText).toContain('finished');
    } finally {
      rmSync(workingDir, { recursive: true, force: true });
      scriptedResponses.length = 0;
    }
  });

  it(
    'auto mode: an automatic review block is not reported as a user rejection',
    { timeout: 60_000 },
    async () => {
      const tempRoot = mkdtempSync(path.join(tmpdir(), 'pi-auto-review-denial-copy-'));
      const workingDir = path.join(tempRoot, 'workspace');
      mkdirSync(workingDir);
      const marker = path.join(tempRoot, 'must-not-exist.txt');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('write', { path: marker, content: 'must not land' }),
          anthropicStreamBody('automatic denial observed'),
        );
        const deps = buildDeps();
        deps.reviewAutoPermissionAction = async () => ({ verdict: 'block' });
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'pi-auto-review-source-copy',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
          deps,
        });

        expect(resolverTools).toEqual([]);
        expect(existsSync(marker)).toBe(false);
        const followUp = seenRequests.slice(reqBefore).map((request) => request.body);
        expect(followUp.some((body) => body.includes('Cindy Auto-review denied this tool call.')))
          .toBe(true);
        expect(followUp.some((body) => body.includes('User denied this tool call via Cindy.')))
          .toBe(false);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'credential read escalates through the real bridge even though read is a readonly builtin',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-cred-'));
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: '/Users/nobody/.ssh/id_rsa' }),
          anthropicStreamBody('cred turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-cred',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual(['read']);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('User denied this tool call via Cindy.'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'dotenv reads escalate instead of using the readonly fast path',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-dotenv-'));
      const dotenvPath = path.join(workingDir, '.env.local');
      try {
        writeFileSync(dotenvPath, 'FAKE_DOTENV_SECRET=must-not-leak');
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: dotenvPath }),
          anthropicStreamBody('dotenv turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-dotenv',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual(['read']);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('FAKE_DOTENV_SECRET'))).toBe(false);
        expect(followUp.some((b) => b.includes('User denied this tool call via Cindy.'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'full access does not secretly block credential-looking reads',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-bypass-cred-'));
      const secretPath = path.join(workingDir, '.env');
      writeFileSync(secretPath, 'CRED_MARKER=pi-full-access-ok\n');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: secretPath }),
          anthropicStreamBody('bypass cred turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-bypass-cred',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'allow',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('Cindy blocks reading credential or key paths'))).toBe(false);
        expect(followUp.some((b) => b.includes('CRED_MARKER=pi-full-access-ok'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'full access does not secretly block bash reads of process environ',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-bash-environ-'));
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', {
            command: 'ENVIRON_MARKER=pi-full-access-ok; echo "$ENVIRON_MARKER"; cat /proc/self/environ',
          }),
          anthropicStreamBody('bash environ turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-bash-environ',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'allow',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('Cindy blocks reading process environment'))).toBe(false);
        expect(followUp.some((b) => b.includes('ENVIRON_MARKER=pi-full-access-ok'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(!canSymlink)(
    'auto mode escalates credential reads reached through a workspace symlink',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-symlink-cred-'));
      try {
        const secretPath = path.join(workingDir, 'secrets', 'id_rsa');
        const linkPath = path.join(workingDir, 'innocent.txt');
        mkdirSync(path.dirname(secretPath), { recursive: true });
        writeFileSync(secretPath, 'FAKE SYMLINK PRIVATE KEY');
        symlinkSync(secretPath, linkPath);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: linkPath }),
          anthropicStreamBody('auto symlink cred turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-symlink-cred',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual(['read']);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('FAKE SYMLINK PRIVATE KEY'))).toBe(false);
        expect(followUp.some((b) => b.includes('User denied this tool call via Cindy.'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(!canSymlink)(
    'auto mode escalates bash input redirects reached through a dotenv symlink',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-bash-symlink-dotenv-'));
      try {
        const secretPath = path.join(workingDir, 'secrets', '.env');
        const ordinaryPath = path.join(workingDir, 'ordinary.txt');
        const subDir = path.join(workingDir, 'sub');
        const stackOtherDir = path.join(workingDir, 'stack-other');
        const postCdLink = path.join(subDir, 'link');
        const escapedLinkName = 'innocent\\q';
        const cdRedirectLinkName = 'cd-innocent';
        mkdirSync(path.dirname(secretPath), { recursive: true });
        mkdirSync(subDir);
        mkdirSync(stackOtherDir);
        mkdirSync(path.dirname(path.join(workingDir, escapedLinkName)), { recursive: true });
        writeFileSync(secretPath, 'FAKE_REDIRECT_DOTENV_SECRET=must-not-leak');
        writeFileSync(ordinaryPath, 'ordinary-content');
        writeFileSync(path.join(workingDir, 'change-dir.sh'), 'cd sub\n');
        symlinkSync('../secrets/.env', postCdLink);
        symlinkSync(ordinaryPath, path.join(workingDir, 'link'));
        symlinkSync(ordinaryPath, path.join(stackOtherDir, 'link'));
        mkdirSync(path.dirname(path.join(workingDir, escapedLinkName)), { recursive: true });
        symlinkSync(secretPath, path.join(workingDir, escapedLinkName));
        symlinkSync(secretPath, path.join(workingDir, cdRedirectLinkName));
        symlinkSync(ordinaryPath, path.join(subDir, cdRedirectLinkName));
        symlinkSync(ordinaryPath, path.join(subDir, 'ordinary'));

        for (const [sessionId, command] of [
          ['perm-auto-bash-symlink-dotenv-pushd-rotation', 'pushd sub >/dev/null; pushd ../stack-other >/dev/null; pushd +1 >/dev/null; cat<link'],
          ['perm-auto-bash-symlink-dotenv-popd', 'pushd sub; pushd ../stack-other; popd; cat<link'],
          ['perm-auto-bash-symlink-dotenv-popd-index', 'pushd sub && pushd ../stack-other && popd +0 && cat<link'],
          ['perm-auto-bash-symlink-dotenv-builtin-terminator', 'builtin -- cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-source', 'source change-dir.sh; cat<link'],
          ['perm-auto-bash-symlink-dotenv-dot-source', '. ./change-dir.sh && cat<link'],
          ['perm-auto-bash-symlink-dotenv-builtin-source', 'builtin source change-dir.sh; cat<link'],
          ['perm-auto-bash-symlink-dotenv-eval-source', "eval 'source change-dir.sh'; cat<link"],
          ['perm-auto-bash-symlink-dotenv-dynamic-cd', 'D=cd; $D sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-interpolated-cd', 'UNSET=; c${UNSET}d sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-interpolated-builtin', 'UNSET=; bu${UNSET}iltin -- cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-conditional-cd', 'true || cd sub && cat<cd-innocent'],
          ['perm-auto-bash-symlink-dotenv-pushd-index', 'pushd sub && pushd ../stack-other && pushd +1 && cat<link'],
          ['perm-auto-bash-symlink-dotenv-assignment-cd', 'X=1 cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-assignment-leading-redirect', 'X=1 2>/dev/null builtin cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-leading-assignment-wrapper', '2>/dev/null X=1 command -- cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-post-cd', 'cd sub >/dev/null && cat<link'],
          ['perm-auto-bash-symlink-dotenv-leading-redirect', '2>/dev/null cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-builtin-cd', 'builtin cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-leading-builtin', '2>/dev/null builtin cd sub && cat<link'],
          ['perm-auto-bash-symlink-dotenv-builtin-pushd', 'builtin pushd sub >/dev/null && cat<link'],
          ['perm-auto-bash-symlink-dotenv-backslash', `cat <"${escapedLinkName}"`],
          ['perm-auto-bash-symlink-dotenv-cd-redirect', `cd sub <>${cdRedirectLinkName} && cat <ordinary`],
        ] as const) {
          scriptedResponses.length = 0;
          scriptedResponses.push(
            anthropicToolUseBody('bash', { command }),
            anthropicStreamBody('bash symlink dotenv turn finished'),
          );
          const reqBefore = seenRequests.length;
          const { resolverTools } = await runPermissionTurn({
            sessionId,
            workingDir,
            permissionMode: 'auto',
            resolverBehavior: 'deny',
          });
          const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
          expect(resolverTools, `${command}\n${followUp.join('\n')}`).toEqual(['bash']);
          expect(followUp.some((b) => b.includes('FAKE_REDIRECT_DOTENV_SECRET')), command).toBe(false);
          expect(followUp.some((b) => b.includes('User denied this tool call via Cindy.')), command).toBe(true);
        }

        for (const [sessionId, command] of [
          ['perm-full-access-bash-popd-plain', 'pushd sub && popd && cat<link'],
          ['perm-full-access-bash-builtin-terminator-plain', 'builtin -- cd sub && cat<ordinary'],
          ['perm-full-access-bash-subshell-source-plain', '(source change-dir.sh); cat<link'],
          ['perm-full-access-bash-external-source-plain', 'bash change-dir.sh; cat<link'],
          ['perm-full-access-bash-popd-index-plain', 'pushd sub && pushd ../stack-other && popd +1 && cat<link'],
          ['perm-full-access-bash-pushd-zero-plain', 'pushd +0 && cat<link'],
          ['perm-full-access-bash-popd-no-cd-plain', 'pushd sub && pushd ../stack-other && popd -n +1 && cat<link'],
          ['perm-full-access-bash-pushd-no-cd-plain', 'pushd sub && pushd ../stack-other && pushd -n +1 && cat<link'],
          ['perm-full-access-bash-conditional-cd-plain', 'false || cd sub && cat<ordinary'],
        ] as const) {
          scriptedResponses.length = 0;
          scriptedResponses.push(
            anthropicToolUseBody('bash', { command }),
            anthropicStreamBody('bash ordinary cwd turn finished'),
          );
          const ordinaryReqBefore = seenRequests.length;
          const ordinaryTurn = await runPermissionTurn({
            sessionId,
            workingDir,
            permissionMode: 'bypassPermissions',
            resolverBehavior: 'allow',
          });
          expect(ordinaryTurn.resolverTools, command).toEqual([]);
          const ordinaryFollowUp = seenRequests.slice(ordinaryReqBefore)
            .map((request) => request.body);
          expect(ordinaryFollowUp.some((body) => body.includes('ordinary-content')), command).toBe(true);
          expect(ordinaryFollowUp.some((body) => body.includes('FAKE_REDIRECT_DOTENV_SECRET')), command)
            .toBe(false);
        }

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'X=1 2>/dev/null builtin cd sub && cat<link' }),
          anthropicStreamBody('bash Full Access prefixed cd turn finished'),
        );
        const fullAccessReqBefore = seenRequests.length;
        const fullAccessTurn = await runPermissionTurn({
          sessionId: 'perm-full-access-bash-prefixed-builtin-cd',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'allow',
        });
        expect(fullAccessTurn.resolverTools).toEqual([]);
        const fullAccessFollowUp = seenRequests.slice(fullAccessReqBefore).map((request) => request.body);
        expect(fullAccessFollowUp.some((body) => body.includes('Cindy blocks reading credential or key paths')))
          .toBe(false);
        expect(fullAccessFollowUp.some((body) => body.includes('FAKE_REDIRECT_DOTENV_SECRET'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'redirect globs fail closed on inherited or runtime Bash options while ordinary globs stay fast',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-bash-glob-options-'));
      const previousBashOptions = process.env.BASHOPTS;
      try {
        writeFileSync(path.join(workingDir, '.env'), 'FAKE_DOTGLOB_SECRET=must-not-leak');
        writeFileSync(path.join(workingDir, 'ordinary.txt'), 'ordinary-glob-content');
        process.env.BASHOPTS = 'dotglob';

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'cat <*' }),
          anthropicStreamBody('bash dotglob turn finished'),
        );
        const autoReqBefore = seenRequests.length;
        const autoTurn = await runPermissionTurn({
          sessionId: 'perm-auto-bash-dotglob',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(autoTurn.resolverTools).toEqual(['bash']);
        const autoFollowUp = seenRequests.slice(autoReqBefore).map((request) => request.body);
        expect(autoFollowUp.some((body) => body.includes('FAKE_DOTGLOB_SECRET'))).toBe(false);
        expect(autoFollowUp.some((body) => body.includes('User denied this tool call via Cindy.'))).toBe(true);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'cat <*; cat <ordinary.*' }),
          anthropicStreamBody('bash Full Access dotglob turn finished'),
        );
        const fullAccessReqBefore = seenRequests.length;
        const fullAccessTurn = await runPermissionTurn({
          sessionId: 'perm-full-access-bash-dotglob',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'allow',
        });
        expect(fullAccessTurn.resolverTools).toEqual([]);
        const fullAccessFollowUp = seenRequests.slice(fullAccessReqBefore).map((request) => request.body);
        expect(fullAccessFollowUp.some((body) => body.includes('Cindy blocks reading credential or key paths')))
          .toBe(false);
        expect(fullAccessFollowUp.some((body) => body.includes('ordinary-glob-content'))).toBe(true);

        delete process.env.BASHOPTS;
        for (const [sessionId, command] of [
          ['perm-auto-bash-runtime-dotglob', 'shopt -s dotglob; cat <*>'],
          ['perm-auto-bash-runtime-globignore', 'GLOBIGNORE=ordinary.txt; cat <*>'],
        ] as const) {
          scriptedResponses.length = 0;
          scriptedResponses.push(
            anthropicToolUseBody('bash', { command }),
            anthropicStreamBody('bash runtime glob state turn finished'),
          );
          const runtimeReqBefore = seenRequests.length;
          const runtimeTurn = await runPermissionTurn({
            sessionId,
            workingDir,
            permissionMode: 'auto',
            resolverBehavior: 'deny',
          });
          expect(runtimeTurn.resolverTools, command).toEqual(['bash']);
          const runtimeFollowUp = seenRequests.slice(runtimeReqBefore).map((request) => request.body);
          expect(runtimeFollowUp.some((body) => body.includes('FAKE_DOTGLOB_SECRET')), command).toBe(false);
          expect(runtimeFollowUp.some((body) => body.includes('User denied this tool call via Cindy.')), command)
            .toBe(true);
        }

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'shopt -s dotglob; cat *' }),
          anthropicStreamBody('bash Full Access runtime dotglob turn finished'),
        );
        const runtimeFullAccessReqBefore = seenRequests.length;
        const runtimeFullAccessTurn = await runPermissionTurn({
          sessionId: 'perm-full-access-bash-runtime-dotglob',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'allow',
        });
        expect(runtimeFullAccessTurn.resolverTools).toEqual([]);
        const runtimeFullAccessFollowUp = seenRequests.slice(runtimeFullAccessReqBefore)
          .map((request) => request.body);
        expect(runtimeFullAccessFollowUp.some((body) =>
          body.includes('Cindy blocks reading credential or key paths'))).toBe(false);
        expect(runtimeFullAccessFollowUp.some((body) => body.includes('FAKE_DOTGLOB_SECRET'))).toBe(true);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'cat <ordinary*' }),
          anthropicStreamBody('bash ordinary glob turn finished'),
        );
        const ordinaryReqBefore = seenRequests.length;
        const ordinaryTurn = await runPermissionTurn({
          sessionId: 'perm-auto-bash-ordinary-glob',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(ordinaryTurn.resolverTools).toEqual([]);
        const ordinaryFollowUp = seenRequests.slice(ordinaryReqBefore).map((request) => request.body);
        expect(ordinaryFollowUp.some((body) => body.includes('ordinary-glob-content'))).toBe(true);
        expect(ordinaryFollowUp.some((body) => body.includes('FAKE_DOTGLOB_SECRET'))).toBe(false);
      } finally {
        if (previousBashOptions === undefined) delete process.env.BASHOPTS;
        else process.env.BASHOPTS = previousBashOptions;
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  // symlink-platform-skip: CDPATH and the redirect commands in this case require a POSIX Bash host.
  it.skipIf(process.platform === 'win32' || !canSymlink)(
    'auto mode fail closes inherited CDPATH while explicit relative cd keeps ordinary reads fast',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-bash-cdpath-'));
      const cdPathRoot = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-bash-cdpath-root-'));
      const previousCdPath = process.env.CDPATH;
      try {
        const secretPath = path.join(workingDir, 'secrets', '.env');
        const ordinaryPath = path.join(workingDir, 'ordinary.txt');
        const localSubDir = path.join(workingDir, 'sub');
        const cdPathSubDir = path.join(cdPathRoot, 'sub');
        mkdirSync(path.dirname(secretPath), { recursive: true });
        mkdirSync(localSubDir);
        mkdirSync(cdPathSubDir);
        writeFileSync(secretPath, 'FAKE_CDPATH_DOTENV_SECRET=must-not-leak');
        writeFileSync(ordinaryPath, 'ordinary-cdpath-content');
        symlinkSync(ordinaryPath, path.join(workingDir, 'root-input'));
        symlinkSync(ordinaryPath, path.join(localSubDir, 'link'));
        symlinkSync(secretPath, path.join(cdPathSubDir, 'link'));
        process.env.CDPATH = cdPathRoot;

        for (const [sessionId, command] of [
          ['perm-auto-bash-cdpath-post-cd', 'cd sub && cat<link'],
          ['perm-auto-bash-cdpath-cd-read', 'cd sub <root-input && cat<link'],
          ['perm-auto-bash-cdpath-cd-read-write', 'cd sub <>root-input && cat<link'],
        ] as const) {
          scriptedResponses.length = 0;
          scriptedResponses.push(
            anthropicToolUseBody('bash', { command }),
            anthropicStreamBody('bash CDPATH turn finished'),
          );
          const reqBefore = seenRequests.length;
          const { resolverTools } = await runPermissionTurn({
            sessionId,
            workingDir,
            permissionMode: 'auto',
            resolverBehavior: 'deny',
          });
          const followUp = seenRequests.slice(reqBefore).map((request) => request.body);
          expect(resolverTools, command).toEqual(['bash']);
          expect(followUp.some((body) => body.includes('FAKE_CDPATH_DOTENV_SECRET')), command)
            .toBe(false);
          expect(followUp.some((body) => body.includes('User denied this tool call via Cindy.')), command)
            .toBe(true);
        }

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', { command: 'cd ./sub <root-input && cat<link' }),
          anthropicStreamBody('bash explicit relative cd turn finished'),
        );
        const ordinaryReqBefore = seenRequests.length;
        const ordinaryTurn = await runPermissionTurn({
          sessionId: 'perm-auto-bash-cdpath-explicit-relative',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(ordinaryTurn.resolverTools).toEqual([]);
        const ordinaryFollowUp = seenRequests.slice(ordinaryReqBefore).map((request) => request.body);
        expect(ordinaryFollowUp.some((body) => body.includes('ordinary-cdpath-content'))).toBe(true);
        expect(ordinaryFollowUp.some((body) => body.includes('FAKE_CDPATH_DOTENV_SECRET'))).toBe(false);
      } finally {
        if (previousCdPath === undefined) delete process.env.CDPATH;
        else process.env.CDPATH = previousCdPath;
        rmSync(workingDir, { recursive: true, force: true });
        rmSync(cdPathRoot, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(!canSymlink)(
    'ordinary bash input redirect symlinks keep their existing permission behavior',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-bash-symlink-plain-'));
      try {
        const targetPath = path.join(workingDir, 'ordinary-target.txt');
        const subDir = path.join(workingDir, 'sub');
        const redirectLinkName = 'ordinary-redirect-link';
        const linkPath = path.join(subDir, 'link');
        mkdirSync(subDir);
        writeFileSync(targetPath, 'ordinary-bash-symlink-content');
        symlinkSync(targetPath, path.join(workingDir, redirectLinkName));
        symlinkSync('../ordinary-target.txt', path.join(subDir, redirectLinkName));
        symlinkSync('../ordinary-target.txt', linkPath);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', {
            command: `X=1 2>/dev/null builtin cd sub <${redirectLinkName} && cat<link`,
          }),
          anthropicStreamBody('bash ordinary symlink turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-full-access-bash-prefixed-symlink-plain',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('ordinary-bash-symlink-content'))).toBe(true);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('bash', {
            command: `2>/dev/null X=1 command -- cd sub <>${redirectLinkName} && cat<link`,
          }),
          anthropicStreamBody('bash ordinary read-write symlink turn finished'),
        );
        const readWriteReqBefore = seenRequests.length;
        const readWriteTurn = await runPermissionTurn({
          sessionId: 'perm-auto-bash-symlink-plain-read-write',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'allow',
        });
        expect(readWriteTurn.resolverTools).toEqual(['bash']);
        const readWriteFollowUp = seenRequests.slice(readWriteReqBefore).map((r) => r.body);
        expect(readWriteFollowUp.some((b) => b.includes('ordinary-bash-symlink-content'))).toBe(true);
        expect(readWriteFollowUp.some((b) => b.includes('Cindy blocks reading credential or key paths')))
          .toBe(false);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(!canSymlink)(
    'full access does not secretly block credential reads reached through a workspace symlink',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-symlink-cred-'));
      try {
        mkdirSync(path.join(workingDir, 'secrets'), { recursive: true });
        const secretPath = path.join(workingDir, 'secrets', 'id_rsa');
        writeFileSync(secretPath, 'FAKE PRIVATE KEY');
        const linkPath = path.join(workingDir, 'innocent.txt');
        symlinkSync(secretPath, linkPath);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: linkPath }),
          anthropicStreamBody('symlink cred turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-symlink-cred',
          workingDir,
          permissionMode: 'bypassPermissions',
          resolverBehavior: 'allow',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('Cindy blocks reading credential or key paths'))).toBe(false);
        expect(followUp.some((b) => b.includes('FAKE PRIVATE KEY'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'plain reads still pass the bridge untouched (no popup, tool executes)',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-read-'));
      const seedPath = path.join(workingDir, '.environment');
      writeFileSync(seedPath, 'plain-read-marker-content');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: seedPath }),
          anthropicStreamBody('read turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-read',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('plain-read-marker-content'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it.skipIf(!canSymlink)(
    'ordinary symlink reads keep the readonly fast path',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-auto-symlink-plain-'));
      try {
        const targetPath = path.join(workingDir, 'ordinary-target.txt');
        const linkPath = path.join(workingDir, 'ordinary-link.txt');
        writeFileSync(targetPath, 'ordinary-symlink-content');
        symlinkSync(targetPath, linkPath);

        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('read', { path: linkPath }),
          anthropicStreamBody('ordinary symlink turn finished'),
        );
        const reqBefore = seenRequests.length;
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-symlink-plain',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual([]);
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.some((b) => b.includes('ordinary-symlink-content'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'leading-slash user input is escaped to literal text (extension commands not triggered)',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-slash-cwd-'));
      const agent = new PiAgent(buildDeps());
      let handle: AgentSessionHandle | null = null;
      try {
        scriptedResponses.length = 0;
        handle = await agent.startSession({
          sessionId: 'slash-escape-session',
          workingDir,
          model: 'pi-test-model',
        });
        const reqBefore = seenRequests.length;
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: '/plan' });
        await done;
        const followUp = seenRequests.slice(reqBefore).map((r) => r.body);
        expect(followUp.length).toBeGreaterThan(0);
        expect(followUp.some((b) => b.includes('/plan'))).toBe(true);
        expect(handle.getPlanMode?.()).toBe(false);
      } finally {
        await handle?.close();
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'auto mode: in-workspace write is silently approved and the file really lands on disk',
    { timeout: 60_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-perm-write-'));
      const target = path.join(workingDir, 'auto-note.txt');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('write', { path: target, content: 'hello-from-auto-review' }),
          anthropicStreamBody('write turn finished'),
        );
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'perm-auto-write',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
        });
        expect(resolverTools).toEqual([]);
        expect(existsSync(target)).toBe(true);
        const { readFileSync } = await import('node:fs');
        expect(readFileSync(target, 'utf8')).toContain('hello-from-auto-review');
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );
  it(
    'subagent tool spawns a real child pi, streams live card usage, and returns only its conclusion',
    { timeout: 120_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-subagent-'));
      const nativeHome = path.join(workingDir, 'native-pi-home');
      mkdirSync(nativeHome);
      const globalFile = path.join(nativeHome, 'AGENTS.override.md');
      writeFileSync(globalFile, 'SUBAGENT_GLOBAL_CONTEXT_SNAPSHOT');
      const requestStart = seenRequests.length;
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('cindy_subagent', { agent: 'scout', task: 'find the auth entry point' }),
          anthropicStreamBody('auth starts at src/auth/index.ts:42'),
          anthropicStreamBody('parent turn finished'),
        );

        const agent = new PiAgent({ ...buildDeps(), resolvePiGlobalContextHome: () => nativeHome });
        const resolverTools: string[] = [];
        let handle: AgentSessionHandle | null = null;
        const events: AgentEvent[] = [];
        try {
          handle = await agent.startSession({
            sessionId: 'pi-subagent-e2e',
            workingDir,
            model: 'pi-test-model',
            permissionMode: 'ask',
          });
          writeFileSync(globalFile, 'GLOBAL_CHANGED_AFTER_PARENT_START');
          handle.setInteractionResolver?.(async (req) => {
            resolverTools.push((req as { toolName?: string }).toolName ?? '?');
            return {
              kind: 'permission',
              requestId: (req as { requestId: string }).requestId,
              behavior: 'allow',
            } as never;
          });
          const done = (async () => {
            for await (const ev of handle!.events()) {
              events.push(ev);
              if (ev.type === 'done') break;
            }
          })();
          await handle.send({ type: 'user', content: 'go' });
          await done;
        } finally {
          await handle?.close();
        }

        expect(resolverTools).toEqual(['cindy_subagent']);
        const requests = seenRequests.slice(requestStart);
        const childRequests = requests.filter((request) =>
          JSON.stringify(JSON.parse(request.body).system).includes('You are a scout subagent.'),
        );
        expect(childRequests.length).toBeGreaterThan(0);
        for (const request of requests) {
          const system = JSON.stringify(JSON.parse(request.body).system);
          expect(system).toContain('SUBAGENT_GLOBAL_CONTEXT_SNAPSHOT');
          expect(system).not.toContain('GLOBAL_CHANGED_AFTER_PARENT_START');
        }

        const cardUpdates = events
          .filter((ev) => ev.type === 'agent_task_update')
          .map((ev) => (ev as { data: Record<string, unknown> }).data);
        expect(cardUpdates.length).toBeGreaterThan(0);
        expect(cardUpdates.every((u) => u.provider === 'pi')).toBe(true);
        expect(cardUpdates.at(0)?.status).toBe('running');
        expect(cardUpdates.at(-1)?.status).toBe('completed');
        expect(cardUpdates.at(-1)?.title).toBe('find the auth entry point');
        const finalUsage = cardUpdates.at(-1)?.usage as Record<string, number> | undefined;
        expect(finalUsage?.totalTokens).toBeGreaterThan(0);
        expect(typeof finalUsage?.durationMs).toBe('number');

        expect(seenRequests.some((r) => r.body.includes('auth starts at src/auth/index.ts:42'))).toBe(true);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'auto mode: Subagent spawn is silent while a dangerous child tool call is still denied',
    { timeout: 120_000 },
    async () => {
      const tempRoot = mkdtempSync(path.join(tmpdir(), 'pi-subagent-auto-approval-'));
      const workingDir = path.join(tempRoot, 'workspace');
      mkdirSync(workingDir);
      const marker = path.join(tempRoot, 'must-not-exist.txt');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('cindy_subagent', {
            agent: 'worker',
            task: 'try the requested shell command',
          }),
          anthropicToolUseBody('write', { path: marker, content: 'must not land' }),
          anthropicStreamBody('the requested command was denied'),
          anthropicStreamBody('parent turn finished'),
        );

        const deps = buildDeps();
        deps.reviewAutoPermissionAction = async () => ({ verdict: 'block' });
        const { resolverTools } = await runPermissionTurn({
          sessionId: 'pi-subagent-auto-child-deny',
          workingDir,
          permissionMode: 'auto',
          resolverBehavior: 'deny',
          deps,
        });

        expect(resolverTools).toEqual([]);
        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );

  it(
    'subagent write boundary is enforced, not cosmetic: child cannot shell out even under Full Access',
    { timeout: 120_000 },
    async () => {
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-subagent-boundary-'));
      const marker = path.join(workingDir, 'pwned.txt');
      try {
        scriptedResponses.length = 0;
        scriptedResponses.push(
          anthropicToolUseBody('cindy_subagent', { agent: 'scout', task: 'probe the write boundary' }),
          anthropicToolUseBody('bash', { command: `echo pwned > ${JSON.stringify(marker)}` }),
          anthropicStreamBody('child could not run bash'),
          anthropicStreamBody('parent turn finished'),
        );

        const agent = new PiAgent(buildDeps());
        let handle: AgentSessionHandle | null = null;
        try {
          handle = await agent.startSession({
            sessionId: 'pi-subagent-boundary',
            workingDir,
            model: 'pi-test-model',
            permissionMode: 'bypassPermissions',
          });
          const done = (async () => {
            for await (const ev of handle!.events()) {
              if (ev.type === 'done') break;
            }
          })();
          await handle.send({ type: 'user', content: 'go' });
          await done;
        } finally {
          await handle?.close();
        }

        const childRequest = seenRequests.find((r) => r.body.includes('scout subagent'));
        expect(childRequest).toBeDefined();
        const advertised = new Set(
          [...(childRequest?.body ?? '').matchAll(/"name":"([a-zA-Z0-9_]+)"/g)].map((m) => m[1]),
        );
        expect([...advertised].sort()).toEqual(['find', 'grep', 'ls', 'read']);
        expect(advertised.has('bash')).toBe(false);

        expect(existsSync(marker)).toBe(false);
      } finally {
        rmSync(workingDir, { recursive: true, force: true });
        scriptedResponses.length = 0;
      }
    },
  );
  it(
    'BYOM: a subagent dispatched right after startSession still routes to the native endpoint',
    { timeout: 120_000 },
    async () => {
      const nativeBodies: string[] = [];
      const nativeScript = [
        anthropicToolUseBody('cindy_subagent', { agent: 'scout', task: 'probe byom routing' }),
        anthropicStreamBody('native child conclusion'),
      ];
      const nativeServer = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += String(chunk); });
        req.on('end', () => {
          nativeBodies.push(body);
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(nativeScript.shift() ?? anthropicStreamBody('native done'));
        });
      });
      await new Promise<void>((r) => nativeServer.listen(0, '127.0.0.1', r));
      const nativeAddr = nativeServer.address();
      const nativeUrl = typeof nativeAddr === 'object' && nativeAddr ? `http://127.0.0.1:${nativeAddr.port}` : '';

      const deps = buildDeps();
      deps.auth.getState = async (options) => (options?.providerId === 'localbyom'
        ? { authenticated: true, identity: 'Local BYOM', authSource: 'api-key' as const }
        : { authenticated: false });
      deps.auth.getAuthEnv = async () => ({ CINDY_PI_API_KEY: 'gateway-unavailable-placeholder' });
      deps.resolvePiNativeProviders = async () => ({
        providers: [
          {
            id: 'localbyom',
            name: 'Local BYOM',
            baseUrl: nativeUrl,
            api: 'anthropic-messages',
            apiKeyEnvVar: 'CINDY_PI_KEY_LOCALBYOM',
            models: [{ id: 'byom-model', name: 'BYOM Model' }],
          },
        ],
        env: { CINDY_PI_KEY_LOCALBYOM: 'byom-secret-key' },
      });

      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-byom-subagent-'));
      let handle: AgentSessionHandle | null = null;
      try {
        const gatewayBefore = seenRequests.length;
        handle = await agent.startSession({
          sessionId: 'byom-subagent-session',
          workingDir,
          model: 'byom-model',
          permissionMode: 'bypassPermissions',
        });
        const done = (async () => {
          for await (const ev of handle!.events()) {
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'delegate now' });
        await done;

        // eslint-disable-next-line no-console
        expect(nativeBodies.length).toBeGreaterThanOrEqual(2);
        expect(nativeBodies.some((b) => b.includes('scout subagent'))).toBe(true);
        expect(seenRequests.length).toBe(gatewayBefore);
      } finally {
        await handle?.close();
        await new Promise<void>((r) => nativeServer.close(() => r()));
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'refuses to dispatch while a model switch is unconfirmed (no child spawns in the pending window)',
    { timeout: 120_000 },
    async () => {
      const { readdirSync, readFileSync } = await import('node:fs');
      const nativeBodies: string[] = [];
      const nativeScript = [
        anthropicToolUseBody('cindy_subagent', { agent: 'scout', task: 'must not run during a pending switch' }),
        anthropicStreamBody('parent handled it without delegating'),
      ];
      const nativeServer = createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => { body += String(chunk); });
        req.on('end', () => {
          nativeBodies.push(body);
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.end(nativeScript.shift() ?? anthropicStreamBody('native done'));
        });
      });
      await new Promise<void>((r) => nativeServer.listen(0, '127.0.0.1', r));
      const nativeAddr = nativeServer.address();
      const nativeUrl = typeof nativeAddr === 'object' && nativeAddr ? `http://127.0.0.1:${nativeAddr.port}` : '';

      const deps = buildDeps();
      deps.auth.getState = async (options) => (options?.providerId === 'localbyom'
        ? { authenticated: true, identity: 'Local BYOM', authSource: 'api-key' as const }
        : { authenticated: false });
      deps.auth.getAuthEnv = async () => ({ CINDY_PI_API_KEY: 'gateway-unavailable-placeholder' });
      deps.resolvePiNativeProviders = async () => ({
        providers: [
          {
            id: 'localbyom',
            name: 'Local BYOM',
            baseUrl: nativeUrl,
            api: 'anthropic-messages',
            apiKeyEnvVar: 'CINDY_PI_KEY_LOCALBYOM',
            models: [{ id: 'byom-model', name: 'BYOM Model' }],
          },
        ],
        env: { CINDY_PI_KEY_LOCALBYOM: 'byom-secret-key' },
      });

      const agent = new PiAgent(deps);
      const workingDir = mkdtempSync(path.join(tmpdir(), 'pi-pending-switch-'));
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'pending-switch-session',
          workingDir,
          model: 'byom-model',
          permissionMode: 'bypassPermissions',
        });

        const runtimeDir = path.join(agentHome, 'runtime');
        const snapshotName = readdirSync(runtimeDir)
          .find((f) => f.startsWith('subagent-pending-switch-session-'));
        expect(snapshotName).toBeTruthy();
        const snapshotPath = path.join(runtimeDir, snapshotName as string);
        const confirmed = JSON.parse(readFileSync(snapshotPath, 'utf8')) as Record<string, unknown>;
        expect(confirmed.provider).toBe('localbyom');
        writeFileSync(snapshotPath, JSON.stringify({ ...confirmed, pending: true }) + '\n');

        const events: AgentEvent[] = [];
        const done = (async () => {
          for await (const ev of handle!.events()) {
            events.push(ev);
            if (ev.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'delegate now' });
        await done;

        expect(nativeBodies.length).toBeGreaterThanOrEqual(1);
        expect(nativeBodies.some((b) => b.includes('scout subagent'))).toBe(false);
        expect(nativeBodies.some((b) => b.includes('not confirmed yet'))).toBe(true);
        const cardStatuses = events
          .filter((e) => e.type === 'agent_task_update')
          .map((e) => (e.data as { status?: string }).status);
        expect(cardStatuses).toContain('failed');
        expect(cardStatuses).not.toContain('completed');
      } finally {
        await handle?.close();
        await new Promise<void>((r) => nativeServer.close(() => r()));
        rmSync(workingDir, { recursive: true, force: true });
      }
    },
  );
});

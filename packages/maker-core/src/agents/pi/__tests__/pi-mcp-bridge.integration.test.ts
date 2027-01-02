import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdtempSync, existsSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { buildBotReferenceHref, projectAgentFacingText } from '@cindy/maker-shared/agent-input-projection';
import piSystemPrompt from '../../../../../../apps/desktop/src/main/maker-host/pi-system-prompt.md?raw';

import { createXdtHelperMcpServer } from '../../../../../lizi-mcps/src/lizi_xdtHelperMcpServer.js';
import { createWorkerSpecSchema } from '../../../../../lizi-mcps/src/xdt-helper/create_worker.js';

import { PiAgent } from '../index.js';
import type { AgentDeps, AgentSessionHandle, PiExtraSpawnConfig } from '../../base-agent.js';
import { LOCAL_AGENT_CLIENT } from '../../base-agent.js';
import type { AgentEvent, InteractionRequest, InteractionDecision } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const PI_BINARY = process.env.CINDY_PI_MCP_TEST_BINARY || path.join(
  REPO_ROOT,
  'apps',
  'pi-bin',
  `${process.platform}-${process.arch}`,
  process.platform === 'win32' ? 'pi.exe' : 'pi',
);
const piAvailable = existsSync(PI_BINARY);

const noopLogger: Logger = {
  trace: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  fatal: () => {},
  child: () => noopLogger,
};

function recordingLogger(entries: Array<{ message: string; ctx?: Record<string, unknown> }>): Logger {
  const record = (message: string, ctx?: Record<string, unknown>): void => {
    entries.push({ message, ...(ctx ? { ctx } : {}) });
  };
  const logger: Logger = {
    trace: record,
    debug: record,
    info: record,
    warn: record,
    error: record,
    fatal: record,
    child: () => logger,
  };
  return logger;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { b += c; });
    req.on('end', () => resolve(b));
  });
}

function sseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function anthropicToolTurn(
  sequence: number,
  toolName: string,
  input: Record<string, unknown>,
): string {
  return (
    sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${sequence}`, type: 'message', role: 'assistant', model: 'pi-test-model',
        content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 },
      },
    }) +
    sseEvent('content_block_start', {
      type: 'content_block_start', index: 0,
      content_block: { type: 'tool_use', id: `toolu_${sequence}`, name: toolName, input: {} },
    }) +
    sseEvent('content_block_delta', {
      type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) },
    }) +
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    sseEvent('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 },
    }) +
    sseEvent('message_stop', { type: 'message_stop' })
  );
}

function anthropicParallelToolTurn(
  sequence: number,
  calls: Array<{ name: string; input: Record<string, unknown> }>,
): string {
  const blocks = calls.map((call, index) =>
    sseEvent('content_block_start', {
      type: 'content_block_start', index,
      content_block: { type: 'tool_use', id: `toolu_${sequence}_${index}`, name: call.name, input: {} },
    }) +
    sseEvent('content_block_delta', {
      type: 'content_block_delta', index,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) },
    }) +
    sseEvent('content_block_stop', { type: 'content_block_stop', index }),
  ).join('');
  return (
    sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${sequence}`, type: 'message', role: 'assistant', model: 'pi-test-model',
        content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 0 },
      },
    }) +
    blocks +
    sseEvent('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 },
    }) +
    sseEvent('message_stop', { type: 'message_stop' })
  );
}

function anthropicTextTurn(sequence: number, text: string): string {
  return (
    sseEvent('message_start', {
      type: 'message_start',
      message: {
        id: `msg_${sequence}`, type: 'message', role: 'assistant', model: 'pi-test-model',
        content: [], stop_reason: null, usage: { input_tokens: 30, output_tokens: 0 },
      },
    }) +
    sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    sseEvent('content_block_delta', {
      type: 'content_block_delta', index: 0,
      delta: { type: 'text_delta', text },
    }) +
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    sseEvent('message_delta', {
      type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 },
    }) +
    sseEvent('message_stop', { type: 'message_stop' })
  );
}

function countToolResults(requestBody: string): number {
  return (requestBody.match(/"type":"tool_result"/g) ?? []).length;
}

function latestToolResultContent(request: Record<string, unknown>): string {
  const messages = request.messages as
    | Array<{
    content?: Array<{ type?: string; content?: string }>;
  }> | undefined;
  for (const message of [...(messages ?? [])].reverse()) {
    const result = [...(message.content ?? [])].reverse().find((item) => item.type === 'tool_result');
    if (result?.content !== undefined) return result.content;
  }
  throw new Error('model request did not contain a tool_result');
}

function scriptedAnthropicTurn(requestBody: string): string {
  const toolResultCount = countToolResults(requestBody);
  const misplacedKey = /retry buddy reply after (args2|args_level)/.exec(requestBody)?.[1];
  if (misplacedKey) {
    const entry = { server: 'cindy_helper', tool: 'call_tool' };
    if (toolResultCount === 0) return anthropicToolTurn(1, 'cindy_mcp_list_tools', entry);
    const reply = { target_session_id: 'buddy-reference-fixture-0', message: 'ok' };
    if (toolResultCount === 1) return anthropicToolTurn(2, 'cindy_mcp_call_tool', {
      ...entry, args: { name: 'send_to_session', [misplacedKey]: misplacedKey === 'args2' ? reply : null },
    });
    if (toolResultCount === 2 && latestToolResultContent(JSON.parse(requestBody)).includes('args.args')) {
      return anthropicToolTurn(3, 'cindy_mcp_call_tool', {
        ...entry, args: { name: 'send_to_session', args: reply },
      });
    }
    return anthropicTextTurn(toolResultCount + 1, 'Finished.');
  }
  if (requestBody.includes('buddy-reference-fixture')) {
    const request = JSON.parse(requestBody);
    const userText = (request.messages as Array<{ role: string; content: unknown }>).
      filter(message => message.role === 'user').flatMap(message => typeof message.content === 'string'
        ? [message.content] : Array.isArray(message.content)
          ? message.content.filter(block => block.type === 'text').map(block => block.text as string) : []).join('\n');
    if (userText.includes('Only report their status.')) return anthropicTextTurn(1, 'The buddies are idle.');
    if (toolResultCount === 0) return anthropicToolTurn(1, 'cindy_mcp_list_tools', {
      server: 'cindy_helper', tool: 'call_tool',
    });
    const calls = [...userText.matchAll(/server="cindy_helper", tool="call_tool", and args=(\{[^\n]+\}\}) once/g)]
      .map(match => JSON.parse(match[1]));
    const next = calls[toolResultCount - 1];
    return next ? anthropicToolTurn(toolResultCount + 1, 'cindy_mcp_call_tool', {
      server: 'cindy_helper', tool: 'call_tool',
      args: { ...next, args: { ...next.args, message: 'Isolated fixture greeting' } },
    }) : anthropicTextTurn(toolResultCount + 1, 'Fixture delivery finished.');
  }
  if (requestBody.includes('hand off simulator QR directly')) {
    return toolResultCount === 0
      ? anthropicToolTurn(1, 'request_input_handoff', { purpose: 'Scan to sign in', image: 'simulator-qr.png' })
      : anthropicTextTurn(2, 'Handoff requested');
  }
  if (requestBody.includes('discover managed terminal jobs')) {
    const inspect = (tool: string) => ({ name: 'cindy_mcp_list_tools', input: { server: 'cindy_helper', tool } });
    const call = (tool: string, args: Record<string, unknown>) => ({ name: 'cindy_mcp_call_tool', input: { server: 'cindy_helper', tool, args } });
    const step = [
      { name: 'cindy_mcp_list_tools', input: { query: '后台命令' } },
      inspect('list_tools'),
      call('list_tools', { query: '后台执行' }),
      call('list_tools', { name: 'terminal_start' }),
      inspect('call_tool'),
      call('call_tool', { name: 'terminal_start', args: { mode: 'job', program: { command: 'node', args: ['-v'] } } }),
    ][toolResultCount];
    return step ? anthropicToolTurn(toolResultCount + 1, step.name, step.input) : anthropicTextTurn(toolResultCount + 1, 'Job dispatched');
  }
  if (requestBody.includes('discover Cindy controls')) {
    const call = (tool: string, args: Record<string, unknown>) => ({ name: 'cindy_mcp_call_tool', input: { server: 'cindy_helper', tool, args } });
    const missingQuery = 'qzv10721xkfj982none';
    const calls = [
      { name: 'cindy_mcp_list_tools', input: { query: missingQuery } },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_helper', tool: 'list_tools' } },
      call('list_tools', { query: missingQuery }),
      call('list_tools', { query: '壁纸' }),
      call('list_tools', { key: 'appearance.wallpaper' }),
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_helper', tool: 'call_tool' } },
      call('call_tool', { name: 'get_capabilities', args: { scope: 'control', key: 'appearance.wallpaper', operation: 'update_app_settings' } }),
      call('call_tool', { name: 'update_app_settings', args: { section: 'appearance', patch: { uiSize: 17 } } }),
      call('call_tool', { name: 'get_app_settings', args: { section: 'appearance' } }),
    ];
    const step = calls[toolResultCount];
    return step ? anthropicToolTurn(toolResultCount + 1, step.name, step.input) : anthropicTextTurn(toolResultCount + 1, 'Controls verified');
  }
  if (requestBody.includes('call the calendar plugin without the gateway')) {
    return toolResultCount === 0
      ? anthropicToolTurn(1, 'mcp__cindy__ghost_call', {
        ghost_id: 'calendar', tool: 'call_tool', args: { name: 'list_calendars', args: { include_hidden: false } },
      })
      : anthropicTextTurn(2, 'Calendars listed directly');
  }
  if (requestBody.includes('correct plugin gateway arguments')) {
    const request = JSON.parse(requestBody) as { system?: Array<{ text?: string }> };
    const system = (request.system ?? []).map(part => part.text ?? '').join('\n');
    const example = system.match(/\{"server":"[^"]+","tool":"[^"]+","args":\{"ghost_id":"[^"]+"\}\}/)?.[0];
    const infoCall = example ? JSON.parse(example) as { server: string; tool: string; args: Record<string, unknown> }
      : { server: 'cindy', tool: 'ghost_info', args: {} };
    if (example) infoCall.args = { ...infoCall.args, ghost_id: 'calendar', namespace: null };
    const calls = [
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy', tool: 'ghost_info' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'cindy', tool: 'ghost_info', args: { args: { ghost_id: 'calendar' } } } },
      { name: 'cindy_mcp_call_tool', input: { server: 'cindy', tool: 'ghost_info' } },
      { name: 'cindy_mcp_call_tool', input: infoCall },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy', tool: 'ghost_call' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'cindy', tool: 'ghost_call', args: { ghost_id: 'calendar' } } },
      { name: 'cindy_mcp_call_tool', input: { server: 'cindy', tool: 'ghost_call', args: {
        ghost_id: 'calendar', tool: 'call_tool', args: { name: 'list_calendars', args: { include_hidden: false } },
      } } },
    ];
    const call = calls[toolResultCount];
    return call ? anthropicToolTurn(toolResultCount + 1, call.name, call.input)
      : anthropicTextTurn(8, 'Calendars listed');
  }
  if (requestBody.includes('verify MCP structured result')) {
    const scenario = requestBody.includes('structured failure') ? 'failure'
      : requestBody.includes('rich failure') ? 'rich-failure' : 'success';
    const calls = [
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_workspace', tool: 'result_payload' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'cindy_workspace', tool: 'result_payload', args: { scenario } } },
    ];
    const call = calls[toolResultCount];
    return call ? anthropicToolTurn(toolResultCount + 1, call.name, call.input)
      : anthropicTextTurn(3, 'Result received');
  }
  if (requestBody.includes('recover MCP transport')) {
    const calls = [
      { name: 'cindy_mcp_list_tools', input: { server: 'recovery', tool: 'echo' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'recovery', tool: 'echo', args: { text: 'write' } } },
      { name: 'cindy_mcp_list_tools', input: { server: 'recovery', tool: 'echo' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'recovery', tool: 'echo', args: { text: 'inspect' } } },
    ];
    const call = calls[toolResultCount];
    return call ? anthropicToolTurn(toolResultCount + 1, call.name, call.input)
      : anthropicTextTurn(5, 'Recovery complete');
  }
  if (requestBody.includes('local host tool isolation')) {
    const calls = [
      { name: 'cindy_mcp_list_tools', input: {} },
      { name: 'cindy_mcp_list_tools', input: { server: 'calendar', tool: 'echo' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'calendar', tool: 'echo', args: { text: 'hello-pi' } } },
    ];
    const call = calls[toolResultCount];
    return call ? anthropicToolTurn(toolResultCount + 1, call.name, call.input) : anthropicTextTurn(4, 'Client tool complete');
  }
  if (requestBody.includes('create an Orca worktree worker')) {
    const turns = [
      {name: 'cindy_mcp_list_tools', input: {server: 'cindy_orca', tool: 'create_worker'}},
      {name: 'cindy_mcp_call_tool', input: {server: 'cindy_orca', tool: 'create_worker', args: {
        role: 'developer', agent: 'pi', label: 'dev', working_dir: '/repo/apps/web', new_worktree: {source_branch: 'release'},
      }}},
    ];
    const next = turns[toolResultCount];
    return next ? anthropicToolTurn(toolResultCount + 1, next.name, next.input)
      : anthropicTextTurn(3, 'Worker created');
  }
  if (requestBody.includes('multi command MCP workflow')) {
    const turns: Array<{ name: string; input: Record<string, unknown> }> = [
      { name: 'cindy_mcp_list_tools', input: {} },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_workspace', tool: 'status' } },
      { name: 'cindy_mcp_call_tool', input: { server: 'cindy_workspace', tool: 'status', args: {} } },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_workspace', tool: 'sum' } },
      {
        name: 'cindy_mcp_call_tool',
        input: { server: 'cindy_workspace', tool: 'sum', args: { values: [3, 5, 8] } },
      },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_workspace', tool: 'configure' } },
      {
        name: 'cindy_mcp_call_tool',
        input: {
          server: 'cindy_workspace',
          tool: 'configure',
          args: { options: { retries: 2, flags: ['safe', 'fast'] } },
        },
      },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_workspace', tool: 'lookup' } },
      {
        name: 'cindy_mcp_call_tool',
        input: { server: 'cindy_workspace', tool: 'lookup', args: { query: 'release-notes' } },
      },
      { name: 'cindy_mcp_list_tools', input: { server: 'cindy_contacts', tool: 'lookup' } },
      {
        name: 'cindy_mcp_call_tool',
        input: { server: 'cindy_contacts', tool: 'lookup', args: { query: 'Ada' } },
      },
    ];
    const next = turns[toolResultCount];
    return next
      ? anthropicToolTurn(toolResultCount + 1, next.name, next.input)
      : anthropicTextTurn(
          turns.length + 1,
          'workflow complete: READY, SUM[16], CONFIGURED[2:safe,fast], WORKSPACE[release-notes], CONTACT[Ada]',
        );
  }
  if (requestBody.includes("direct teammate lookup")) {
    return toolResultCount === 0
      ? anthropicToolTurn(1, "list_agents", {})
      : anthropicTextTurn(2, "teammates listed");
  }
  if (requestBody.includes('direct Bot memory')) {
    return toolResultCount === 0
      ? anthropicToolTurn(1, 'bot_memory', {
          action: 'write',
          type: 'user',
          name: 'preferred_name',
          title: 'Preferred name',
          description: 'The name the user prefers in conversation.',
          body: 'The user prefers to be called Chris.',
        })
      : anthropicTextTurn(2, 'remembered through Bot Memory');
  }
  if (requestBody.includes('maintain Bot memory')) {
    if (toolResultCount === 0) {
      return anthropicToolTurn(1, 'bot_memory', { action: 'review' });
    }
    if (toolResultCount === 1) {
      return anthropicToolTurn(2, 'bot_memory', {
        action: 'consolidate',
        sources: ['user_old-name.md', 'user_preferred-name.md'],
        type: 'user',
        name: 'preferred_name',
        title: 'Preferred name',
        description: 'The user\'s current preferred name.',
        body: 'The user prefers to be called Chris.',
      });
    }
    return anthropicTextTurn(3, 'Bot Memory maintenance complete');
  }
  if (requestBody.includes('unknown gateway tool')) {
    return toolResultCount === 0
      ? anthropicToolTurn(1, 'cindy_mcp_call_tool', {
          server: 'missing_server',
          tool: 'missing_tool',
          args: {},
        })
      : anthropicTextTurn(2, 'unknown tool rejected safely');
  }
  if (requestBody.includes('inspect unavailable MCP')) {
    return toolResultCount === 0
      ? anthropicToolTurn(1, 'cindy_mcp_list_tools', {})
      : anthropicTextTurn(2, 'unavailable servers reported');
  }
  if (requestBody.includes('parallel uninspected double call')) {
    if (toolResultCount === 0) {
      return anthropicParallelToolTurn(1, [
        { name: 'cindy_mcp_call_tool', input: { server: 'cindy_echo', tool: 'echo', args: { text: 'parallel-a' } } },
        { name: 'cindy_mcp_call_tool', input: { server: 'cindy_echo', tool: 'echo', args: { text: 'parallel-b' } } },
      ]);
    }
    return anthropicTextTurn(2, 'both parallel calls were gated safely');
  }
  if (requestBody.includes('call without schema inspection')) {
    if (toolResultCount === 0) {
      return anthropicToolTurn(1, 'cindy_mcp_call_tool', {
        server: 'cindy_echo', tool: 'echo', args: { message: 'hello-pi' },
      });
    }
    const feedback = latestToolResultContent(JSON.parse(requestBody));
    if (toolResultCount === 1 && !feedback.includes('"inputSchema"')) {
      return anthropicToolTurn(2, 'cindy_mcp_list_tools', {
        server: 'cindy_echo', tool: 'echo',
      });
    }
    if (feedback.includes('"inputSchema"')) {
      return anthropicToolTurn(toolResultCount + 1, 'cindy_mcp_call_tool', {
        server: 'cindy_echo', tool: 'echo', args: { text: 'hello-pi' },
      });
    }
    return anthropicTextTurn(toolResultCount + 1, 'blind call was gated safely');
  }
  if (requestBody.includes('invalid args then correct')) {
    if (toolResultCount === 0) return anthropicToolTurn(1, 'cindy_mcp_list_tools', {});
    if (toolResultCount === 1) {
      return anthropicToolTurn(2, 'cindy_mcp_list_tools', {
        server: 'cindy_echo', tool: 'echo',
      });
    }
    if (toolResultCount === 2) {
      return anthropicToolTurn(3, 'cindy_mcp_call_tool', {
        server: 'cindy_echo', tool: 'echo', args: {},
      });
    }
    if (toolResultCount === 3) {
      return anthropicToolTurn(4, 'cindy_mcp_call_tool', {
        server: 'cindy_echo', tool: 'echo', args: { text: 'hello-pi' },
      });
    }
    return anthropicTextTurn(5, 'tool said: ECHO[hello-pi]');
  }
  if (toolResultCount === 0) return anthropicToolTurn(1, 'cindy_mcp_list_tools', {});
  if (toolResultCount === 1) {
    return anthropicToolTurn(2, 'cindy_mcp_list_tools', {
      server: 'cindy_echo', tool: 'echo',
    });
  }
  if (toolResultCount === 2) {
    return anthropicToolTurn(3, 'cindy_mcp_call_tool', {
      server: 'cindy_echo', tool: 'echo', args: { text: 'hello-pi' },
    });
  }
  return anthropicTextTurn(4, 'tool said: ECHO[hello-pi]');
}

describe.skipIf(!piAvailable)('PiAgent × cindy-bridge (real pi + MCP bridge + permission gate)', () => {
  let gateway: Server;
  let gatewayUrl = '';
  let mcpHttp: Server;
  let mcpUrl = '';
  const MCP_TOKEN = 'bridge-token-xyz';
  const REMOTE_BEARER = 'remote-bearer-secret';
  const REMOTE_API_KEY = 'remote-api-key-secret';
  const REMOTE_ERROR_CANARY = 'remote-error-body-secret-canary';
  let agentHome = '';
  const orcaCalls: Array<Record<string, unknown>> = [];
  const controlCalls: Array<Record<string, unknown>> = [];
  const terminalCalls: unknown[] = [];
  const buddyWireCalls: unknown[] = [];
  const buddyReferenceDeliveries: Array<{ targetSessionId: string; message: string }> = [];
  const handoffCalls: Array<Record<string, unknown>> = [];
  const pluginWireCalls: Array<{ name: string; arguments: unknown }> = [];
  let controlSize = 16;
  const echoCalls: Array<{ text: unknown }> = [];
  const statusCalls: Array<Record<string, never>> = [];
  const sumCalls: Array<{ values: number[] }> = [];
  const configureCalls: Array<{ options: { retries: number; flags: string[] } }> = [];
  const workspaceLookupCalls: Array<{ query: string }> = [];
  const contactsLookupCalls: Array<{ query: string }> = [];
  const teammateLookupCalls: Array<Record<string, unknown>> = [];
  const botMemoryCalls: Array<Record<string, unknown>> = [];
  const seenMcpUrls: string[] = [];
  const seenRemoteHeaders: Array<{ authorization?: string; apiKey?: string }> = [];
  const paginatedListCursors: Array<string | undefined> = [];
  const timedOutPaginationCursors: Array<string | undefined> = [];
  const modelRequestBodies: string[] = [];
  const modelRequests: Array<Record<string, unknown>> = [];
  const opaqueTurnCaptures: Array<{ sessionId: string; provider: string; cwd: string }> = [];
  let recoveryMode: 'disconnect' | 'expired' | 'sse-eof' = 'disconnect';
  let recoveryWrites = 0;
  const recoveryCalls: string[] = [];
  const recoveryHandshakes: Array<string | string[] | undefined> = [];
  let recoveryDeletes = 0;
  let peerHandshakes = 0;

  beforeAll(async () => {
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-mcp-int-'));

    gateway = createServer(async (req, res) => {
      const body = await readBody(req);
      modelRequestBodies.push(body);
      modelRequests.push(JSON.parse(body) as Record<string, unknown>);
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.end(scriptedAnthropicTurn(body));
    });
    await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
    const gAddr = gateway.address();
    if (typeof gAddr === 'object' && gAddr) gatewayUrl = `http://127.0.0.1:${gAddr.port}`;

    mcpHttp = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      seenMcpUrls.push(req.url ?? '');
      const auth = req.headers.authorization ?? '';
      if (req.url?.includes('/recovery')) {
        if (auth !== `Bearer ${MCP_TOKEN}` && auth !== `Bearer ${REMOTE_BEARER}`) { res.writeHead(401).end(); return; }
        if (req.method === 'DELETE') {
          recoveryDeletes += 1;
          res.writeHead(204).end();
          return;
        }
        const body = JSON.parse(await readBody(req));
        if (body.id === undefined) { res.writeHead(202).end(); return; }
        let result: unknown = {};
        if (body.method === 'initialize') {
          if (auth === `Bearer ${REMOTE_BEARER}`) {
            peerHandshakes++;
            res.setHeader('mcp-session-id', 'peer-session');
          } else {
            recoveryHandshakes.push(req.headers['mcp-session-id']);
            res.setHeader('mcp-session-id', 'session-' + recoveryHandshakes.length);
          }
          result = { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'recovery', version: '1' } };
        } else if (body.method === 'tools/list') {
          result = { tools: [{ name: 'echo', description: 'Recovery fixture', inputSchema: {
            type: 'object', properties: { text: { type: 'string' } }, required: ['text'],
          } }] };
        } else if (body.method === 'tools/call') {
          recoveryCalls.push(body.params.arguments.text);
          if (body.params.arguments.text === 'write') {
            if (recoveryMode === 'expired') { res.writeHead(404).end(); return; }
            recoveryWrites++;
            if (recoveryMode === 'sse-eof') {
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              res.end('data: {"method":"notifications/progress"}\n\n');
              return;
            }
            res.destroy();
            return;
          }
          result = { content: [{ type: 'text', text: 'writes=' + recoveryWrites }] };
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        return;
      }
      const apiKey = Array.isArray(req.headers['x-api-key'])
        ? req.headers['x-api-key'][0]
        : req.headers['x-api-key'];
      if (auth === `Bearer ${REMOTE_BEARER}` || apiKey) {
        seenRemoteHeaders.push({
          ...(auth ? { authorization: auth } : {}),
          ...(apiKey ? { apiKey } : {}),
        });
      }
      if (req.url?.includes('/paginated-timeout')) {
        if (auth !== `Bearer ${REMOTE_BEARER}`) {
          res.writeHead(401).end('unauthorized');
          return;
        }
        const body = JSON.parse(await readBody(req)) as {
          id?: number;
          method?: string;
          params?: { cursor?: string };
        };
        if (body.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        let result: unknown;
        if (body.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'paginated-timeout', version: '1.0.0' },
          };
        } else if (body.method === 'tools/list') {
          timedOutPaginationCursors.push(body.params?.cursor);
          if (body.params?.cursor === 'slow-page') {
            await new Promise((resolve) => setTimeout(resolve, 500));
          }
          result = body.params?.cursor === undefined
            ? { tools: [], nextCursor: 'slow-page' }
            : { tools: [] };
        } else {
          result = {};
        }
        if (!res.destroyed && !res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        }
        return;
      }
      if (req.url?.includes('/paginated')) {
        if (auth !== `Bearer ${REMOTE_BEARER}` || apiKey !== REMOTE_API_KEY) {
          res.writeHead(401).end('unauthorized');
          return;
        }
        const body = JSON.parse(await readBody(req)) as {
          id?: number;
          method?: string;
          params?: { cursor?: string; arguments?: { text?: unknown } };
        };
        if (body.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        const tool = (name: string) => ({
          name,
          description: `Tool from ${name}`,
          inputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
          },
        });
        let result: unknown;
        if (body.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'paginated', version: '1.0.0' },
          };
        } else if (body.method === 'tools/list') {
          const cursor = body.params?.cursor;
          paginatedListCursors.push(cursor);
          result = cursor === undefined
            ? { tools: [tool('page_one')], nextCursor: 'page-2' }
            : cursor === 'page-2'
              ? { tools: [tool('page_two')], nextCursor: 'page-3' }
              : { tools: [tool('echo')] };
        } else if (body.method === 'tools/call') {
          const text = body.params?.arguments?.text;
          echoCalls.push({ text });
          result = { content: [{ type: 'text', text: `ECHO[${String(text)}]` }] };
        } else {
          result = {};
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }));
        return;
      }
      if (req.url?.includes('/persistent-sse')) {
        if (auth !== `Bearer ${REMOTE_BEARER}` || apiKey !== REMOTE_API_KEY) {
          res.writeHead(401).end('unauthorized');
          return;
        }
        const body = JSON.parse(await readBody(req)) as {
          id?: number;
          method?: string;
          params?: { arguments?: { text?: unknown } };
        };
        if (body.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        let result: unknown;
        if (body.method === 'initialize') {
          result = {
            protocolVersion: '2025-03-26',
            capabilities: { tools: {} },
            serverInfo: { name: 'persistent-sse', version: '1.0.0' },
          };
        } else if (body.method === 'tools/list') {
          result = {
            tools: [{
              name: 'echo',
              description: 'Echo text back',
              inputSchema: {
                type: 'object',
                properties: { text: { type: 'string' } },
                required: ['text'],
              },
            }],
          };
        } else if (body.method === 'tools/call') {
          await new Promise((resolve) => setTimeout(resolve, 120));
          const text = body.params?.arguments?.text;
          echoCalls.push({ text });
          result = { content: [{ type: 'text', text: `ECHO[${String(text)}]` }] };
        } else {
          result = {};
        }
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`event: message\r\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result })}\r\n\r\n`);
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (!res.destroyed && !res.writableEnded) res.end();
        return;
      }
      if (req.url?.includes('/reject')) {
        res.writeHead(401, { 'content-type': 'text/plain' });
        res.end(REMOTE_ERROR_CANARY);
        return;
      }
      if (req.url?.includes('/slow')) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (!res.destroyed && !res.writableEnded) res.writeHead(504).end('late response');
        return;
      }
      if (req.url?.includes('/stall-body')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"jsonrpc":"2.0","id":1');
        await new Promise((resolve) => setTimeout(resolve, 250));
        if (!res.destroyed && !res.writableEnded) res.end('}');
        return;
      }
      const localAuthorized = auth === `Bearer ${MCP_TOKEN}`;
      const remoteAuthorized = auth === `Bearer ${REMOTE_BEARER}` && apiKey === REMOTE_API_KEY;
      if (!localAuthorized && !remoteAuthorized) {
        res.writeHead(401).end('unauthorized');
        return;
      }
      if (req.url?.includes('/controls')) {
        const server = createXdtHelperMcpServer({
          terminal: {
            supportsJobs: true,
            call: async (context, name, args) => {
              terminalCalls.push({ sessionId: context.sessionId, name, args });
              return { scope: 'local', job: { id: 'bg-pi', status: 'running', exit: null } };
            },
          },
          sendToSession: async input => {
            if (!input.targetSessionId?.startsWith('buddy-reference-fixture-')) throw new Error('Unexpected fixture recipient');
            buddyReferenceDeliveries.push({ targetSessionId: input.targetSessionId, message: input.message });
            return { ok: true, targetSessionId: input.targetSessionId, agentKind: 'pi', wakeKind: 'queued',
              targetTitle: null, targetLastUserSendAt: null };
          }, inputHandoff: {
          start: async () => ({ ok: true, requestId: 'window-handoff' }),
          startImage: async (_context, input) => {
            handoffCalls.push({ ...input });
            return { ok: true, requestId: 'image-handoff' };
          },
        }, appSettings: { call: async input => {
          controlCalls.push(input);
          if (input.operation === 'update') controlSize = Number(input.patch?.uiSize);
          return { state: { uiSize: controlSize } };
        } } }, { agentKind: 'pi', workingDir: '/fixture', sessionId: 'control-owner',
          getSessionContext: () => ({ agentKind: 'pi', workingDir: '/fixture', sessionId: 'control-owner',
            sessionInstanceId: 'control-instance', mcpCallerKind: 'root', mcpCallerAttested: true }),
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { void transport.close(); void server.close(); });
        await server.connect(transport);
        const body = await readBody(req);
        const rpc = body ? JSON.parse(body) : undefined;
        if (rpc?.method === 'tools/call' && rpc.params?.arguments?.name === 'send_to_session') {
          buddyWireCalls.push(rpc.params.arguments);
        }
        await transport.handleRequest(req, res, rpc);
        return;
      }
      const isPlugins = req.url?.includes('/plugins') ?? false;
      const isOrca = req.url?.includes('/orca') ?? false;
      const isWorkspace = req.url?.includes('/workspace') ?? false;
      const isContacts = req.url?.includes('/contacts') ?? false;
      const isHelper = req.url?.includes('/helper') ?? false;
      const isMemory = req.url?.includes('/memory') ?? false;
      const server = new McpServer({
        name: isPlugins ? 'cindy' : isOrca ? 'cindy_orca' : isWorkspace
          ? 'cindy_workspace'
          : isContacts
            ? 'cindy_contacts'
            : isHelper
              ? 'cindy_helper'
              : isMemory
                ? 'cindy_memory'
              : 'cindy_echo',
        version: '1.0.0',
      });
      if (isPlugins) {
        server.registerTool('ghost_info', { description: 'Inspect one plugin', inputSchema: {
          ghost_id: z.string(), namespace: z.string().nullable().optional(),
        } }, async ({ ghost_id }) => ({ content: [{ type: 'text', text: JSON.stringify({ id: ghost_id, tools: [{ name: 'call_tool' }] }) }] }));
        server.registerTool('ghost_call', { description: 'Call a plugin tool', inputSchema: {
          ghost_id: z.string(), tool: z.string(), args: z.record(z.string(), z.unknown()).optional(),
        } }, async () => ({ content: [{ type: 'text', text: 'CALENDARS[primary]' }] }));
      } else if (isOrca) {
        server.registerTool('create_worker', {
          description: 'Create an Orca Worker', inputSchema: createWorkerSpecSchema.shape,
        }, async args => {
          orcaCalls.push(args);
          return {content: [{type: 'text', text: JSON.stringify({
            ok: true, worker_id: 'worker', worker_session_id: 'session', working_dir: '/new/checkout/apps/web',
            worktree: {path: '/new/checkout', branch: 'cindy/new'},
          })}]};
        });
      } else if (isWorkspace) {
        server.registerTool('result_payload', {
          description: 'Return structured workspace data', inputSchema: { scenario: z.enum(['success', 'failure', 'rich-failure']) },
        }, async ({ scenario }) => ({
          content: scenario === 'rich-failure' ? [
            { type: 'text' as const, text: 'Screenshot of the failing input' },
            { type: 'image' as const, mimeType: 'image/png',
              data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aifoAAAAASUVORK5CYII=' },
            { type: 'text' as const, text: 'Correct the highlighted field' },
          ] : [],
          structuredContent: { status: scenario, resultCanary: 'MCP_STRUCTURED_MODEL_CANARY' },
          ...(scenario !== 'success' ? { isError: true } : {}),
          _meta: { privateCanary: 'MCP_CLIENT_ONLY_CANARY' },
        }));
        server.registerTool(
          'status',
          { description: 'Read the workspace status', inputSchema: {} },
          async (args) => {
            statusCalls.push(args);
            return { content: [{ type: 'text', text: 'READY' }] };
          },
        );
        server.registerTool(
          'sum',
          { description: 'Sum a list of numbers', inputSchema: { values: z.array(z.number()) } },
          async ({ values }) => {
            sumCalls.push({ values });
            return { content: [{ type: 'text', text: `SUM[${values.reduce((total, value) => total + value, 0)}]` }] };
          },
        );
        server.registerTool(
          'configure',
          {
            description: 'Apply nested workspace options',
            inputSchema: {
              options: z.object({ retries: z.number().int(), flags: z.array(z.string()) }),
            },
          },
          async ({ options }) => {
            configureCalls.push({ options });
            return {
              content: [{ type: 'text', text: `CONFIGURED[${options.retries}:${options.flags.join(',')}]` }],
            };
          },
        );
        server.registerTool(
          'lookup',
          { description: 'Look up a workspace resource', inputSchema: { query: z.string() } },
          async ({ query }) => {
            workspaceLookupCalls.push({ query });
            return { content: [{ type: 'text', text: `WORKSPACE[${query}]` }] };
          },
        );
      } else if (isContacts) {
        server.registerTool(
          'lookup',
          { description: 'Look up a contact', inputSchema: { query: z.string() } },
          async ({ query }) => {
            contactsLookupCalls.push({ query });
            return { content: [{ type: 'text', text: `CONTACT[${query}]` }] };
          },
        );
      } else if (isHelper) {
        server.registerTool(
              "list_agents",
              {
            description: "Discover teammates and their main chats",
                inputSchema: {},
              },
              async (args) => {
                teammateLookupCalls.push(args);
                return {
                  content: [{ type: "text", text: "TEAMMATES[bot-b:b-main]" }],
                };
              },
            );
          } else if (isMemory) {
        server.registerTool(
          'call_tool',
          {
            description: 'Call one progressive memory tool',
            inputSchema: {
              name: z.string(),
              args: z.record(z.string(), z.unknown()),
            },
          },
          async (args) => {
            botMemoryCalls.push(args);
            return { content: [{ type: 'text', text: 'MEMORY_WRITTEN' }] };
          },
        );
      } else {
        server.registerTool(
          'echo',
          { description: 'Echo text back in uppercase', inputSchema: { text: z.string() } },
          async ({ text }) => {
            echoCalls.push({ text });
            return { content: [{ type: 'text', text: `ECHO[${text}]` }] };
          },
        );
      }
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { void transport.close(); void server.close(); });
      await server.connect(transport);
      const body = await readBody(req);
      const parsed = body ? JSON.parse(body) : undefined;
      if (isPlugins && parsed?.method === 'tools/call') pluginWireCalls.push(parsed.params);
      await transport.handleRequest(req, res, parsed);
    });
    await new Promise<void>((r) => mcpHttp.listen(0, '127.0.0.1', r));
    const mAddr = mcpHttp.address();
    if (typeof mAddr === 'object' && mAddr) mcpUrl = `http://127.0.0.1:${mAddr.port}/mcp`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => gateway.close(() => r()));
    await new Promise<void>((r) => mcpHttp.close(() => r()));
    rmSync(agentHome, { recursive: true, force: true });
  });

  function buildDeps(
    bridgeMode:
        | 'plugins' | 'controls' | 'local' | 'orca' | 'local-multi' | 'bot-memory' | 'remote' | 'remote-sse' | 'remote-paginated' | 'remote-failures' | 'recovery' = 'local',
    logger: Logger = noopLogger,
    overrides: Partial<AgentDeps> = {},
  ): AgentDeps {
    return {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'test', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({ CINDY_PI_API_KEY: 'k' }),
      },
      runtimeConfig: {
        endpoint: gatewayUrl,
        systemPrompt: 'CINDY_HOST_IDENTITY_CANARY' + (bridgeMode === 'plugins' ? '\n\n' + piSystemPrompt : ''),
        answerDeliveryPrompt: 'CINDY_ANSWER_DELIVERY_CANARY',
      },
      getGhostRosterPrompt: () => 'WORKDIR_GHOST_ROSTER_CANARY',
      binaryPath: PI_BINARY,
      logger,
      turnChangeCapture: {
        beforeKnownFileWrite: async () => {},
        noteOpaqueWrite: (input) => opaqueTurnCaptures.push(input),
      },
      capabilityAdditions: {
        availableModels: [
          { id: 'pi-test-model', displayName: 'Pi Test', contextWindow: 200_000, efforts: [], defaultEffort: null },
        ],
      },
      resolvePiGatewayModelApi: () => 'anthropic-messages',
      resolvePiAgentHome: () => agentHome,
      preparePiExtraSpawnConfig: async (_providers, ctx): Promise<PiExtraSpawnConfig> => {
        if (bridgeMode === 'plugins') return {
          mcpBridge: { token: MCP_TOKEN, servers: [{ name: 'cindy', url: mcpUrl + '/plugins' }] },
        };
        if (bridgeMode === 'controls') return {
          mcpBridge: { token: MCP_TOKEN, servers: [{ name: 'cindy_helper', url: mcpUrl + '/controls' }] },
        };
        if (bridgeMode === 'recovery') {
          const server = { name: 'recovery', url: mcpUrl + '/recovery' };
          return {
            mcpBridge: { token: MCP_TOKEN, servers: [server, server, {
              name: 'peer', url: server.url, remote: {
                headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
                startupTimeoutMs: 1_000, requestTimeoutMs: 5_000,
              },
            }] },
            mcpEnv: { CINDY_PI_REMOTE_MCP_SECRET_0: `Bearer ${REMOTE_BEARER}` },
          };
        }
        if (bridgeMode === 'remote') {
          return {
            mcpBridge: {
              token: 'must-not-be-sent-to-remote',
              servers: [{
                name: 'cindy_echo',
                url: mcpUrl,
                remote: {
                  headerEnvVars: {
                    authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0',
                    'x-api-key': 'CINDY_PI_REMOTE_MCP_SECRET_1',
                  },
                  startupTimeoutMs: 1_000,
                  requestTimeoutMs: 5_000,
                },
              }],
            },
            mcpEnv: {
              CINDY_PI_REMOTE_MCP_SECRET_0: `Bearer ${REMOTE_BEARER}`,
              CINDY_PI_REMOTE_MCP_SECRET_1: REMOTE_API_KEY,
            },
          };
        }
        if (bridgeMode === 'remote-sse') {
          return {
            mcpBridge: {
              token: '',
              servers: [{
                name: 'cindy_echo',
                url: `${mcpUrl}/persistent-sse`,
                remote: {
                  headerEnvVars: {
                    authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0',
                    'x-api-key': 'CINDY_PI_REMOTE_MCP_SECRET_1',
                  },
                  startupTimeoutMs: 50,
                  requestTimeoutMs: 1_000,
                },
              }],
            },
            mcpEnv: {
              CINDY_PI_REMOTE_MCP_SECRET_0: `Bearer ${REMOTE_BEARER}`,
              CINDY_PI_REMOTE_MCP_SECRET_1: REMOTE_API_KEY,
            },
          };
        }
        if (bridgeMode === 'remote-paginated') {
          return {
            mcpBridge: {
              token: '',
              servers: [{
                name: 'cindy_echo',
                url: `${mcpUrl}/paginated`,
                remote: {
                  headerEnvVars: {
                    authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0',
                    'x-api-key': 'CINDY_PI_REMOTE_MCP_SECRET_1',
                  },
                  startupTimeoutMs: 1_000,
                  requestTimeoutMs: 1_000,
                },
              }],
            },
            mcpEnv: {
              CINDY_PI_REMOTE_MCP_SECRET_0: `Bearer ${REMOTE_BEARER}`,
              CINDY_PI_REMOTE_MCP_SECRET_1: REMOTE_API_KEY,
            },
          };
        }
        if (bridgeMode === 'remote-failures') {
          return {
            mcpBridge: {
              token: '',
              servers: [
                {
                  name: 'rejecting_remote',
                  url: `${mcpUrl}/reject`,
                  remote: {
                    headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
                    startupTimeoutMs: 1_000,
                    requestTimeoutMs: 1_000,
                  },
                },
                {
                  name: 'slow_remote',
                  url: `${mcpUrl}/slow`,
                  remote: {
                    headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
                    startupTimeoutMs: 50,
                    requestTimeoutMs: 5_000,
                  },
                },
                {
                  name: 'stalling_body_remote',
                  url: `${mcpUrl}/stall-body`,
                  remote: {
                    headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
                    startupTimeoutMs: 50,
                    requestTimeoutMs: 5_000,
                  },
                },
                {
                  name: 'paginated_timeout_remote',
                  url: `${mcpUrl}/paginated-timeout`,
                  remote: {
                    headerEnvVars: { authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
                    startupTimeoutMs: 200,
                    requestTimeoutMs: 5_000,
                  },
                },
              ],
            },
            mcpEnv: { CINDY_PI_REMOTE_MCP_SECRET_0: `Bearer ${REMOTE_BEARER}` },
          };
        }
        if (bridgeMode === 'orca') {
          return {mcpBridge: {token: MCP_TOKEN, servers: [{name: 'cindy_orca', url: `${mcpUrl}/orca?session=${encodeURIComponent(ctx?.sessionId ?? '')}`}]}};
        }
        if (bridgeMode === 'local-multi') {
          const sessionQuery = ctx?.sessionId
            ? `?session=${encodeURIComponent(ctx.sessionId)}`
            : '';
          return {
            mcpBridge: {
              token: MCP_TOKEN,
              servers: [
                { name: 'cindy_workspace', url: `${mcpUrl}/workspace${sessionQuery}` },
                { name: 'cindy_contacts', url: `${mcpUrl}/contacts${sessionQuery}` },
                { name: 'cindy_helper', url: `${mcpUrl}/helper${sessionQuery}` },
              ],
            },
          };
        }
        if (bridgeMode === 'bot-memory') {
          const sessionQuery = ctx?.sessionId
            ? `?session=${encodeURIComponent(ctx.sessionId)}`
            : '';
          return {
            mcpBridge: {
              token: MCP_TOKEN,
              servers: [{ name: 'cindy_memory', url: `${mcpUrl}/memory${sessionQuery}` }],
              botMemoryFacade: true,
            },
          };
        }
        return {
          mcpBridge: {
            token: MCP_TOKEN,
            servers: [
              {
                name: 'cindy_echo',
                url: ctx?.sessionId
                  ? `${mcpUrl}?session=${encodeURIComponent(ctx.sessionId)}`
                  : mcpUrl,
              },
            ],
          },
        };
      },
      ...overrides,
    };
  }

  async function runOneTurn(
    permissionMode: 'ask' | 'bypassPermissions',
    resolver: (req: InteractionRequest) => Promise<InteractionDecision>,
    bridgeMode:
        | 'plugins' | 'controls' | 'local' | 'orca' | 'local-multi' | 'bot-memory' | 'remote' | 'remote-sse' | 'remote-paginated' | 'recovery' = 'local',
    prompt = 'call the echo tool',
    localHostOnly: boolean | 'native' = false,
    sessionId = `mcp-itest-${permissionMode}`,
    overrides: Partial<AgentDeps> = {},
  ): Promise<{
    events: AgentEvent[];
    permissionAsked: boolean;
    requestBodies: string[];
    requests: Array<Record<string, unknown>>;
  }> {
    const agent = new PiAgent(buildDeps(bridgeMode, noopLogger, overrides));
    const cwd = mkdtempSync(path.join(tmpdir(), 'pi-mcp-cwd-'));
    const requestStart = modelRequests.length;
    const requestBodyStart = modelRequestBodies.length;
    let handle: AgentSessionHandle | null = null;
    let permissionAsked = false;
    try {
      handle = await agent.startSession({
        sessionId,
        workingDir: cwd,
        model: 'pi-test-model',
        permissionMode,
        ...(localHostOnly ? {
          [LOCAL_AGENT_CLIENT]: { url: mcpUrl, token: MCP_TOKEN, hostToolsOnly: localHostOnly === true, mcpName: 'calendar' },
          userPrompt: 'CLIENT_INSTRUCTIONS_CANARY',
          makerMemoryEnabled: false,
          makerMemoryIndexSnapshot: 'PRIVATE_MEMORY_INDEX_CANARY',
        } : {}),
      });
      handle.setInteractionResolver(async (req) => {
        if (req.kind === 'permission') permissionAsked = true;
        return resolver(req);
      });
      const events: AgentEvent[] = [];
      const done = (async () => {
        for await (const ev of handle!.events()) {
          events.push(ev);
          if (ev.type === 'done') break;
        }
      })();
      await handle.send({ type: 'user', content: prompt });
      await done;
      return {
        events,
        permissionAsked,
        requestBodies: modelRequestBodies.slice(requestBodyStart),
        requests: modelRequests.slice(requestStart),
      };
    } finally {
      await handle?.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  it.each(['ask', 'bypassPermissions'] as const)('corrects plugin wrappers without dispatching or approving invalid calls (%s)', { timeout: 90_000 }, async mode => {
    pluginWireCalls.length = 0;
    const approvals: Array<{ toolName: string; input: unknown }> = [];
    const { requests } = await runOneTurn(mode, async request => {
      if (request.kind === 'permission') approvals.push({ toolName: request.toolName, input: request.input });
      return { kind: 'permission', behavior: 'allow' };
    }, 'plugins', 'correct plugin gateway arguments', false, 'plugin-correction-' + mode);
    expect(pluginWireCalls).toEqual([
      { name: 'ghost_info', arguments: { ghost_id: 'calendar', namespace: null } },
      { name: 'ghost_call', arguments: {
        ghost_id: 'calendar', tool: 'call_tool', args: { name: 'list_calendars', args: { include_hidden: false } },
      } },
    ]);
    expect(approvals).toEqual(mode === 'ask' ? pluginWireCalls.map(call => ({
      toolName: 'mcp__cindy__' + call.name, input: call.arguments,
    })) : []);
    const errors = requests.flatMap(request => (request.messages as any[]).flatMap(message =>
      (Array.isArray(message.content) ? message.content : []).filter((block: any) => block.type === 'tool_result' && block.is_error)));
    expect(errors.some(block => JSON.stringify(block).includes('args.ghost_id'))).toBe(true);
    expect(errors.some(block => JSON.stringify(block).includes('args.tool'))).toBe(true);
    expect(errors.every(block => JSON.stringify(block).includes('Expected args schema'))).toBe(true);
    expect(latestToolResultContent(requests.at(-1)!)).toContain('CALENDARS[primary]');
    expect((requests[0].system as Array<{ text?: string }>).map(part => part.text ?? '').join('\n'))
      .toContain(piSystemPrompt.trim());
    for (const request of requests) {
      expect(request.tools).toEqual(requests[0].tools);
      expect(request.system).toEqual(requests[0].system);
    }
  });

  it('gates direct ghost_call with one snapshot scan and preserves gateway fallback', { timeout: 120_000 }, async () => {
    const approvals: string[] = [];
    pluginWireCalls.length = 0;
    const zeroSpy = vi.fn(() => ({ prompt: '', visibleCount: 0 }));
    const zero = await runOneTurn('ask', async req => { if (req.kind === 'permission') approvals.push(req.toolName); return { kind: 'permission', behavior: 'allow' }; }, 'plugins', 'correct plugin gateway arguments', false, 'direct-ghost-zero', { getGhostRosterSnapshot: zeroSpy });
    expect(zeroSpy).toHaveBeenCalledTimes(1);
    const zeroTools = (zero.requests[0]?.tools ?? []) as Array<{ name?: string }>;
    expect(zeroTools.some((tool) => tool.name === 'mcp__cindy__ghost_call')).toBe(false);
    expect(pluginWireCalls.some((call: any) => call.tool === 'ghost_call' || call.name === 'ghost_call')).toBe(true);
    expect(approvals).toContain('mcp__cindy__ghost_call');
    const oneSpy = vi.fn(() => ({ prompt: 'WORKDIR_GHOST_ROSTER_CANARY', visibleCount: 1 }));
    const one = await runOneTurn('ask', async () => ({ kind: 'permission', behavior: 'allow' }), 'plugins', 'call the calendar plugin without the gateway', false, 'direct-ghost-one', { getGhostRosterSnapshot: oneSpy });
    expect(oneSpy).toHaveBeenCalledTimes(1);
    const oneTools = (one.requests[0]?.tools ?? []) as Array<{ name?: string }>;
    expect(oneTools.some((tool) => tool.name === 'mcp__cindy__ghost_call')).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(oneTools), 'utf8')).toBeGreaterThan(Buffer.byteLength(JSON.stringify(zeroTools), 'utf8'));
  });

  it('fails open to direct ghost_call when roster snapshot throws', { timeout: 120_000 }, async () => {
    const diagnostics: Array<{ message: string; ctx?: Record<string, unknown> }> = [];
    const throwingSpy = vi.fn(() => {
      const cause = Object.assign(new Error('sensitive path C:\\Users\\alice\\private\\project'), { code: 'ENOENT' });
      throw Object.assign(new AggregateError([cause], 'sensitive aggregate C:\\Users\\alice\\private\\project'), { code: 'EACCES' });
    });
    const result = await runOneTurn('ask', async () => ({ kind: 'permission', behavior: 'allow' }), 'plugins', 'call the calendar plugin without the gateway', false, 'direct-ghost-throw', {
      getGhostRosterSnapshot: throwingSpy,
      logger: recordingLogger(diagnostics),
    });
    expect(result.events.some((event) => event.type === 'done')).toBe(true);
    const tools = (result.requests[0]?.tools ?? []) as Array<{ name?: string }>;
    expect(tools.some((tool) => tool.name === 'mcp__cindy__ghost_call')).toBe(true);
    const warning = diagnostics.find(entry => entry.message.startsWith('pi ghost roster snapshot failed'));
    expect(warning?.ctx).toMatchObject({ errorName: 'AggregateError', errorCode: 'EACCES' });
    expect(JSON.stringify(warning?.ctx)).toContain('ENOENT');
    expect(JSON.stringify(warning?.ctx)).not.toContain('C:\\Users\\alice\\private\\project');
  });

  it('fails open to direct ghost_call when installation scan is incomplete', { timeout: 120_000 }, async () => {
    const result = await runOneTurn('ask', async () => ({ kind: 'permission', behavior: 'allow' }), 'plugins', 'call the calendar plugin without the gateway', false, 'direct-ghost-incomplete', {
      getGhostRosterSnapshot: () => ({ prompt: '', visibleCount: null }),
    });
    const tools = (result.requests[0]?.tools ?? []) as Array<{ name?: string }>;
    expect(tools.some(tool => tool.name === 'mcp__cindy__ghost_call')).toBe(true);
  });

  it('calls plugin tools directly through mcp__cindy__ghost_call with the gateway permission identity', { timeout: 90_000 }, async () => {
    pluginWireCalls.length = 0;
    const approvals: Array<{ toolName: string; input: unknown }> = [];
    const { requests } = await runOneTurn('ask', async request => {
      if (request.kind === 'permission') approvals.push({ toolName: request.toolName, input: request.input });
      return { kind: 'permission', behavior: 'allow' };
    }, 'plugins', 'call the calendar plugin without the gateway', false, 'plugin-direct-ghost-call');
    const call = { ghost_id: 'calendar', tool: 'call_tool', args: { name: 'list_calendars', args: { include_hidden: false } } };
    const toolNames = (requests[0].tools as Array<{ name: string }>).map(tool => tool.name);
    expect(toolNames).toContain('mcp__cindy__ghost_call');
    const system = (requests[0].system as Array<{ text?: string }>).map(part => part.text ?? '').join('\n');
    const promptedTool = system.match(/When the top-level tool (\S+) is available, call plugin tools with it directly/)?.[1];
    expect(toolNames).toContain(promptedTool);
    expect(system).not.toContain('not top-level Pi tools');
    expect(pluginWireCalls).toEqual([{ name: 'ghost_call', arguments: call }]);
    expect(approvals).toEqual([{ toolName: 'mcp__cindy__ghost_call', input: call }]);
    expect(latestToolResultContent(requests.at(-1)!)).toContain('CALENDARS[primary]');
    expect(requests).toHaveLength(2);
  });

  it('registers and removes an HTTP server through the native tool catalog', { timeout: 30_000 }, async () => {
    const packageRoot = path.join(agentHome, 'catalog-user-package');
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: 'catalog-fixture', version: '1.0.0', pi: { extensions: ['index.mjs'] } }));
    writeFileSync(path.join(packageRoot, 'index.mjs'), 'export default function () {}');
    const diagnostics: Array<{ message: string; ctx?: Record<string, unknown> }> = [];
    const handle = await new PiAgent({ ...buildDeps('local', recordingLogger(diagnostics)), resolvePiNativePackagePaths: async () => [packageRoot] }).startSession({ sessionId: 'native-mcp-catalog', workingDir: agentHome,
      model: 'pi-test-model', permissionMode: 'bypassPermissions' });
    try {
      const initialized = (async () => { for await (const event of handle.events()) {
        if (event.type === 'error') throw new Error(JSON.stringify(event.data));
        if (event.type === 'done') return;
      } })();
      await handle.send({ type: 'user', content: 'initialize the native MCP catalog' });
      await initialized;
      expect(await handle.callNativeToolCatalog!('registerMcpServer', ['catalog_native', {
        url: mcpUrl, headers: { Authorization: `Bearer ${MCP_TOKEN}` }, exposure: 'direct',
      }])).toBeNull();
      await vi.waitFor(async () => {
        const tools = await handle.callNativeToolCatalog!('getAllTools', []) as Array<{ name: string; parameters?: unknown }>;
        expect(tools.find(tool => tool.name === 'mcp__catalog_native__echo')?.parameters,
          JSON.stringify({ tools: tools.map(tool => tool.name), diagnostics }))
          .toMatchObject({ properties: { text: { type: 'string' } } });
      }, { timeout: 5000 });
      expect(await handle.callNativeToolCatalog!('getActiveTools', [])).toContain('mcp__catalog_native__echo');
      expect(await handle.callNativeToolCatalog!('unregisterMcpServer', ['catalog_native'])).toBeNull();
      expect(await handle.callNativeToolCatalog!('getActiveTools', [])).not.toContain('mcp__catalog_native__echo');
    } finally { await handle.close(); }
  });

  it.each([1, 2, 0])('executes projected buddy calls through real Pi with a scripted model (%s recipients)', { timeout: 90_000 }, async recipients => {
    buddyReferenceDeliveries.length = 0;
    const count = recipients || 2;
    const chips = Array.from({ length: count }, (_, index) => {
      const botId = `buddy-reference-fixture-${index}`;
      return { botId, href: buildBotReferenceHref(botId) };
    });
    const text = chips.map(chip => `[Buddy](${chip.href})`).join(' ') +
      (recipients ? ' Send each buddy a short greeting.' : ' Only report their status.');
    const agentReferences = chips.map(chip => {
      const wire = `[Buddy](${chip.href})`;
      return { kind: 'bot' as const, start: text.indexOf(wire), end: text.indexOf(wire) + wire.length,
        ...chip, name: 'Fixture buddy', hostSnapshot: { availability: 'ready' as const, activity: 'idle' as const,
          activeDelegations: 0, mainSessionId: chip.botId } };
    });
    const prompt = projectAgentFacingText({ text, agentReferences, sendToSession: { agentKind: 'pi', supportsRemote: false } });
    const approvals: string[] = [];
    const { requests } = await runOneTurn('ask', async request => {
      if (request.kind === 'permission') approvals.push(request.toolName);
      return { kind: 'permission', behavior: 'allow' };
    }, 'controls', prompt, false, `buddy-reference-fixture-caller-${recipients}`);
    expect(buddyReferenceDeliveries).toEqual(chips.slice(0, recipients).map(chip => ({
      targetSessionId: chip.botId, message: 'Isolated fixture greeting',
    })));
    expect(approvals).toEqual(Array.from({ length: recipients }, () => 'mcp__cindy_helper__call_tool'));
    if (recipients) expect(latestToolResultContent(requests.at(-1)!)).toContain('queued');
  });

  it('discovers and dispatches a managed terminal job through the real Pi gateway', { timeout: 90_000 }, async () => {
    terminalCalls.length = 0;
    const approvals: string[] = [];
    const { requests } = await runOneTurn('ask', async request => {
      if (request.kind === 'permission') approvals.push(request.toolName);
      return { kind: 'permission', behavior: 'allow' };
    }, 'controls', 'discover managed terminal jobs', false, 'terminal-job');
    expect(latestToolResultContent(requests[1])).toContain('list_tools');
    expect(JSON.parse(latestToolResultContent(requests[3])).items)
      .toContainEqual(expect.objectContaining({ key: 'native.terminal_start' }));
    expect(JSON.parse(latestToolResultContent(requests[4])).tool.inputSchema.properties.mode.const).toBe('job');
    expect(terminalCalls).toEqual([{ sessionId: 'control-owner', name: 'terminal_start',
      args: { mode: 'job', program: { command: 'node', args: ['-v'] } } }]);
    expect(approvals).toContain('mcp__cindy_helper__call_tool');
    expect(JSON.parse(latestToolResultContent(requests.at(-1)!))).toMatchObject({ ok: true, job: { id: 'bg-pi', status: 'running' } });
  });

  it.each([
    ['args2', 'ask'], ['args2', 'bypassPermissions'], ['args_level', 'ask'],
  ] as const)('delivers only the corrected buddy reply after %s (%s)', { timeout: 90_000 }, async (key, mode) => {
    buddyReferenceDeliveries.length = 0;
    buddyWireCalls.length = 0;
    const approvals: unknown[] = [];
    const { requests } = await runOneTurn(mode, async request => {
      if (request.kind === 'permission') approvals.push(request.input);
      return { kind: 'permission', behavior: 'allow' };
    }, 'controls', 'retry buddy reply after ' + key, false, 'buddy-retry-' + key + '-' + mode);
    const corrected = { name: 'send_to_session', args: { target_session_id: 'buddy-reference-fixture-0', message: 'ok' } };
    expect(latestToolResultContent(requests[2])).toMatch(/send_to_session.*args[.]args/);
    expect(latestToolResultContent(requests[2])).toContain(`Received args.${key} instead of args.args.`);
    expect(buddyWireCalls).toEqual([corrected]);
    expect(approvals).toEqual(mode === 'ask' ? [corrected] : []);
    expect(buddyReferenceDeliveries).toEqual([{ targetSessionId: 'buddy-reference-fixture-0', message: 'ok' }]);
    expect(latestToolResultContent(requests.at(-1)!)).toContain('queued');
  });

  it('discovers and calls Cindy controls through the real Pi gateway', { timeout: 90_000 }, async () => {
    controlCalls.length = 0; controlSize = 16;
    const approvals: string[] = [];
    const { requests, events } = await runOneTurn('ask', async request => {
      if (request.kind === 'permission') approvals.push(request.toolName);
      return { kind: 'permission', behavior: 'allow' };
    }, 'controls', 'discover Cindy controls', false, 'controls-first-use');
    const gatewayMiss = JSON.parse(latestToolResultContent(requests[1]));
    expect.soft(gatewayMiss).toMatchObject({ ok: true, tools: [], total: 0, hint: expect.stringMatching(/Omit query.*server/) });
    const firstSchema = JSON.parse(latestToolResultContent(requests[2]));
    expect(firstSchema.tools[0].inputSchema.properties).toHaveProperty('query');
    const helperMiss = JSON.parse(latestToolResultContent(requests[3]));
    expect.soft(helperMiss).toMatchObject({ ok: true, items: [], total: 0, complete: true, nextCursor: null,
      hint: expect.stringMatching(/list_tools\(\{category\}\).*list_tools\(\{name\}\)/) });
    const search = JSON.parse(latestToolResultContent(requests[4]));
    expect(search.items).toContainEqual(expect.objectContaining({ key: 'appearance.wallpaper', availability: 'available' }));
    expect(search).not.toHaveProperty('hint');
    expect(controlCalls).toEqual([
      { callerSessionId: 'control-owner', operation: 'update', section: 'appearance', patch: { uiSize: 17 } },
      { callerSessionId: 'control-owner', operation: 'get', section: 'appearance' },
    ]);
    expect(latestToolResultContent(requests.at(-1)!)).toContain('17');
    expect(approvals).toContain('mcp__cindy_helper__call_tool');
    expect(events.some(event => event.type === 'text' && (event.data as { text?: string }).text?.includes('Controls verified'))).toBe(true);
  });

  it('calls screenshot handoff directly with its real MCP permission identity', { timeout: 90_000 }, async () => {
    handoffCalls.length = 0;
    const approvals: string[] = [];
    const { requests } = await runOneTurn('ask', async request => {
      if (request.kind === 'permission') approvals.push(request.toolName);
      return { kind: 'permission', behavior: 'allow' };
    }, 'controls', 'hand off simulator QR directly', false, 'input-handoff-first-use');
    expect(handoffCalls).toEqual([{ purpose: 'Scan to sign in', image: 'simulator-qr.png' }]);
    expect(approvals).toEqual(['mcp__cindy_helper__request_input_handoff']);
    expect(latestToolResultContent(requests.at(-1)!)).toContain('image-handoff');
    expect(requests).toHaveLength(2);
  });

  it.each(['disconnect', 'expired', 'sse-eof'] as const)('recovers MCP %s through real Pi without replaying a write', { timeout: 90_000 }, async (mode) => {
    recoveryMode = mode;
    recoveryWrites = 0;
    recoveryCalls.length = 0;
    recoveryHandshakes.length = 0;
    peerHandshakes = 0;
    recoveryDeletes = 0;
    const approvals: string[] = [];
    const { requestBodies } = await runOneTurn('ask', async (req) => {
      if (req.kind === 'permission') approvals.push(req.toolName);
      return { kind: 'permission', behavior: 'allow' };
    }, 'recovery', 'recover MCP transport', false, 'recovery-' + mode);
    expect(recoveryCalls).toEqual(['write', 'inspect']);
    expect(peerHandshakes).toBe(1);
    expect(recoveryHandshakes).toEqual([undefined, undefined]);
    expect(recoveryWrites).toBe(mode === 'expired' ? 0 : 1);
    expect(recoveryDeletes).toBe(1);
    expect(approvals.filter(name => name === 'mcp__recovery__echo')).toHaveLength(2);
    expect(requestBodies.at(-1)).toContain('not replayed');
    expect(requestBodies.at(-1)).toContain('writes=' + recoveryWrites);
  });

  it('preserves new_worktree and spawn metadata through the dynamic Orca MCP gateway', {timeout: 90_000}, async () => {
    orcaCalls.length = 0;
    const approvals: Array<{toolName: string; input: unknown}> = [];
    const {requests, permissionAsked} = await runOneTurn('ask', async req => {
      if (req.kind === 'permission') approvals.push({toolName: req.toolName, input: req.input});
      return {kind: 'permission', behavior: 'allow'};
    }, 'orca', 'create an Orca worktree worker');
    const args = {role: 'developer', agent: 'pi', label: 'dev', working_dir: '/repo/apps/web', new_worktree: {source_branch: 'release'}};
    expect(orcaCalls).toEqual([args]);
    expect(permissionAsked).toBe(true);
    expect(approvals).toContainEqual({toolName: 'mcp__cindy_orca__create_worker', input: args});
    const schema = JSON.parse(latestToolResultContent(requests[1] ?? {}));
    expect(schema.tools[0].inputSchema.properties.new_worktree.properties.source_branch.type).toBe('string');
    const output = latestToolResultContent(requests[2] ?? {});
    expect(output).toContain('/new/checkout/apps/web');
    expect(output).toContain('cindy/new');
    const startupNames = (requests[0]?.tools as Array<{name: string}>).map(tool => tool.name);
    expect(startupNames).not.toContain('mcp__cindy_orca__create_worker');
  });

  it('local client tool isolation exposes only the client gateway and executes its tool', { timeout: 90_000 }, async () => {
    echoCalls.length = 0;
    const { requests, events, requestBodies } = await runOneTurn('bypassPermissions', async () => ({kind:'permission',behavior:'allow'}), 'local', 'local host tool isolation', true);
    const system = JSON.stringify(requests[0].system);
    for (const segment of ['CINDY_HOST_IDENTITY_CANARY', 'CINDY_ANSWER_DELIVERY_CANARY', 'CLIENT_INSTRUCTIONS_CANARY', 'WORKDIR_GHOST_ROSTER_CANARY'])
      expect(system).toContain(segment);
    expect(requests.every(request => JSON.stringify(request.system) === system)).toBe(true);
    expect(requestBodies.join('')).not.toContain('PRIVATE_MEMORY_INDEX_CANARY');
    expect((requests[0].tools as Array<{name:string}>).map(t=>t.name).sort()).toEqual(['cindy_mcp_call_tool','cindy_mcp_list_tools']);
    expect(echoCalls.map(c=>c.text)).toEqual(['hello-pi']);
    expect(events.some(e=>e.type==='text' && (e.data as {text?:string}).text?.includes('Client tool complete'))).toBe(true);
  });

  it('keeps native Pi tools when an application explicitly selects native execution', { timeout: 90_000 }, async () => {
    echoCalls.length = 0;
    const { requests, requestBodies } = await runOneTurn('bypassPermissions', async () => ({ kind: 'permission', behavior: 'allow' }), 'local', 'local host tool isolation', 'native');
    const tools = (requests[0].tools as Array<{ name: string }>).map(tool => tool.name);
    expect(tools).toContain('bash'); expect(tools).toContain('read');
    expect(echoCalls.map(call => call.text)).toEqual(['hello-pi']);
    const system = JSON.stringify(requests[0].system);
    for (const segment of ['CINDY_HOST_IDENTITY_CANARY', 'CINDY_ANSWER_DELIVERY_CANARY', 'CLIENT_INSTRUCTIONS_CANARY', 'WORKDIR_GHOST_ROSTER_CANARY'])
      expect(system).toContain(segment);
    expect(requests.every(request => JSON.stringify(request.system) === system)).toBe(true);
    expect(requestBodies.join('')).not.toContain('PRIVATE_MEMORY_INDEX_CANARY');
  });

  it(
    'ask + allow: 模型经桥调 cindy 工具 → 触发权限询问 → 放行 → 工具执行 → 最终 text 含回显',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      seenMcpUrls.length = 0;
      opaqueTurnCaptures.length = 0;
      const { events, permissionAsked, requestBodies, requests } = await runOneTurn('ask', async (req) => {
        expect(req.kind).toBe('permission');
        if (req.kind === 'permission') {
          expect(req.toolName).toBe('mcp__cindy_echo__echo');
          expect(req.input).toEqual({ text: 'hello-pi' });
        }
        return { kind: 'permission', behavior: 'allow' };
      });

      expect(permissionAsked).toBe(true);
      expect(echoCalls.length).toBeGreaterThan(0);
      expect(echoCalls[0]?.text).toBe('hello-pi');
      await waitFor(() => opaqueTurnCaptures.length === 1);
      expect(opaqueTurnCaptures[0]).toMatchObject({
        sessionId: 'mcp-itest-ask',
        provider: 'pi',
      });
      expect(requestBodies[1]).toContain('cindy_echo');
      expect(requestBodies[1]).toContain('Echo text back in uppercase');
      expect(requestBodies[1]).not.toContain('inputSchema');
      expect(requestBodies[2]).toContain('inputSchema');
      expect(requestBodies[2]).toContain('"required"');
      expect(requestBodies[2]).toContain('"text"');

      const firstTools = requests[0]?.tools as Array<{ name?: string }> | undefined;
      const firstToolNames = firstTools?.map((tool) => tool.name) ?? [];
      expect(firstToolNames).toContain('cindy_mcp_list_tools');
      expect(firstToolNames).toContain('cindy_mcp_call_tool');
      expect(firstToolNames).not.toContain('mcp__cindy_echo__echo');
      expect(firstToolNames.filter((name) => name?.startsWith('cindy_mcp_'))).toEqual([
        'cindy_mcp_list_tools',
        'cindy_mcp_call_tool',
      ]);

      expect(seenMcpUrls.length).toBeGreaterThan(0);
      expect(seenMcpUrls.every((u) => u.includes('session=mcp-itest-ask'))).toBe(true);

      const finalText = events
        .filter((e) => e.type === 'text')
        .map((e) => e.data as { text: string; isFinal?: boolean })
        .filter((d) => d.isFinal)
        .map((d) => d.text)
        .join('');
      expect(finalText).toContain('ECHO[hello-pi]');
    },
  );

  it.each(['success', 'failure', 'rich-failure'] as const)(
    'preserves MCP structured %s data in the real Pi model request',
    { timeout: 90_000 },
    async (scenario) => {
      const { requests, events } = await runOneTurn('bypassPermissions',
        async () => ({ kind: 'permission', behavior: 'allow' }), 'local-multi',
        'verify MCP structured result ' + (scenario === 'failure' ? 'structured failure'
          : scenario === 'rich-failure' ? 'rich failure' : 'success'));
      expect(requests).toHaveLength(3);
      const messages = requests.at(-1)!.messages as Array<{ content: Array<Record<string, unknown>> }>;
      const result = messages.flatMap(message => message.content).filter(block => block.type === 'tool_result').at(-1)!;
      expect(JSON.stringify(result.content)).toContain('MCP_STRUCTURED_MODEL_CANARY');
      expect(Boolean(result.is_error)).toBe(scenario !== 'success');
      const toolResult = events.filter(event => event.type === 'tool_result_full').at(-1)!;
      expect((toolResult.data as { isError: boolean }).isError).toBe(scenario !== 'success');
      if (scenario === 'rich-failure') {
        if (Array.isArray(result.content)) {
          const blocks = result.content as Array<Record<string, unknown>>;
          expect(blocks.map(block => block.type)).toEqual(['text', 'image', 'text', 'text']);
          expect(blocks[0].text).toBe('Screenshot of the failing input');
          expect(blocks[1].source).toMatchObject({ type: 'base64', media_type: 'image/png' });
          expect(blocks[2].text).toBe('Correct the highlighted field');
        } else {
          expect(result.content).toContain('Screenshot of the failing input');
          expect(result.content).toContain('Correct the highlighted field');
          const containing = messages.find(message => message.content.includes(result))!;
          const images = containing.content.slice(containing.content.indexOf(result) + 1)
            .filter(block => block.type === 'image');
          expect(images).toHaveLength(1);
          expect(images[0].source).toMatchObject({ type: 'base64', media_type: 'image/png',
            data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aifoAAAAASUVORK5CYII=' });
        }
      }
      expect(JSON.stringify(requests)).not.toContain('MCP_CLIENT_ONLY_CANARY');
    },
  );

  it(
      "finds teammates through a typed tool directly without MCP discovery",
      { timeout: 90_000 },
    async () => {
        teammateLookupCalls.length = 0;
      const permissions: Array<{ toolName: string; input: unknown }> = [];
      const { events, requests } = await runOneTurn(
        'ask',
        async (req) => {
          if (req.kind === 'permission') {
            permissions.push({ toolName: req.toolName, input: req.input });
          }
          return { kind: 'permission', behavior: 'allow' };
        },
        'local-multi',
          "run direct teammate lookup",
        );

      expect(teammateLookupCalls).toEqual([{}]);
      expect(permissions).toEqual([{ toolName: "mcp__cindy_helper__list_agents", input: {} }]);
      const startupToolNames = (requests[0]?.tools as Array<{ name?: string }> | undefined)
        ?.map((tool) => tool.name) ?? [];
      expect(startupToolNames).toContain("list_agents");
      expect(startupToolNames).toContain('cindy_mcp_list_tools');
      expect(requests).toHaveLength(2);
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain("teammates listed");
    },
  );

  it(
    'writes Bot Memory through one typed tool without nested MCP discovery',
    { timeout: 90_000 },
    async () => {
      botMemoryCalls.length = 0;
      const permissions: Array<{ toolName: string; input: unknown }> = [];
      const { events, requests } = await runOneTurn(
        'ask',
        async (req) => {
          if (req.kind === 'permission') {
            permissions.push({ toolName: req.toolName, input: req.input });
          }
          return { kind: 'permission', behavior: 'allow' };
        },
        'bot-memory',
        'write direct Bot memory',
      );

      expect(botMemoryCalls).toEqual([{
        name: 'memory_write',
        args: {
          type: 'user',
          name: 'preferred_name',
          title: 'Preferred name',
          description: 'The name the user prefers in conversation.',
          body: 'The user prefers to be called Chris.',
        },
      }]);
      expect(permissions).toEqual([{
        toolName: 'mcp__cindy_memory__call_tool',
        input: botMemoryCalls[0],
      }]);
      const startupToolNames = (requests[0]?.tools as Array<{ name?: string }> | undefined)
        ?.map((tool) => tool.name) ?? [];
      expect(startupToolNames).toContain('bot_memory');
      expect(startupToolNames).toContain('cindy_mcp_list_tools');
      expect(startupToolNames).not.toContain('mcp__cindy_memory__call_tool');
      expect(requests).toHaveLength(2);
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('remembered through Bot Memory');
    },
  );

  it(
    'keeps review and atomic consolidation on the typed Bot Memory path',
    { timeout: 90_000 },
    async () => {
      botMemoryCalls.length = 0;
      const { requests } = await runOneTurn(
        'bypassPermissions',
        async () => ({ kind: 'permission', behavior: 'deny' }),
        'bot-memory',
        'maintain Bot memory',
      );

      expect(botMemoryCalls).toEqual([
        { name: 'memory_review', args: {} },
        {
          name: 'memory_consolidate',
          args: {
            sources: ['user_old-name.md', 'user_preferred-name.md'],
            target: {
              type: 'user',
              name: 'preferred_name',
              title: 'Preferred name',
              description: 'The user\'s current preferred name.',
              body: 'The user prefers to be called Chris.',
            },
          },
        },
      ]);
      expect(requests).toHaveLength(3);
    },
  );

  it(
    'executes five real tools across two MCP servers in one Pi workflow without mixing same-name tools',
    { timeout: 90_000 },
    async () => {
      statusCalls.length = 0;
      sumCalls.length = 0;
      configureCalls.length = 0;
      workspaceLookupCalls.length = 0;
      contactsLookupCalls.length = 0;
      seenMcpUrls.length = 0;
      const permissionRequests: Array<{ toolName: string; input: unknown }> = [];

      const { events, requestBodies, requests } = await runOneTurn(
        'ask',
        async (req) => {
          expect(req.kind).toBe('permission');
          if (req.kind === 'permission') {
            permissionRequests.push({ toolName: req.toolName, input: req.input });
          }
          return { kind: 'permission', behavior: 'allow' };
        },
        'local-multi',
        'run the multi command MCP workflow',
      );

      expect(statusCalls).toEqual([{}]);
      expect(sumCalls).toEqual([{ values: [3, 5, 8] }]);
      expect(configureCalls).toEqual([{ options: { retries: 2, flags: ['safe', 'fast'] } }]);
      expect(workspaceLookupCalls).toEqual([{ query: 'release-notes' }]);
      expect(contactsLookupCalls).toEqual([{ query: 'Ada' }]);
      expect(permissionRequests).toEqual([
        { toolName: 'mcp__cindy_workspace__status', input: {} },
        { toolName: 'mcp__cindy_workspace__sum', input: { values: [3, 5, 8] } },
        {
          toolName: 'mcp__cindy_workspace__configure',
          input: { options: { retries: 2, flags: ['safe', 'fast'] } },
        },
        { toolName: 'mcp__cindy_workspace__lookup', input: { query: 'release-notes' } },
        { toolName: 'mcp__cindy_contacts__lookup', input: { query: 'Ada' } },
      ]);

      const startupToolNames = (requests[0]?.tools as Array<{ name?: string }> | undefined)
        ?.map((tool) => tool.name) ?? [];
      expect(startupToolNames.filter((name) => name?.startsWith('cindy_mcp_'))).toEqual([
        'cindy_mcp_list_tools',
        'cindy_mcp_call_tool',
      ]);
      expect(startupToolNames.some((name) => name?.startsWith('mcp__'))).toBe(false);

      const discoveryResult = latestToolResultContent(requests[1] ?? {});
      expect(discoveryResult).toContain('cindy_workspace');
      expect(discoveryResult).toContain('cindy_contacts');
      expect(discoveryResult).not.toContain('inputSchema');
      const inspectedResults = [2, 4, 6, 8, 10].map((index) =>
        JSON.parse(latestToolResultContent(requests[index] ?? {})) as {
          tools?: Array<{ server?: string; name?: string; description?: string; inputSchema?: unknown }>;
        }
      );
      expect(inspectedResults.map((result) => result.tools?.[0])).toMatchObject([
        { server: 'cindy_workspace', name: 'status', inputSchema: { type: 'object', properties: {} } },
        {
          server: 'cindy_workspace',
          name: 'sum',
          inputSchema: {
            type: 'object',
            properties: { values: { type: 'array', items: { type: 'number' } } },
            required: ['values'],
          },
        },
        {
          server: 'cindy_workspace',
          name: 'configure',
          inputSchema: {
            type: 'object',
            properties: {
              options: {
                type: 'object',
                properties: {
                  retries: { type: 'integer' },
                  flags: { type: 'array', items: { type: 'string' } },
                },
                required: ['retries', 'flags'],
              },
            },
            required: ['options'],
          },
        },
        { server: 'cindy_workspace', name: 'lookup', description: 'Look up a workspace resource' },
        { server: 'cindy_contacts', name: 'lookup', description: 'Look up a contact' },
      ]);
      const finalRequestBody = requestBodies.at(-1) ?? '';
      for (const result of [
        'READY',
        'SUM[16]',
        'CONFIGURED[2:safe,fast]',
        'WORKSPACE[release-notes]',
        'CONTACT[Ada]',
      ]) {
        expect(finalRequestBody).toContain(result);
      }
      expect(seenMcpUrls.some((url) => url.includes('/workspace?session=mcp-itest-ask'))).toBe(true);
      expect(seenMcpUrls.some((url) => url.includes('/contacts?session=mcp-itest-ask'))).toBe(true);

      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('workflow complete');
      expect(finalText).toContain('CONTACT[Ada]');
    },
  );

  it(
    'invalid MCP args preserve validation feedback and the inspected schema so Pi can correct the call',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      const { events, permissionAsked, requestBodies } = await runOneTurn(
        'bypassPermissions',
        async () => ({ kind: 'permission', behavior: 'deny' }),
        'local',
        'invalid args then correct',
      );

      expect(permissionAsked).toBe(false);
      expect(echoCalls).toEqual([{ text: 'hello-pi' }]);
      expect(requestBodies.some((body) => body.includes('"required"') && body.includes('"text"'))).toBe(true);
      const errorResult = events.filter(event => event.type === 'tool_result_full')
        .map(event => event.data as { isError?: boolean; fullText: string })
        .find(result => result.isError);
      expect(errorResult?.fullText).toMatch(/validation|invalid/i);
      expect(errorResult?.fullText).toContain('text');
      expect(errorResult?.fullText).not.toContain('Expected args schema');
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('ECHO[hello-pi]');
    },
  );

  it(
    'unknown gateway targets fail before MCP execution and do not prompt for a fake wrapper capability',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      const { events, permissionAsked, requestBodies } = await runOneTurn(
        'ask',
        async () => ({ kind: 'permission', behavior: 'deny' }),
        'local',
        'unknown gateway tool',
      );

      expect(permissionAsked).toBe(false);
      expect(echoCalls).toHaveLength(0);
      expect(requestBodies.some((body) => body.includes('Unknown Cindy MCP tool'))).toBe(true);
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('unknown tool rejected safely');
    },
  );

  it(
    'an uninspected tool call is blocked once, then executes once on the re-send',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      opaqueTurnCaptures.length = 0;
      let permissionCount = 0;
      const sessionId = 'mcp-itest-uninspected-first-call';
      const { permissionAsked, requests } = await runOneTurn(
        'ask',
        async (req) => {
          permissionCount += 1;
          expect(req.kind).toBe('permission');
          if (req.kind === 'permission') {
            expect(req.toolName).toBe('mcp__cindy_echo__echo');
            expect(req.input).toEqual({ text: 'hello-pi' });
          }
          return { kind: 'permission', behavior: 'allow' };
        },
        'local',
        'call without schema inspection',
        false,
        sessionId,
      );

      expect(permissionAsked).toBe(true);
      expect(permissionCount).toBe(1);
      expect(echoCalls).toEqual([{ text: 'hello-pi' }]);
      expect(requests).toHaveLength(3);
      const firstResult = latestToolResultContent(requests[1]);
      expect(firstResult).toContain('Tool call did not run');
      expect(firstResult).toContain('Echo text back in uppercase');
      expect(firstResult).toContain('"required":["text"]');
      expect(latestToolResultContent(requests[2])).toContain('ECHO[hello-pi]');
      await waitFor(() => opaqueTurnCaptures.length >= 1);
      expect(opaqueTurnCaptures[0]).toMatchObject({
        sessionId,
        provider: 'pi',
      });
    },
  );

  it(
    'parallel uninspected calls are both gated: neither asks permission nor executes',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      opaqueTurnCaptures.length = 0;
      let permissionCount = 0;
      const sessionId = 'mcp-itest-parallel-uninspected';
      const { requestBodies } = await runOneTurn(
        'ask',
        async (req) => {
          permissionCount += 1;
          return { kind: 'permission', behavior: 'allow' };
        },
        'local',
        'parallel uninspected double call',
        false,
        sessionId,
      );

      expect(permissionCount).toBe(0);
      expect(echoCalls).toEqual([]);
      const signposts = requestBodies.filter((body) => body.includes('Tool call did not run'));
      expect(signposts.length).toBeGreaterThanOrEqual(1);
      await waitFor(() => opaqueTurnCaptures.length >= 1);
    },
  );

  for (const loopbackHost of ['127.0.0.1', '::1'] as const) {
    it(
      `direct remote HTTP on ${loopbackHost}: keeps authenticated MCP traffic out of HTTP_PROXY`,
      { timeout: 90_000 },
      async (context) => {
      echoCalls.length = 0;
      seenMcpUrls.length = 0;
      seenRemoteHeaders.length = 0;
      const previousMcpUrl = mcpUrl;
      const ipv6Mcp = loopbackHost === '::1'
        ? createServer((req, res) => { mcpHttp.emit('request', req, res); })
        : undefined;
      if (ipv6Mcp) {
        try {
          await new Promise<void>((resolve, reject) => {
            ipv6Mcp.once('error', reject);
            ipv6Mcp.listen(0, '::1', () => {
              ipv6Mcp.off('error', reject);
              resolve();
            });
          });
        } catch (error) {
          if (['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EPROTONOSUPPORT'].includes((error as NodeJS.ErrnoException).code ?? '')) {
            context.skip();
            return;
          }
          throw error;
        }
        const address = ipv6Mcp.address();
        if (typeof address !== 'object' || !address) throw new Error('IPv6 MCP did not listen');
        mcpUrl = `http://[::1]:${address.port}/mcp`;
      }
      let proxyHits = 0;
      const proxy = createServer((_req, res) => {
        proxyHits += 1;
        res.writeHead(502).end('loopback traffic must not reach HTTP_PROXY');
      });
      await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
      const proxyAddress = proxy.address();
      if (typeof proxyAddress !== 'object' || !proxyAddress) throw new Error('proxy did not listen');
      const previous = {
        HTTP_PROXY: process.env.HTTP_PROXY,
        http_proxy: process.env.http_proxy,
        NO_PROXY: process.env.NO_PROXY,
        no_proxy: process.env.no_proxy,
      };
      process.env.HTTP_PROXY = `http://127.0.0.1:${proxyAddress.port}`;
      delete process.env.http_proxy;
      process.env.NO_PROXY = '';
      delete process.env.no_proxy;
      let turn: Awaited<ReturnType<typeof runOneTurn>> | undefined;
      try {
        turn = await runOneTurn(
          'bypassPermissions',
          async () => ({ kind: 'permission', behavior: 'deny' }),
          'remote',
        );
      } finally {
        mcpUrl = previousMcpUrl;
        for (const name of Object.keys(previous)) delete process.env[name];
        for (const [name, value] of Object.entries(previous)) {
          if (value !== undefined) process.env[name] = value;
        }
        await new Promise<void>((resolve) => proxy.close(() => resolve()));
        if (ipv6Mcp) await new Promise<void>((resolve) => ipv6Mcp.close(() => resolve()));
      }

      expect(turn).toBeDefined();
      const { events, permissionAsked } = turn!;
      expect(proxyHits).toBe(0);
      expect(permissionAsked).toBe(false);
      expect(echoCalls).toEqual([{ text: 'hello-pi' }]);
      expect(seenRemoteHeaders.length).toBeGreaterThan(0);
      expect(seenRemoteHeaders.every((headers) =>
        headers.authorization === `Bearer ${REMOTE_BEARER}` && headers.apiKey === REMOTE_API_KEY
      )).toBe(true);
      expect(seenMcpUrls.every((url) => !url.includes('session='))).toBe(true);
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('ECHO[hello-pi]');
    },
    );
  }

  it(
    'persistent SSE: registers on the matching event without waiting for stream close, then uses the long tool timeout',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      const { events, permissionAsked } = await runOneTurn(
        'bypassPermissions',
        async () => ({ kind: 'permission', behavior: 'deny' }),
        'remote-sse',
      );

      expect(permissionAsked).toBe(false);
      expect(echoCalls).toEqual([{ text: 'hello-pi' }]);
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('ECHO[hello-pi]');
    },
  );

  it(
    'paginated tools/list: follows every cursor within startup and registers a tool from the final page',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      paginatedListCursors.length = 0;
      const { events, permissionAsked, requestBodies, requests } = await runOneTurn(
        'bypassPermissions',
        async () => ({ kind: 'permission', behavior: 'deny' }),
        'remote-paginated',
      );

      expect(permissionAsked).toBe(false);
      expect(paginatedListCursors).toEqual([undefined, 'page-2', 'page-3']);
      expect(echoCalls).toEqual([{ text: 'hello-pi' }]);
      expect(requestBodies[1]).toContain('page_one');
      expect(requestBodies[1]).toContain('page_two');
      expect(requestBodies[1]).toContain('echo');
      expect(requestBodies[1]).not.toContain('inputSchema');
      expect(requestBodies[2]).toContain('inputSchema');
      const startupToolNames = (requests[0]?.tools as Array<{ name?: string }> | undefined)
        ?.map((tool) => tool.name) ?? [];
      expect(startupToolNames.filter((name) => name?.startsWith('cindy_mcp_'))).toHaveLength(2);
      expect(startupToolNames.some((name) => name?.startsWith('mcp__'))).toBe(false);
      const finalText = events
        .filter((event) => event.type === 'text')
        .map((event) => event.data as { text: string; isFinal?: boolean })
        .filter((data) => data.isFinal)
        .map((data) => data.text)
        .join('');
      expect(finalText).toContain('ECHO[hello-pi]');
    },
  );

  it(
    'remote startup failures and timeouts are visible without logging URL, response body, or auth secrets',
    { timeout: 30_000 },
    async () => {
      const entries: Array<{ message: string; ctx?: Record<string, unknown> }> = [];
      const logger = recordingLogger(entries);
      timedOutPaginationCursors.length = 0;
      const agent = new PiAgent(buildDeps('remote-failures', logger));
      const cwd = mkdtempSync(path.join(tmpdir(), 'pi-mcp-failure-cwd-'));
      const requestBodyStart = modelRequestBodies.length;
      let handle: AgentSessionHandle | null = null;
      try {
        handle = await agent.startSession({
          sessionId: 'mcp-remote-failure-itest',
          workingDir: cwd,
          model: 'pi-test-model',
          permissionMode: 'bypassPermissions',
        });
        const events: AgentEvent[] = [];
        const done = (async () => {
          for await (const event of handle!.events()) {
            events.push(event);
            if (event.type === 'done') break;
          }
        })();
        await handle.send({ type: 'user', content: 'inspect unavailable MCP' });
        await done;
        const failures = [
          /connect rejecting_remote failed: HTTP 401/,
          /connect slow_remote failed: startup timed out during initialize after \d+ms \(startup budget 50ms, request limit 5000ms\)/,
          /connect stalling_body_remote failed: startup timed out during initialize after \d+ms \(startup budget 50ms, request limit 5000ms\)/,
          /connect paginated_timeout_remote failed: startup timed out during tools\/list after \d+ms \(startup budget 200ms, request limit 5000ms\)/,
        ];
        await vi.waitFor(() => {
          const logs = JSON.stringify(entries);
          for (const failure of failures) expect(logs).toMatch(failure);
        }, { timeout: 5000 });
        const logs = JSON.stringify(entries);
        expect(timedOutPaginationCursors).toEqual([undefined, 'slow-page']);
        const requestBodies = modelRequestBodies.slice(requestBodyStart);
        expect(requestBodies.some((body) =>
          body.includes('unavailableServers')
          && body.includes('rejecting_remote')
          && body.includes('slow_remote')
        )).toBe(true);
        expect(events.some((event) =>
          event.type === 'text'
          && (event.data as { text?: string; isFinal?: boolean }).isFinal
          && (event.data as { text?: string }).text?.includes('unavailable servers reported')
        )).toBe(true);
        for (const forbidden of [REMOTE_BEARER, REMOTE_API_KEY, REMOTE_ERROR_CANARY, mcpUrl]) {
          expect(logs).not.toContain(forbidden);
          expect(requestBodies.join('\n')).not.toContain(forbidden);
        }
      } finally {
        await handle?.close();
        rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it(
    'ask + deny: 权限拒绝 → cindy 工具不执行(MCP server 未被命中)',
    { timeout: 90_000 },
    async () => {
      echoCalls.length = 0;
      opaqueTurnCaptures.length = 0;
      const { permissionAsked } = await runOneTurn('ask', async () => ({
        kind: 'permission',
        behavior: 'deny',
        reason: 'test denies',
      }));
      expect(permissionAsked).toBe(true);
      expect(echoCalls.length).toBe(0);
      expect(opaqueTurnCaptures).toHaveLength(0);
    },
  );
});

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

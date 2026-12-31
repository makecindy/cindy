import type { HostIpcEntry, HostIpcSchema } from '../hostIpcRegistry.js';

const MCP_TRANSPORT: HostIpcSchema = { type: 'string', enum: ['http', 'sse'] };
const MCP_TRANSPORT_WITH_STDIO: HostIpcSchema = { type: 'string', enum: ['http', 'sse', 'stdio'] };
const ENGINE_KIND: HostIpcSchema = { type: 'string', enum: ['claude-code', 'codex', 'pi', 'acp'] };
const AGENT_KIND: HostIpcSchema = { type: 'string', enum: ['claude-code', 'codex', 'pi'] };
const DUPLICATE_CHOICE: HostIpcSchema = { type: 'string', enum: ['cindy', 'claude', 'both'] };

const OK_TRUE_RESULT: HostIpcSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', literal: true },
  },
};

const CUSTOM_MCP_CONFIG_INPUT: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    transport: { type: 'string' },
    url: { type: 'string' },
    headers: {
      type: 'record',
      values: { type: 'string' },
      optional: true,
    },
    headersUnreadable: { type: 'boolean', optional: true },
  },
};

const CUSTOM_MCP_STDIO: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    command: { type: 'string' },
    args: { type: 'array', items: { type: 'string' } },
    env: { type: 'record', values: { type: 'string' } },
  },
};

const CUSTOM_MCP_CONFIG_WITH_STDIO: HostIpcSchema = {
  ...CUSTOM_MCP_CONFIG_INPUT,
  properties: { ...CUSTOM_MCP_CONFIG_INPUT.properties, stdio: CUSTOM_MCP_STDIO },
};

const CUSTOM_MCP_TOKEN_UPDATE: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    token: { type: 'string', optional: true, maxLength: 8192 },
    clearToken: { type: 'boolean', optional: true },
  },
};

const CUSTOM_MCP_INITIALIZE_ISSUE: HostIpcSchema = {
  type: 'object',
  properties: {
    category: { type: 'string', enum: ['oauth', 'unauthorized', 'server', 'network'] },
    httpStatus: { type: 'number', integer: true, optional: true },
  },
};

const CUSTOM_MCP_OAUTH_STATE: HostIpcSchema = {
  type: 'string',
  enum: ['available', 'connected', 'needs_relogin'],
};

const CUSTOM_MCP_LIST_ENTRY: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    transport: MCP_TRANSPORT,
    url: { type: 'string' },
    headers: { type: 'record', values: { type: 'string' } },
    headersUnreadable: { type: 'boolean', optional: true },
    available: { type: 'boolean', optional: true },
    initializeIssue: { ...CUSTOM_MCP_INITIALIZE_ISSUE, optional: true },
  },
};

const CUSTOM_MCP_LIST_ENTRY_V2: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    transport: MCP_TRANSPORT,
    url: { type: 'string' },
    headers: { type: 'record', values: { type: 'string' } },
    headersUnreadable: { type: 'boolean', optional: true },
    available: { type: 'boolean', optional: true },
    initializeIssue: { ...CUSTOM_MCP_INITIALIZE_ISSUE, optional: true },
    oauthState: { ...CUSTOM_MCP_OAUTH_STATE, optional: true },
  },
};

const CUSTOM_MCP_LIST_ENTRY_V3: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    transport: MCP_TRANSPORT_WITH_STDIO,
    url: { type: 'string' },
    headers: { type: 'record', values: { type: 'string' } },
    stdio: CUSTOM_MCP_STDIO,
    readError: { type: 'string', enum: ['stdio-unreadable'], optional: true },
    headersUnreadable: { type: 'boolean', optional: true },
    available: { type: 'boolean', optional: true },
    initializeIssue: { ...CUSTOM_MCP_INITIALIZE_ISSUE, optional: true },
    oauthState: { ...CUSTOM_MCP_OAUTH_STATE, optional: true },
  },
};

const CUSTOM_MCP_AUTHORIZE_INPUT: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string', nonBlank: true, maxLength: 40 },
    url: { type: 'string', nonBlank: true, maxLength: 4096 },
    transport: MCP_TRANSPORT,
  },
};

const BOT_MODEL_ROUTE_INPUT: HostIpcSchema = {
  type: 'object',
  properties: {
    harness: { type: 'string', enum: ['claude', 'codex', 'pi', 'acp'] },
    agentDeviceId: { type: 'string', maxLength: 128, optional: true, nullable: true },
    model: { type: 'string', nonBlank: true, maxLength: 256 },
    providerId: { type: 'string', nullable: true, maxLength: 256 },
    effort: { type: 'string', maxLength: 64 },
    fastMode: {
      type: 'oneOf',
      variants: [
        { type: 'boolean' },
        { type: 'string', enum: ['ultrafast'] },
      ],
    },
    modelGroup: { type: 'string', maxLength: 64, optional: true },
  },
};

const CUSTOM_MCP_LIST_CONTEXT: HostIpcSchema = {
  type: 'object',
  optional: true,
  properties: {
    agentKind: ENGINE_KIND,
    botSessionId: { type: 'string', nonBlank: true, maxLength: 256, optional: true },
    modelChain: {
      type: 'array',
      items: BOT_MODEL_ROUTE_INPUT,
      maxItems: 5,
      optional: true,
    },
  },
};

const MCP_DUPLICATE_CONNECTION: HostIpcSchema = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    cindyId: { type: 'string' },
    cindyName: { type: 'string' },
    claudeName: { type: 'string' },
    origin: { type: 'string' },
    reason: { type: 'string', enum: ['endpoint', 'similar'] },
    choice: { ...DUPLICATE_CHOICE, optional: true },
  },
};

export const MAKER_MCP_IPC: readonly HostIpcEntry[] = [
  {
    channel: 'desktop:mcp:authorize',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    timeoutMs: 240_000,
    awaitsAcceptedWork: true,
    params: [CUSTOM_MCP_AUTHORIZE_INPUT],
    result: { type: 'boolean' },
  },
  {
    channel: 'desktop:mcp:disconnect',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 40 }],
    result: { type: 'boolean' },
  },
  {
    channel: 'maker:mcp:custom:create',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_CONFIG_INPUT],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:custom:create:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_CONFIG_WITH_STDIO],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:custom:delete',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [{ type: 'string', nonBlank: true, maxLength: 128 }],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:custom:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_LIST_CONTEXT],
    result: {
      type: 'object',
      properties: {
        servers: { type: 'array', items: CUSTOM_MCP_LIST_ENTRY },
        agentKind: { ...AGENT_KIND, optional: true },
        engineKind: { ...ENGINE_KIND, optional: true },
      },
    },
  },
  {
    channel: 'maker:mcp:custom:list:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_LIST_CONTEXT],
    result: {
      type: 'object',
      properties: {
        servers: { type: 'array', items: CUSTOM_MCP_LIST_ENTRY_V2 },
        agentKind: { ...AGENT_KIND, optional: true },
        engineKind: { ...ENGINE_KIND, optional: true },
      },
    },
  },
  {
    channel: 'maker:mcp:custom:list:v3',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_LIST_CONTEXT],
    result: {
      type: 'object',
      properties: {
        servers: { type: 'array', items: CUSTOM_MCP_LIST_ENTRY_V3 },
        agentKind: { ...AGENT_KIND, optional: true },
        engineKind: { ...ENGINE_KIND, optional: true },
      },
    },
  },
  {
    channel: 'maker:mcp:custom:refresh',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:custom:update',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_CONFIG_INPUT],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:custom:update:v2',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [CUSTOM_MCP_CONFIG_WITH_STDIO, CUSTOM_MCP_TOKEN_UPDATE],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:duplicates:choose',
    contractVersion: 1,
    audience: ['local'],
    access: 'write',
    sender: 'trusted-app-renderer',
    params: [
      {
        type: 'object',
        properties: {
          id: { type: 'string', nonBlank: true, maxLength: 64 },
          choice: { ...DUPLICATE_CHOICE, nullable: true },
        },
      },
    ],
    result: OK_TRUE_RESULT,
  },
  {
    channel: 'maker:mcp:duplicates:list',
    contractVersion: 1,
    audience: ['local'],
    access: 'read',
    sender: 'trusted-app-renderer',
    params: [],
    result: {
      type: 'object',
      properties: {
        connections: { type: 'array', items: MCP_DUPLICATE_CONNECTION },
        complete: { type: 'boolean' },
      },
    },
  },
];

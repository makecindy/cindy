import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import { beginChannelToolScope, type ChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { createImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import type { ImChannelAdapter } from '../../../desktop/src/main/im/shared/types.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { createHostAgentGraph } from '../agent/runtime.js';

type ToolBody = Record<string, unknown> & { ok?: boolean; errorCode?: string };

export interface RealHostImOutboundResult {
  providerNames: string[];
  tools: string[];
  targets: string[];
  slackAvailable: boolean | null;
  sent: Array<{ lane: string; text: string }>;
  owner: ToolBody;
  outsideFile: ToolBody;
  groupMember: ToolBody;
}

const SESSION = { sessionId: 'real-host-im-outbound', sessionInstanceId: 'real-host-im-outbound-1' };
let providers: LiziMcpProvider[] = [];
let graph: ReturnType<typeof createHostAgentGraph> | null = null;
let server: http.Server | null = null;

function listen(): void {
  const file = process.env.CINDY_TEST_IM_OUTBOUND_PROBE_FILE;
  if (server || !file || !graph || providers.length === 0) return;
  server = http.createServer((_request, response) => {
    void run().then(
      result => response.writeHead(200).end(JSON.stringify(result)),
      error => response.writeHead(500).end(String(error instanceof Error ? error.stack : error)),
    );
  });
  server.listen(0, '127.0.0.1', () => {
    const address = server?.address();
    if (address && typeof address === 'object') void fs.writeFile(file, String(address.port));
  });
  server.unref();
}

export function recordProviders(prepared: LiziMcpProvider[]): void {
  providers = [...prepared];
  listen();
}

export function recordAgentGraph(created: ReturnType<typeof createHostAgentGraph>): void {
  graph = created;
  listen();
}

async function run(): Promise<RealHostImOutboundResult> {
  const result: RealHostImOutboundResult = {
    providerNames: providers.map(provider => provider.name), tools: [], targets: [], slackAvailable: null,
    sent: [], owner: {}, outsideFile: {}, groupMember: {},
  };
  const provider = providers.find(entry => entry.name === 'cindy_im');
  const db = getCurrentDbClientSnapshot();
  if (!provider || !graph || !db) return result;
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'real-host-im-outbound-')));
  const workingDir = path.join(root, 'work');
  await fs.mkdir(workingDir);
  await fs.writeFile(path.join(root, 'outside.txt'), 'outside');
  await db.client.exec(
    `INSERT INTO sessions (id, title, source, status, created_at, updated_at) VALUES (?, 'fixture', 'desktop', 'active', 1, 1)`,
    [SESSION.sessionId],
  );
  const { maker } = graph;
  const getSession = maker.getSession.bind(maker);
  maker.getSession = (id => id === SESSION.sessionId
    ? { id, instanceId: SESSION.sessionInstanceId, isTurnRunning: () => true } as unknown as ReturnType<typeof getSession>
    : getSession(id)) as typeof maker.getSession;
  const im = {
    getStatus: () => ({ kind: 'connected', appId: 'fixture-wecom' }),
    onMessage: () => () => {}, onCardAction: () => () => {}, onStatusChange: () => () => {},
    getOwnerUserId: () => 'owner-1',
    getConfigState: () => ({ status: { kind: 'connected', appId: 'fixture-wecom' }, botId: 'bot-1', ownerUserId: 'owner-1', lifecycleAnnouncement: false }),
    sendMarkdownText: async (lane: string, text: string, options: { assertCurrent(): void }) => {
      options.assertCurrent();
      result.sent.push({ lane, text });
      return { messageId: 'fixture-message' };
    },
  };
  const orchestrator = createImOrchestrator({
    channel: 'wecom', im, output: { kind: 'chunked-text', im },
    config: { agentKind: 'claude-code', defaultModel: 'fixture', defaultPermissionMode: 'auto', effortOverrides: {} },
    ui: {}, processingEmoji: '', buildVendorOptions: () => ({ source: 'wecom' }),
    sessions: { source: 'wecom', sessionIdFor: () => 'im', defaultTitle: () => 'im', generatedTitlePrefix: 'im',
      workspaceKind: 'dialogue', ensureWorkingDir: () => workingDir },
  } as unknown as ImChannelAdapter);
  const context: LiziMcpSessionContext = { agentKind: 'claude-code', workingDir, ...SESSION };
  const { instance } = provider.toClaudeSdkConfig(context) as { instance: McpServer };
  const client = new Client({ name: 'real-host-im-outbound', version: '1' });
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const call = async (name: string, args: Record<string, unknown>): Promise<ToolBody> => {
    const output = await client.callTool({ name, arguments: args });
    return JSON.parse((output.content as Array<{ text: string }>)[0]!.text) as ToolBody;
  };
  const inScope = async (requesterIsOwner: boolean, work: () => Promise<void>): Promise<void> => {
    const release = beginChannelToolScope({ ...SESSION, scope: {
      channel: 'wecom', botId: 'bot-1', laneUserId: 'owner-1', chatId: 'owner-1', chatKind: 'direct', requesterIsOwner, companion: false,
    } as unknown as ChannelToolScope });
    try { await work(); } finally { release(); }
  };
  try {
    await Promise.all([instance.connect(serverWire), client.connect(clientWire)]);
    result.tools = (await client.listTools()).tools.map(tool => tool.name).sort();
    await inScope(true, async () => {
      const listed = await call('list_targets', { channel: 'wecom', transport: 'personal' }) as { targets?: Array<{ target_id: string }> };
      result.targets = listed.targets?.map(target => target.target_id) ?? [];
      const slack = await call('list_targets', { channel: 'slack' }) as { channels?: Array<{ available: boolean }> };
      result.slackAvailable = slack.channels?.[0]?.available ?? null;
      const [target_id = ''] = result.targets;
      result.owner = await call('send_message', { target_id, text: 'from the real Host' });
      result.outsideFile = await call('send_file', { target_id, path: path.join(root, 'outside.txt') });
    });
    await inScope(false, async () => {
      result.groupMember = await call('send_message', { target_id: result.targets[0] ?? '', text: 'not the owner' });
    });
    return result;
  } finally {
    await client.close();
    await instance.close();
    orchestrator.unregister();
    maker.getSession = getSession;
    await fs.rm(root, { recursive: true, force: true });
  }
}

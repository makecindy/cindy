import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  createXdtHelperMcpServer,
  isTeammateManagementWriteAction,
  TEAMMATE_MANAGEMENT_TOOL_NAMES,
  type TeammateManagementCallbacks,
} from '../index.js';

function parsePayload(result: unknown): Record<string, unknown> {
  const blocks = (result as { content?: Array<{ type: string; text?: string }> })?.content ?? [];
  const text = blocks.find((b) => b.type === 'text')?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

function makeCallbacks(): TeammateManagementCallbacks {
  return {
    deleteTeammate: vi.fn(async (params) => ({
      ok: true as const,
      action: 'deleted',
      teammate_id: params.teammateId,
      keep_local_project: params.keepLocalProject,
    })),
    controlTeammate: vi.fn(async (params) => ({
      ok: true as const,
      action: params.operation.action,
      teammate_id: params.teammateId,
    })),
    manageProfile: vi.fn(async (params) => ({
      ok: true as const,
      action: params.operation.action,
      teammate_id: params.teammateId,
    })),
    manageCapabilities: vi.fn(async (params) => ({
      ok: true as const,
      action: params.operation.action,
      teammate_id: params.teammateId,
    })),
    manageMemory: vi.fn(async (params) => ({
      ok: true as const,
      action: params.operation.action,
      teammate_id: params.teammateId,
    })),
    manageVoice: vi.fn(async (params) => ({
      ok: true as const,
      action: params.request.action,
      teammate_id: params.teammateId,
    })),
    manageChannels: vi.fn(async (params) => ({
      ok: true as const,
      action: params.operation.action,
      teammate_id: params.teammateId,
    })),
  };
}

describe('teammate management MCP tools', () => {
  it('classifies read vs write actions fail-closed', () => {
    expect(isTeammateManagementWriteAction('delete_teammate', {})).toBe(true);
    expect(isTeammateManagementWriteAction('control_teammate', { operation: { action: 'project_repository' } })).toBe(false);
    expect(isTeammateManagementWriteAction('control_teammate', { operation: { action: 'project_repository', retry: false } })).toBe(false);
    expect(isTeammateManagementWriteAction('control_teammate', { operation: { action: 'project_repository', retry: true } })).toBe(true);
    for (const action of ['pause', 'resume', 'restart', 'retry_invitation', 'set_cloud_sync']) {
      expect(isTeammateManagementWriteAction('control_teammate', { operation: { action } })).toBe(true);
    }
    expect(isTeammateManagementWriteAction('control_teammate', undefined)).toBe(true);
    expect(isTeammateManagementWriteAction('manage_teammate_profile', { operation: { action: 'get' } })).toBe(false);
    expect(isTeammateManagementWriteAction('manage_teammate_profile', { operation: { action: 'update' } })).toBe(true);
    expect(isTeammateManagementWriteAction('manage_teammate_profile', {})).toBe(true);
    for (const action of ['list_capabilities', 'list_skills', 'read_skill', 'list_projects']) {
      expect(isTeammateManagementWriteAction('manage_teammate_capabilities', { operation: { action } })).toBe(false);
    }
    for (const action of ['set_capability', 'save_skill', 'set_skill_enabled', 'delete_skill', 'restore_standard_skills', 'set_project']) {
      expect(isTeammateManagementWriteAction('manage_teammate_capabilities', { operation: { action } })).toBe(true);
    }
    expect(isTeammateManagementWriteAction('manage_teammate_memory', { operation: { action: 'list' } })).toBe(false);
    expect(isTeammateManagementWriteAction('manage_teammate_memory', { operation: { action: 'read' } })).toBe(false);
    expect(isTeammateManagementWriteAction('manage_teammate_memory', { operation: { action: 'update' } })).toBe(true);
    expect(isTeammateManagementWriteAction('manage_teammate_memory', { operation: { action: 'delete' } })).toBe(true);
    expect(isTeammateManagementWriteAction('manage_teammate_voice', { operation: { action: 'inspect' } })).toBe(false);
    expect(isTeammateManagementWriteAction('manage_teammate_voice', { operation: { action: 'voices' } })).toBe(false);
    expect(isTeammateManagementWriteAction('manage_teammate_voice', { operation: { action: 'apply' } })).toBe(true);
    for (const action of ['list', 'list_groups', 'list_discord_channels', 'list_lanes']) {
      expect(isTeammateManagementWriteAction('manage_teammate_channels', { operation: { action } })).toBe(false);
    }
    for (const action of ['set_group_activation', 'set_discord_channel_access', 'reset_lane', 'adopt_personal_bot', 'remove_connection', 'set_wechat_companion', 'set_x_companion']) {
      expect(isTeammateManagementWriteAction('manage_teammate_channels', { operation: { action } })).toBe(true);
    }
    expect(isTeammateManagementWriteAction('list_agents', {})).toBe(false);
  });

  it('exposes full teammate management tools on default local tasks and routes calls', async () => {
    const callbacks = makeCallbacks();
    const create = vi.fn(async () => ({ ok: true as const, bot: { id: 'b1', name: 'Grok', description: '' } }));
    const getHome = vi.fn(async () => ({ ok: true as const, teammateId: 'b1', home: null, mode: 'local' as const, choices: [] }));
    const moveHome = vi.fn(async () => ({ ok: true as const, teammateId: 'b1', homeDeviceId: 'mac2' }));
    const server = createXdtHelperMcpServer(
      {
        resolveSurface: async () => 'default',
        botMessaging: { listAgents: vi.fn(async () => ({ ok: true as const, agents: [], unavailableDevices: [] })) },
        botProfiles: { create },
        teammateHome: { get: getHome, move: moveHome },
        teammateManagement: callbacks,
      },
      { agentKind: 'claude-code', workingDir: '/repo', sessionId: 'ordinary-session', sessionInstanceId: 'inst-1' },
    );
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'teammate-mgmt-default', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const botsList = parsePayload(await client.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
      const toolNames = ((botsList.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      for (const expected of ['list_agents', 'create_teammate', 'get_teammate_home', 'move_teammate_home', ...TEAMMATE_MANAGEMENT_TOOL_NAMES]) {
        expect(toolNames).toContain(expected);
      }

      const queryDelete = parsePayload(await client.callTool({ name: 'list_tools', arguments: { query: '删除伙伴' } }));
      expect(queryDelete).toMatchObject({
        ok: true,
        items: expect.arrayContaining([expect.objectContaining({ key: 'teammates.management', availability: 'available' })]),
      });

      const del = parsePayload(
        await client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'delete_teammate',
            args: { teammate_id: 'bot-grok', confirm_name: 'Grok', keep_local_project: true },
          },
        }),
      );
      expect(del).toMatchObject({ ok: true, action: 'deleted', teammate_id: 'bot-grok', keep_local_project: true });
      expect(callbacks.deleteTeammate).toHaveBeenCalledWith({
        callerSessionId: 'ordinary-session',
        callerSessionInstanceId: 'inst-1',
        teammateId: 'bot-grok',
        confirmName: 'Grok',
        keepLocalProject: true,
      });

      const ctrl = parsePayload(
        await client.callTool({
          name: 'call_tool',
          arguments: { name: 'control_teammate', args: { teammate_id: 'bot-1', operation: { action: 'pause' } } },
        }),
      );
      expect(ctrl).toMatchObject({ ok: true, action: 'pause', teammate_id: 'bot-1' });

      const prof = parsePayload(
        await client.callTool({
          name: 'call_tool',
          arguments: { name: 'manage_teammate_profile', args: { teammate_id: 'bot-1', operation: { action: 'get' } } },
        }),
      );
      expect(prof).toMatchObject({ ok: true, action: 'get', teammate_id: 'bot-1' });

      const voice = parsePayload(
        await client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'manage_teammate_voice',
            args: {
              teammate_id: 'bot-1',
              operation: { action: 'apply', revision: 'a'.repeat(64), sentence_playback: true },
            },
          },
        }),
      );
      expect(voice).toMatchObject({ ok: true, action: 'apply', teammate_id: 'bot-1' });
      expect(callbacks.manageVoice).toHaveBeenCalledWith({
        callerSessionId: 'ordinary-session',
        callerSessionInstanceId: 'inst-1',
        teammateId: 'bot-1',
        request: { action: 'apply', revision: 'a'.repeat(64), sentencePlayback: true },
      });

      const invalidProfile = parsePayload(
        await client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'manage_teammate_profile',
            args: { teammate_id: 'bot-1', operation: { action: 'update', expected_version: 1 } },
          },
        }),
      );
      expect(invalidProfile).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('hides and blocks teammate management tools on SSH remote tasks and restricted surfaces', async () => {
    const callbacks = makeCallbacks();
    const remoteServer = createXdtHelperMcpServer(
      {
        resolveSurface: async () => 'default',
        botMessaging: { listAgents: vi.fn(async () => ({ ok: true as const, agents: [], unavailableDevices: [] })) },
        botProfiles: { create: vi.fn(async () => ({ ok: true as const, bot: { id: 'b1', name: 'Grok', description: '' } })) },
        teammateManagement: callbacks,
      },
      { agentKind: 'pi', workingDir: '/remote/repo', sessionId: 'ssh-session', remoteHostId: 'host-1' },
    );
    const [rClientT, rServerT] = InMemoryTransport.createLinkedPair();
    const remoteClient = new Client({ name: 'teammate-mgmt-remote', version: '0.0.0' });
    await Promise.all([remoteServer.connect(rServerT), remoteClient.connect(rClientT)]);
    try {
      const botsList = parsePayload(await remoteClient.callTool({ name: 'list_tools', arguments: { category: 'bots' } }));
      const names = ((botsList.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
      expect(names).toEqual(['list_agents']);
      for (const tool of ['create_teammate', ...TEAMMATE_MANAGEMENT_TOOL_NAMES]) {
        const res = parsePayload(await remoteClient.callTool({ name: 'call_tool', arguments: { name: tool, args: {} } }));
        expect(res).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      }
    } finally {
      await remoteClient.close();
      await remoteServer.close();
    }

    const restrictedServer = createXdtHelperMcpServer(
      {
        resolveSurface: async () => 'restricted',
        teammateManagement: callbacks,
      },
      { agentKind: 'codex', workingDir: '/repo', sessionId: 'restricted-session' },
    );
    const [sClientT, sServerT] = InMemoryTransport.createLinkedPair();
    const restrictedClient = new Client({ name: 'teammate-mgmt-restricted', version: '0.0.0' });
    await Promise.all([restrictedServer.connect(sServerT), restrictedClient.connect(sClientT)]);
    try {
      for (const tool of TEAMMATE_MANAGEMENT_TOOL_NAMES) {
        const res = parsePayload(await restrictedClient.callTool({ name: 'call_tool', arguments: { name: tool, args: {} } }));
        expect(res).toMatchObject({ ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE' });
      }
    } finally {
      await restrictedClient.close();
      await restrictedServer.close();
    }
    expect(callbacks.deleteTeammate).not.toHaveBeenCalled();
  });
});

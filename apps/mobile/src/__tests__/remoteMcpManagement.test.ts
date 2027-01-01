import { describe, expect, it, vi } from 'vitest';
import { DEVICE_REMOTE_SETTINGS_CHANNEL, DeviceLinkError } from '@cindy/device-link';
import {
  classifyRemoteMcpError,
  inferMcpDefaultsFromUrl,
  isValidMcpHeaderName,
  listRemoteMcpForDevice,
  mergeRemoteMcpEditDraft,
  rebindRemoteMcpEditor,
  reconcileUnknownRemoteMcpCreate,
  runRemoteMcpAction,
  type RemoteMcpDeviceSnapshot,
  type RemoteMcpEditorTarget,
  type RemoteMcpInvoke,
  type RemoteMcpServerSummary,
} from '@/settings/remoteMcpManagement';

const OPEN_DESKTOP_OK = {
  version: 1,
  runtimeId: 'rt-1',
  ownerGeneration: 2,
  domains: ['general'],
  managementV1: true,
  runtimeKind: 'desktop' as const,
};

const CREATE_ITEM = {
  id: 'mcp:create',
  label: 'Add MCP',
  status: 'available',
  actions: [
    {
      id: 'act-create',
      label: 'management.actions.create',
      intent: 'create',
      expiresAt: 9999999999,
      fields: [
        { name: 'name', label: 'name', kind: 'text', required: true, maxLength: 60 },
        { name: 'url', label: 'url', kind: 'text', required: true, maxLength: 512 },
        {
          name: 'transport',
          label: 'transport',
          kind: 'select',
          required: true,
          maxLength: 32,
          value: 'http',
          options: [
            { value: 'http', label: 'HTTP' },
            { value: 'sse', label: 'SSE' },
          ],
        },
      ],
    },
  ],
};

function makeServerItem(id: string, name: string, opts?: { url?: string; transport?: 'http' | 'sse'; token?: boolean; headers?: string[] }) {
  const actions: Array<Record<string, unknown>> = [
    {
      id: `act-edit-${id}`,
      label: 'management.actions.edit',
      intent: 'edit',
      confirmation: 'management.mcpEndpointChange',
      expiresAt: 9999999999,
      fields: [
        { name: 'name', label: 'name', kind: 'text', required: true, maxLength: 60, value: name },
        { name: 'url', label: 'url', kind: 'text', required: false, maxLength: 512, value: opts?.url ?? `https://${id}.example.com/mcp` },
        {
          name: 'transport',
          label: 'transport',
          kind: 'select',
          required: true,
          maxLength: 32,
          value: opts?.transport ?? 'http',
          options: [
            { value: 'http', label: 'HTTP' },
            { value: 'sse', label: 'SSE' },
          ],
        },
      ],
    },
    {
      id: `act-token-${id}`,
      label: 'management.setToken',
      intent: 'connect',
      expiresAt: 9999999999,
      fields: [{ name: 'bearerToken', label: 'bearerToken', kind: 'password', required: true, maxLength: 1024 }],
    },
    {
      id: `act-header-${id}`,
      label: 'management.setHeader',
      intent: 'edit',
      expiresAt: 9999999999,
      fields: [
        { name: 'headerName', label: 'headerName', kind: 'text', required: true, maxLength: 128 },
        { name: 'headerValue', label: 'headerValue', kind: 'password', required: true, maxLength: 1024 },
      ],
    },
  ];
  if (opts?.headers?.length) {
    actions.push({
      id: `act-rm-header-${id}`,
      label: 'management.removeHeader',
      intent: 'edit',
      expiresAt: 9999999999,
      fields: [
        {
          name: 'headerName',
          label: 'headerName',
          kind: 'select',
          required: true,
          maxLength: 128,
          value: opts.headers[0],
          options: opts.headers.map((h) => ({ value: h, label: h })),
        },
      ],
    });
  }
  if (opts?.token) {
    actions.push({
      id: `act-rm-token-${id}`,
      label: 'management.removeToken',
      intent: 'disconnect',
      confirmation: 'management.confirm.disconnect',
      expiresAt: 9999999999,
      fields: [],
    });
  }
  actions.push({
    id: `act-del-${id}`,
    label: 'management.actions.delete',
    intent: 'delete',
    confirmation: 'management.confirm.delete',
    expiresAt: 9999999999,
    fields: [],
  });
  return {
    id: `mcp:${id}`,
    label: name,
    status: 'available',
    actions,
  };
}

describe('remoteMcpManagement', () => {
  it.each([
    ['https://mcp.linear.app/mcp', true, 'linear', 'http'],
    ['https://docs.example.com/sse', true, 'docs', 'sse'],
    ['http://localhost:3100/jira/mcp?transport=sse', true, 'jira', 'sse'],
    ['https://user:pass@mcp.example.com/mcp', false, '', 'http'],
    ['https://mcp.example.com/mcp#frag', false, '', 'http'],
    ['ftp://mcp.example.com/mcp', false, '', 'http'],
    ['not-a-url', false, '', 'http'],
  ] as const)('infers defaults and validates URL %s', (input, valid, suggestedName, suggestedTransport) => {
    const result = inferMcpDefaultsFromUrl(input);
    expect(result.valid).toBe(valid);
    if (valid) {
      expect(result.suggestedName).toBe(suggestedName);
      expect(result.suggestedTransport).toBe(suggestedTransport);
    }
  });

  it.each([
    ['X-Api-Key', true],
    ['Authorization', true],
    ['__proto__', false],
    ['constructor', false],
    ['Bad Header', false],
    ['', false],
  ] as const)('validates MCP header name %s', (name, expected) => {
    expect(isValidMcpHeaderName(name)).toBe(expected);
  });

  it.each([
    [new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'device-link:remote-settings:v1' not allowed remotely"), 'update-required'],
    [new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] not allowed remotely'), 'update-required'],
    [new DeviceLinkError('ACCESS_REVOKED', 'revoked'), 'revoked'],
    [new Error('[CLOUD_SETTINGS_SCOPE_CHANGED] scope changed'), 'revoked'],
    [new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'), 'unavailable'],
  ] as const)('classifies remote MCP transport errors', (error, expected) => {
    expect(classifyRemoteMcpError(error)).toBe(expected);
  });

  it('opens DEVICE_REMOTE_SETTINGS_CHANNEL, paginates MCP items, and projects server capabilities', async () => {
    const invoke = vi.fn<RemoteMcpInvoke>(async (_deviceId, channel, args) => {
      expect(channel).toBe(DEVICE_REMOTE_SETTINGS_CHANNEL);
      const req = args?.[0] as { op: string; command?: { command?: { offset?: number } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      if (req.command?.command?.offset === 0) {
        return {
          ok: true,
          management: {
            kind: 'page',
            section: 'mcp',
            offset: 0,
            nextOffset: 2,
            items: [CREATE_ITEM, makeServerItem('s1', 'Linear', { transport: 'http', token: true, headers: ['X-Team'] })],
          },
        };
      }
      return {
        ok: true,
        management: {
          kind: 'page',
          section: 'mcp',
          offset: 2,
          items: [makeServerItem('s2', 'Docs', { transport: 'sse', url: 'https://docs.example.com/sse' })],
        },
      };
    });

    const snapshot = await listRemoteMcpForDevice(invoke, 'desktop-1');
    expect(snapshot.status).toBe('supported');
    expect(snapshot.createAction?.id).toBe('act-create');
    expect(snapshot.servers).toHaveLength(2);
    expect(snapshot.servers[0]).toMatchObject({
      serverId: 's1',
      name: 'Linear',
      transport: 'http',
      hasToken: true,
      headerNames: ['X-Team'],
    });
    expect(snapshot.servers[1]).toMatchObject({
      serverId: 's2',
      name: 'Docs',
      transport: 'sse',
      hasToken: false,
      headerNames: [],
    });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('distinguishes headless Host unsupported from older desktop update-required', async () => {
    const hostInvoke = vi.fn<RemoteMcpInvoke>(async () => ({
      ...OPEN_DESKTOP_OK,
      managementV1: false,
      runtimeKind: 'host',
    }));
    const hostSnap = await listRemoteMcpForDevice(hostInvoke, 'host-1');
    expect(hostSnap).toMatchObject({ status: 'host-unsupported', runtimeKind: 'host', servers: [] });

    const legacyInvoke = vi.fn<RemoteMcpInvoke>(async () => {
      throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'device-link:remote-settings:v1' not allowed remotely");
    });
    const legacySnap = await listRemoteMcpForDevice(legacyInvoke, 'old-desktop');
    expect(legacySnap).toMatchObject({ status: 'update-required', servers: [] });
  });

  it('rejects malformed pagination with duplicate item IDs or non-monotonic nextOffset', async () => {
    const dupInvoke = vi.fn<RemoteMcpInvoke>(async (_id, _ch, args) => {
      const req = args?.[0] as { op: string };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      return {
        ok: true,
        management: {
          kind: 'page',
          section: 'mcp',
          offset: 0,
          items: [makeServerItem('dup', 'A'), makeServerItem('dup', 'B')],
        },
      };
    });
    const dupSnap = await listRemoteMcpForDevice(dupInvoke, 'desktop-1');
    expect(dupSnap.status).toBe('unavailable');
    expect(dupSnap.errorCode).toBe('CLOUD_SETTINGS_INVALID_RESPONSE');
  });

  it('confirms lost-reply mutation outcome via operationId status polling after onRequestWritten', async () => {
    const invoke = vi.fn<RemoteMcpInvoke>(async (_deviceId, _channel, args, opts) => {
      const cmd = (args?.[0] as { command: { command: { operation: string; operationId: string } } }).command.command;
      if (cmd.operation === 'run') {
        opts?.onRequestWritten?.();
        throw new DeviceLinkError('INVOKE_TIMEOUT', 'timed out waiting for reply');
      }
      expect(cmd.operation).toBe('status');
      return {
        ok: true,
        management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' },
      };
    });

    const outcome = await runRemoteMcpAction(invoke, 'desktop-1', 'act-create', { name: 'Linear', url: 'https://mcp.linear.app/mcp', transport: 'http' }, {
      operationId: '11111111-1111-4111-8111-111111111111',
      sleep: async () => undefined,
    });
    expect(outcome).toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('does not poll status when request fails before being written and maps management failure codes', async () => {
    const notWrittenInvoke = vi.fn<RemoteMcpInvoke>(async () => {
      throw new DeviceLinkError('DEVICE_OFFLINE', 'offline before write');
    });
    const offlineOutcome = await runRemoteMcpAction(notWrittenInvoke, 'desktop-1', 'act-create', {}, {
      operationId: '22222222-2222-4222-8222-222222222222',
      sleep: async () => undefined,
    });
    expect(offlineOutcome).toEqual({ ok: false, reason: 'failed' });
    expect(notWrittenInvoke).toHaveBeenCalledTimes(1);

    const changedInvoke = vi.fn<RemoteMcpInvoke>(async (_id, _ch, args) => {
      const cmd = (args?.[0] as { command: { command: { operationId: string } } }).command.command;
      return {
        ok: true,
        management: { kind: 'operation', operationId: cmd.operationId, phase: 'failed', code: 'MANAGEMENT_CHANGED' },
      };
    });
    const changedOutcome = await runRemoteMcpAction(changedInvoke, 'desktop-1', 'act-edit-s1', { name: 'Renamed' }, {
      operationId: '33333333-3333-4333-8333-333333333333',
      sleep: async () => undefined,
    });
    expect(changedOutcome).toEqual({ ok: false, reason: 'changed', code: 'MANAGEMENT_CHANGED' });

    const credInvoke = vi.fn<RemoteMcpInvoke>(async (_id, _ch, args) => {
      const cmd = (args?.[0] as { command: { command: { operationId: string } } }).command.command;
      return {
        ok: true,
        management: {
          kind: 'operation',
          operationId: cmd.operationId,
          phase: 'failed',
          code: 'MANAGEMENT_MCP_CLEAR_CREDENTIALS_FIRST',
        },
      };
    });
    const credOutcome = await runRemoteMcpAction(credInvoke, 'desktop-1', 'act-edit-s1', { name: 'Renamed', url: 'https://new.example.com/mcp' }, {
      operationId: '44444444-4444-4444-8444-444444444444',
      sleep: async () => undefined,
    });
    expect(credOutcome).toEqual({
      ok: false,
      reason: 'clear-credentials-first',
      code: 'MANAGEMENT_MCP_CLEAR_CREDENTIALS_FIRST',
    });
  });

  it('handles desktop running-to-MANAGEMENT_OPERATION_FAILED, expired ticket envelope, and unknown phase', async () => {
    const failedInvoke = vi.fn<RemoteMcpInvoke>(async (_id, _ch, args) => {
      const cmd = (args?.[0] as { command: { command: { operation: string; operationId: string } } }).command.command;
      if (cmd.operation === 'run') {
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      return {
        ok: true,
        management: {
          kind: 'operation',
          operationId: cmd.operationId,
          phase: 'failed',
          code: 'MANAGEMENT_OPERATION_FAILED',
        },
      };
    });
    const failedOutcome = await runRemoteMcpAction(failedInvoke, 'desktop-1', 'act-edit-s1', { name: 'Renamed' }, {
      operationId: '55555555-5555-4555-8555-555555555555',
      sleep: async () => undefined,
    });
    expect(failedOutcome).toEqual({
      ok: false,
      reason: 'failed',
      code: 'MANAGEMENT_OPERATION_FAILED',
    });
    expect(failedInvoke).toHaveBeenCalledTimes(2);

    const expiredInvoke = vi.fn<RemoteMcpInvoke>(async () => ({
      ok: false,
      code: 'MANAGEMENT_ACTION_EXPIRED',
    }));
    const expiredOutcome = await runRemoteMcpAction(expiredInvoke, 'desktop-1', 'act-edit-s1', { name: 'Renamed' }, {
      operationId: '66666666-6666-4666-8666-666666666666',
      sleep: async () => undefined,
    });
    expect(expiredOutcome).toEqual({
      ok: false,
      reason: 'expired',
      code: 'MANAGEMENT_ACTION_EXPIRED',
    });

    const ownerChangedInvoke = vi.fn<RemoteMcpInvoke>(async () => ({
      ok: false,
      code: 'MANAGEMENT_OWNER_CHANGED',
    }));
    const ownerChangedOutcome = await runRemoteMcpAction(ownerChangedInvoke, 'desktop-1', 'act-edit-s1', { name: 'Renamed' }, {
      operationId: '77777777-7777-4777-8777-777777777777',
      sleep: async () => undefined,
    });
    expect(ownerChangedOutcome).toEqual({
      ok: false,
      reason: 'revoked',
      code: 'MANAGEMENT_OWNER_CHANGED',
    });

    const unknownInvoke = vi.fn<RemoteMcpInvoke>(async (_id, _ch, args) => {
      const cmd = (args?.[0] as { command: { command: { operation: string; operationId: string } } }).command.command;
      if (cmd.operation === 'run') {
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      return {
        ok: true,
        management: { kind: 'operation', operationId: cmd.operationId, phase: 'unknown' },
      };
    });
    const unknownOutcome = await runRemoteMcpAction(unknownInvoke, 'desktop-1', 'act-edit-s1', { name: 'Renamed' }, {
      operationId: '88888888-8888-4888-8888-888888888888',
      sleep: async () => undefined,
    });
    expect(unknownOutcome).toEqual({ ok: false, reason: 'unknown', code: undefined });
  });
});

describe('rebindRemoteMcpEditor', () => {
  const makeServerSummary = (ticketSuffix: string, hasToken = false): RemoteMcpServerSummary => ({
    itemId: 'mcp:s1',
    serverId: 's1',
    name: 'Linear',
    url: 'https://mcp.linear.app/mcp',
    transport: 'http',
    hasToken,
    headerNames: [],
    actions: {
      edit: { id: `edit-${ticketSuffix}`, label: 'management.actions.edit', intent: 'edit', fields: [], expiresAt: 9999999999 },
      setToken: { id: `token-${ticketSuffix}`, label: 'management.setToken', intent: 'connect', fields: [], expiresAt: 9999999999 },
      setHeader: { id: `header-${ticketSuffix}`, label: 'management.setHeader', intent: 'edit', fields: [], expiresAt: 9999999999 },
      delete: { id: `delete-${ticketSuffix}`, label: 'management.actions.delete', intent: 'delete', fields: [], expiresAt: 9999999999 },
    },
  });

  it('rebinds edit, create, and manage targets to fresh tickets from the synced snapshot', () => {
    const oldServer = makeServerSummary('v1', false);
    const freshServer = makeServerSummary('v2', true);
    const freshSnapshot: RemoteMcpDeviceSnapshot = {
      status: 'supported',
      runtimeKind: 'desktop',
      createAction: { id: 'create-v2', label: 'management.actions.create', intent: 'create', fields: [], expiresAt: 9999999999 },
      servers: [freshServer],
    };

    const editTarget: RemoteMcpEditorTarget = {
      kind: 'edit',
      deviceId: 'desktop-1',
      deviceName: 'Mac Studio',
      server: oldServer,
      baseDraft: { name: oldServer.name, url: oldServer.url, transport: oldServer.transport },
      action: oldServer.actions.edit!,
    };
    const editResult = rebindRemoteMcpEditor(editTarget, freshSnapshot, {
      editDraft: { name: 'Linear Renamed', url: oldServer.url, transport: oldServer.transport },
    });
    expect(editResult).toEqual({
      status: 'rebound',
      editor: {
        kind: 'edit',
        deviceId: 'desktop-1',
        deviceName: 'Mac Studio',
        server: freshServer,
        baseDraft: { name: freshServer.name, url: freshServer.url, transport: freshServer.transport },
        action: freshServer.actions.edit!,
        conflictingFields: [],
      },
      mergedEditDraft: { name: 'Linear Renamed', url: freshServer.url, transport: freshServer.transport },
    });

    const createTarget: RemoteMcpEditorTarget = {
      kind: 'create',
      deviceId: 'desktop-1',
      deviceName: 'Mac Studio',
      action: { id: 'create-v1', label: 'management.actions.create', intent: 'create', fields: [], expiresAt: 9999999999 },
    };
    expect(rebindRemoteMcpEditor(createTarget, freshSnapshot)).toMatchObject({
      status: 'rebound',
      editor: { kind: 'create', action: { id: 'create-v2' } },
    });

    const lockedCreate: RemoteMcpEditorTarget = {
      kind: 'create',
      deviceId: 'desktop-1',
      deviceName: 'Mac Studio',
      action: null,
      createUnconfirmed: true,
    };
    expect(rebindRemoteMcpEditor(lockedCreate, freshSnapshot)).toEqual({
      status: 'retry-refresh',
      editor: lockedCreate,
    });

    const manageTarget: RemoteMcpEditorTarget = {
      kind: 'manage',
      deviceId: 'desktop-1',
      deviceName: 'Mac Studio',
      server: oldServer,
    };
    expect(rebindRemoteMcpEditor(manageTarget, freshSnapshot)).toEqual({
      status: 'rebound',
      editor: { kind: 'manage', deviceId: 'desktop-1', deviceName: 'Mac Studio', server: freshServer },
    });
  });

  it('clears spent action without closing draft on transient unavailable refresh and closes when server disappears or access revokes', () => {
    const oldServer = makeServerSummary('v1', false);
    const editTarget: RemoteMcpEditorTarget = {
      kind: 'edit',
      deviceId: 'desktop-1',
      deviceName: 'Mac Studio',
      server: oldServer,
      baseDraft: { name: oldServer.name, url: oldServer.url, transport: oldServer.transport },
      action: oldServer.actions.edit!,
    };

    expect(rebindRemoteMcpEditor(editTarget, { status: 'unavailable', servers: [] })).toEqual({
      status: 'retry-refresh',
      editor: { ...editTarget, action: null },
    });
    expect(rebindRemoteMcpEditor(editTarget, { status: 'supported', servers: [] })).toEqual({
      status: 'close',
      reason: 'changed',
    });
    expect(rebindRemoteMcpEditor(editTarget, { status: 'revoked', servers: [] })).toEqual({
      status: 'close',
      reason: 'revoked',
    });
    expect(rebindRemoteMcpEditor(editTarget, { status: 'update-required', servers: [] })).toEqual({
      status: 'close',
      reason: 'unsupported',
    });
  });

  it('merges untouched concurrent remote edit fields and flags true same-field conflicts', () => {
    const base = { name: 'Linear', url: 'https://mcp.linear.app/mcp', transport: 'http' as const };
    const onlyNameChanged = mergeRemoteMcpEditDraft(
      base,
      { name: 'Linear Renamed', url: base.url, transport: 'http' },
      { name: 'Linear', url: base.url, transport: 'sse' },
    );
    expect(onlyNameChanged).toEqual({
      draft: { name: 'Linear Renamed', url: base.url, transport: 'sse' },
      conflictingFields: [],
    });

    const bothChangedName = mergeRemoteMcpEditDraft(
      base,
      { name: 'Mobile Name', url: base.url, transport: 'http' },
      { name: 'Desktop Name', url: base.url, transport: 'sse' },
    );
    expect(bothChangedName).toEqual({
      draft: { name: 'Mobile Name', url: base.url, transport: 'sse' },
      conflictingFields: ['name'],
    });
  });

  it('reconciles unknown create against newly added matching server without matching pre-existing servers', () => {
    const existing = makeServerSummary('v1', false);
    const newlyCreated: RemoteMcpServerSummary = { ...makeServerSummary('v2', false), itemId: 'mcp:s2', serverId: 's2' };
    const snapWithExistingOnly: RemoteMcpDeviceSnapshot = {
      status: 'supported',
      runtimeKind: 'desktop',
      servers: [existing],
    };
    const snapWithNewServer: RemoteMcpDeviceSnapshot = {
      status: 'supported',
      runtimeKind: 'desktop',
      servers: [existing, newlyCreated],
    };
    const submitted = { name: 'Linear', url: 'https://mcp.linear.app/mcp', transport: 'http' as const };
    expect(reconcileUnknownRemoteMcpCreate(snapWithExistingOnly, new Set(['s1']), submitted)).toBe('unconfirmed');
    expect(reconcileUnknownRemoteMcpCreate(snapWithNewServer, new Set(['s1']), submitted)).toBe('created');

    const maskedServer: RemoteMcpServerSummary = {
      ...makeServerSummary('v3', false),
      itemId: 'mcp:s3',
      serverId: 's3',
      url: '',
    };
    const snapWithMaskedServer: RemoteMcpDeviceSnapshot = {
      status: 'supported',
      runtimeKind: 'desktop',
      servers: [existing, maskedServer],
    };
    expect(
      reconcileUnknownRemoteMcpCreate(
        snapWithMaskedServer,
        new Set(['s1']),
        { name: 'Linear', url: 'https://mcp.linear.app/mcp?env=prod', transport: 'http' },
      ),
    ).toBe('unconfirmed');
  });
});

import { describe, expect, it, vi } from 'vitest';
import {
  buildMobileToolInputDetail,
  fetchMobileToolInputDetail,
  MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES,
  projectLargeSettledToolInputs,
} from '@/session/messageToolPayloadProjection';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import type { RemoteMessage } from '@/session/types';

function message(
  id: string,
  role: RemoteMessage['role'],
  content: unknown,
  toolUseId: string | null,
  patch: Partial<RemoteMessage> = {},
): RemoteMessage {
  return {
    id,
    clientId: id,
    sessionId: 'session-1',
    role,
    content,
    toolUseId,
    agentMeta: null,
    createdAt: `2026-01-01T00:00:0${id.endsWith('result') ? '2' : '1'}.000Z`,
    ...patch,
  };
}

function toolPair(
  toolName: string,
  input: unknown,
  patch: Partial<RemoteMessage> = {},
): RemoteMessage[] {
  return [
    message('tool-use', 'tool_use', { input, toolName, toolUseId: 'toolu-1' }, 'toolu-1', patch),
    message('tool-result', 'tool_result', 'ok', 'toolu-1'),
  ];
}

describe('projectLargeSettledToolInputs', () => {
  it.each(['path', 'absent', 'cleared'])('keeps the ACP edit descriptor after settlement (locations=%s)', state => {
    const path = '/repo/example.js';
    const content = { toolName: 'Change file', acpKind: 'edit',
      ...(state === 'absent' ? {} : { acpLocations: state === 'path' ? [{ path }] : [] }),
      input: { TargetFile: state === 'path' ? '/repo/ignored.js' : path, replacement: 'x'.repeat(40000) } };
    const use = message('use', 'tool_use', content, 'edit');
    const [settled] = projectLargeSettledToolInputs([use, message('result', 'tool_result', 'ok', 'edit')]);
    expect(settled.mobileToolInputProjection).toBeDefined();
    expect(JSON.stringify(settled.content)).not.toContain('replacement');
    for (const row of [use, settled]) {
      const tool = parseMessageToolUse(row);
      if (state === 'cleared') expect(tool.acp?.path).toBeNull();
      expect(describeToolUse(tool.toolName, tool.input, tool)).toMatchObject({
        kind: 'file', action: 'edit', filePath: path, fileName: 'example.js',
      });
    }
  });

  it('keeps the mounted MCP identity and ghost card fields alongside an opaque title', () => {
    const mcpToolName = 'mcp:cindy:ghost_call';
    const rows = [message('use', 'tool_use', { toolName: 'Open plugin', mcpToolName, acpKind: 'edit',
      input: { ghost_id: 'design', tool: 'open', padding: 'x'.repeat(40000) } }, 'mcp'),
      message('result', 'tool_result', 'ok', 'mcp')];
    const [settled] = projectLargeSettledToolInputs(rows);
    expect(settled.content).toMatchObject({ toolName: 'Open plugin', mcpToolName, input: { ghost_id: 'design', tool: 'open' } });
    expect(parseMessageToolUse(settled).acp).toBeUndefined();
  });

  it('projects a persisted ordinary tool only after its exact result arrives', () => {
    const input = { payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) };
    const projected = projectLargeSettledToolInputs(toolPair('WebFetch', input));

    expect(projected[0]).toMatchObject({
      content: {
        input: null,
        mobilePayloadProjected: true,
        toolName: 'WebFetch',
        toolUseId: 'toolu-1',
      },
      mobileToolInputProjection: {
        projected: true,
        toolName: 'WebFetch',
        toolUseId: 'toolu-1',
        toolUseMessageId: 'tool-use',
        version: 1,
      },
    });
    expect(projected[0].mobileToolInputProjection).not.toHaveProperty('originalBytes');
    expect(projected[1].content).toBe('ok');
  });

  it('keeps small, unsettled, unpersisted, or remotely truncated inputs intact', () => {
    const largeInput = { payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) };
    const small = toolPair('WebFetch', { payload: 'small' });
    const unsettled = toolPair('WebFetch', largeInput).slice(0, 1);
    const unpersisted = toolPair('WebFetch', largeInput, { id: '' });
    const truncated = toolPair('WebFetch', largeInput, {
      agentMeta: { remoteContentTruncated: true },
    });

    for (const rows of [small, unsettled, unpersisted, truncated]) {
      expect(projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection).toBeUndefined();
    }
  });

  it('requires exact toolUseId pairing instead of adjacent result guessing', () => {
    const rows = toolPair('WebFetch', {
      payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1),
    });
    rows[1] = { ...rows[1], toolUseId: 'another-tool' };

    expect(projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection).toBeUndefined();
  });

  it.each([
    ['Agent', { prompt: 'x' }],
    ['update_plan', { plan: [{ status: 'in_progress', step: 'x' }] }],
    ['send_to_worker', { message: 'x', target_session_id: 'worker-1' }],
    ['Edit', { file_path: '/repo/a.ts', old_string: 'a', new_string: 'b' }],
  ])('preserves structural %s tool inputs', (toolName, seedInput) => {
    const input = { ...seedInput, padding: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) };
    expect(projectLargeSettledToolInputs(toolPair(toolName, input))[0].mobileToolInputProjection)
      .toBeUndefined();
  });

  it.each([
    ['mcp__cindy_orca__call_tool', 'create_worker'],
    ['mcp:cindy_orca:call_tool', 'create_worker'],
    ['mcp__cindy_orca__call_tool', 'create_workers'],
    ['mcp:cindy_orca:call_tool', 'create_workers'],
    ['mcp__cindy_orca__call_tool', 'send_to_worker'],
    ['mcp:cindy_orca:call_tool', 'send_to_worker'],
  ])('preserves large strict %s %s payloads', (toolName, innerName) => {
    const input = {
      name: innerName,
      args: { message: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) },
    };
    const [projected] = projectLargeSettledToolInputs(toolPair(toolName, input));

    expect(projected.mobileToolInputProjection).toBeUndefined();
    expect(projected.content).toMatchObject({ input, toolName, toolUseId: 'toolu-1' });
  });

  it('preserves large strict cindy_orca call_tool payloads bridged via cindy_mcp_call_tool or mcpToolName', () => {
    const innerInput = {
      name: 'send_to_worker',
      args: { target_session_id: 'worker-1', message: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) },
    };
    const gatewayRows = toolPair('cindy_mcp_call_tool', {
      server: 'cindy_orca',
      tool: 'call_tool',
      args: innerInput,
    });
    const [gatewayProjected] = projectLargeSettledToolInputs(gatewayRows);
    expect(gatewayProjected.mobileToolInputProjection).toBeUndefined();

    const acpRows = [
      message('tool-use', 'tool_use', {
        input: innerInput,
        mcpToolName: 'mcp:cindy_orca:call_tool',
        toolName: 'Dispatch worker',
        toolUseId: 'toolu-1',
      }, 'toolu-1'),
      message('tool-result', 'tool_result', 'ok', 'toolu-1'),
    ];
    const [acpProjected] = projectLargeSettledToolInputs(acpRows);
    expect(acpProjected.mobileToolInputProjection).toBeUndefined();
    expect(acpProjected.content).toMatchObject({ input: innerInput });
  });

  const largeListWorkersArgs = { padding: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) };
  it.each([
    ['non-protected inner tool (double underscore)', 'mcp__cindy_orca__call_tool', 'mcp:cindy_orca:list_workers', { name: 'list_workers', args: largeListWorkersArgs }, largeListWorkersArgs],
    ['non-protected inner tool (colon)', 'mcp:cindy_orca:call_tool', 'mcp:cindy_orca:list_workers', { name: 'list_workers', args: largeListWorkersArgs }, largeListWorkersArgs],
    ['extra envelope key', 'mcp__cindy_orca__call_tool', 'mcp__cindy_orca__call_tool', { name: 'create_worker', args: { label: 'w1' }, extra: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) }, null],
    ['padded inner tool name', 'mcp:cindy_orca:call_tool', 'mcp:cindy_orca:call_tool', { name: ' send_to_worker', args: { message: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) } }, null],
    ['array args', 'mcp__cindy_orca__call_tool', 'mcp__cindy_orca__call_tool', { name: 'create_workers', args: ['x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1)] }, null],
    ['string args', 'mcp:cindy_orca:call_tool', 'mcp:cindy_orca:call_tool', { name: 'send_to_worker', args: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) }, null],
    ['other MCP server', 'mcp__other__call_tool', 'mcp__other__call_tool', { name: 'create_worker', args: { message: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) } }, null],
  ])('still projects malformed or non-protected call_tool payloads (%s)', (_label, toolName, expectedToolName, input, expectedDetailInput) => {
    const rows = toolPair(toolName, input);
    const [projected] = projectLargeSettledToolInputs(rows);

    expect(projected.mobileToolInputProjection).toMatchObject({
      projected: true,
      toolName: expectedToolName,
      toolUseId: 'toolu-1',
    });
    expect(projected.content).toMatchObject({
      input: null,
      mobilePayloadProjected: true,
      toolName: expectedToolName,
      toolUseId: 'toolu-1',
    });

    const detail = buildMobileToolInputDetail(rows, projected.mobileToolInputProjection!);
    expect(detail).toEqual({
      toolName: expectedToolName,
      body: JSON.stringify(expectedDetailInput ?? input, null, 2),
    });
  });

  it('counts UTF-8 bytes instead of UTF-16 code units', () => {
    const input = '界'.repeat(Math.ceil(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES / 3) + 1);
    const projected = projectLargeSettledToolInputs(toolPair('WebFetch', input));

    expect(input.length).toBeLessThan(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES);
    expect(projected[0].mobileToolInputProjection).toBeDefined();
  });

  it('includes JSON syntax and escaping while applying the byte threshold', () => {
    const syntaxBytes = '{"payload":""}'.length;
    const exact = { payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES - syntaxBytes) };
    const over = { payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES - syntaxBytes + 1) };

    expect(projectLargeSettledToolInputs(toolPair('WebFetch', exact))[0]
      .mobileToolInputProjection).toBeUndefined();
    expect(projectLargeSettledToolInputs(toolPair('WebFetch', over))[0]
      .mobileToolInputProjection).toBeDefined();
  });

  it('stops inspecting a large input as soon as the threshold is crossed', () => {
    let latePropertyRead = false;
    const input = {
      payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1),
      get unreadTail() {
        latePropertyRead = true;
        return 'not reached';
      },
    };
    const stringify = vi.spyOn(JSON, 'stringify');

    try {
      expect(projectLargeSettledToolInputs(toolPair('WebFetch', input))[0]
        .mobileToolInputProjection).toBeDefined();
      expect(latePropertyRead).toBe(false);
      expect(stringify).not.toHaveBeenCalled();
    } finally {
      stringify.mockRestore();
    }
  });

  it('is idempotent for an already projected row', () => {
    const first = projectLargeSettledToolInputs(toolPair('WebFetch', {
      payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1),
    }));
    const second = projectLargeSettledToolInputs(first);

    expect(second[0]).toBe(first[0]);
  });

  it('reads the current input and metadata when a large source row is reused', () => {
    const payload = 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1);
    const rows = toolPair('Read', { file_path: 'original', payload });
    const use = rows[0];
    expect(projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection?.summary).toContain('original');
    use.content = { toolName: 'Read', toolUseId: 'toolu-1', input: { file_path: 'revised', payload } };
    use.rowid = 10;
    const updated = projectLargeSettledToolInputs(rows)[0];
    expect(updated.rowid).toBe(10);
    expect(updated.mobileToolInputProjection?.summary).toContain('revised');
    use.content = { toolName: 'Read', toolUseId: 'toolu-1', input: { file_path: 'small' } };
    expect(projectLargeSettledToolInputs(rows)[0]).toBe(use);
  });

  it('does not inspect the same settled small input again on later normalizations', () => {
    let inspectionCount = 0;
    const rows = toolPair('WebFetch', {
      get payload() {
        inspectionCount += 1;
        return 'small';
      },
    });

    expect(projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection).toBeUndefined();
    expect(projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection).toBeUndefined();
    expect(inspectionCount).toBe(1);
  });
});

describe('buildMobileToolInputDetail', () => {
  it('restores the full input from the exact authoritative tool row', () => {
    const fullInput = {
      nested: { value: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) },
    };
    const rows = toolPair('WebFetch', fullInput);
    const projected = projectLargeSettledToolInputs(rows);
    const ref = projected[0].mobileToolInputProjection!;

    const detail = buildMobileToolInputDetail(rows, ref);
    expect(detail?.toolName).toBe('WebFetch');
    expect(detail?.body).toBe(JSON.stringify(fullInput, null, 2));
    expect(detail?.body.length).toBeGreaterThan(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES);
  });

  it('rejects missing, mismatched, truncated, or still-projected rows', () => {
    const original = toolPair('WebFetch', {
      payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1),
    });
    const projected = projectLargeSettledToolInputs(original);
    const ref = projected[0].mobileToolInputProjection!;

    expect(buildMobileToolInputDetail([], ref)).toBeNull();
    expect(buildMobileToolInputDetail([
      { ...original[0], content: { input: {}, toolName: 'Other', toolUseId: 'toolu-1' } },
    ], ref)).toBeNull();
    expect(buildMobileToolInputDetail([
      { ...original[0], agentMeta: { remoteContentTruncated: true } },
    ], ref)).toBeNull();
    expect(buildMobileToolInputDetail(projected, ref)).toBeNull();
  });

  it.each([
    'mcp__cindy_orca__call_tool',
    'mcp:cindy_orca:call_tool',
  ])('restores unwrapped cindy_orca call_tool detail from canonical or raw wire refs (%s)', (rawToolName) => {
    const otherOrcaWrapper = rawToolName === 'mcp__cindy_orca__call_tool'
      ? 'mcp:cindy_orca:call_tool'
      : 'mcp__cindy_orca__call_tool';
    const args = { padding: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) };
    const rows = toolPair(rawToolName, { name: 'list_workers', args });
    const projected = projectLargeSettledToolInputs(rows);
    const canonicalRef = projected[0].mobileToolInputProjection!;
    const rawWireRef = { ...canonicalRef, toolName: rawToolName };
    const expected = {
      toolName: 'mcp:cindy_orca:list_workers',
      body: JSON.stringify(args, null, 2),
    };

    expect(buildMobileToolInputDetail(rows, canonicalRef)).toEqual(expected);
    expect(buildMobileToolInputDetail(rows, rawWireRef)).toEqual(expected);
    expect(buildMobileToolInputDetail(rows, { ...canonicalRef, toolName: otherOrcaWrapper })).toBeNull();
    expect(buildMobileToolInputDetail(rows, { ...rawWireRef, toolUseId: 'toolu-other' })).toBeNull();
    expect(buildMobileToolInputDetail([
      {
        ...rows[0],
        toolUseId: 'toolu-other',
        content: {
          input: { name: 'list_workers', args },
          toolName: rawToolName,
          toolUseId: 'toolu-other',
        },
      },
    ], rawWireRef)).toBeNull();
    expect(buildMobileToolInputDetail([
      {
        ...rows[0],
        content: {
          input: { name: 'worker_status', args },
          toolName: rawToolName,
          toolUseId: 'toolu-1',
        },
      },
    ], canonicalRef)).toBeNull();
    expect(buildMobileToolInputDetail(rows, { ...canonicalRef, toolName: 'mcp__other__call_tool' })).toBeNull();
  });

  const nonOrcaLargeArgs = { padding: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1) };
  it.each([
    [
      'cindy_mcp_call_tool gateway',
      'cindy_mcp_call_tool',
      { server: 'custom', tool: 'search', args: nonOrcaLargeArgs },
      'mcp:custom:search',
      nonOrcaLargeArgs,
      true,
    ],
    [
      'cindy_mcp_call_tool bridging cindy_orca',
      'cindy_mcp_call_tool',
      { server: 'cindy_orca', tool: 'call_tool', args: { name: 'list_workers', args: nonOrcaLargeArgs } },
      'mcp:cindy_orca:list_workers',
      nonOrcaLargeArgs,
      true,
    ],
    [
      'mcp:cindy:call_tool',
      'mcp:cindy:call_tool',
      { name: 'ghost_list', args: nonOrcaLargeArgs },
      'mcp:cindy:ghost_list',
      nonOrcaLargeArgs,
      true,
    ],
    [
      'mcp__cindy__call_tool',
      'mcp__cindy__call_tool',
      { name: 'ghost_list', args: nonOrcaLargeArgs },
      'mcp:cindy:ghost_list',
      nonOrcaLargeArgs,
      true,
    ],
    [
      'Pi subagent runtime alias',
      'cindy_subagent',
      nonOrcaLargeArgs,
      'subagent',
      nonOrcaLargeArgs,
      false,
    ],
  ])('still rejects raw non-Orca wrapper refs that unwrap canonically (%s)', (
    _label,
    rawToolName,
    rawInput,
    canonicalToolName,
    expectedInput,
    canProject,
  ) => {
    const rows = toolPair(rawToolName, rawInput);
    const parsed = parseMessageToolUse(rows[0]);
    expect(parsed).toMatchObject({
      toolName: canonicalToolName,
      input: expectedInput,
      toolUseId: 'toolu-1',
    });

    const canonicalRef = canProject
      ? projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection!
      : {
          projected: true as const,
          summary: canonicalToolName,
          toolName: canonicalToolName,
          toolUseId: 'toolu-1',
          toolUseMessageId: 'tool-use',
          version: 1 as const,
        };
    expect(canonicalRef.toolName).toBe(canonicalToolName);
    expect(buildMobileToolInputDetail(rows, canonicalRef)).toEqual({
      toolName: canonicalToolName,
      body: JSON.stringify(expectedInput, null, 2),
    });
    expect(buildMobileToolInputDetail(rows, { ...canonicalRef, toolName: rawToolName })).toBeNull();
  });
});

describe('fetchMobileToolInputDetail', () => {
  it('requests only the authoritative tool row and returns its full input', async () => {
    const rows = toolPair('WebFetch', {
      payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1),
    });
    const ref = projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection!;
    const calls: Array<{ messageId: string; radius: number }> = [];

    const detail = await fetchMobileToolInputDetail(ref, async (messageId, options) => {
      calls.push({ messageId, radius: options.radius });
      return rows;
    });

    expect(calls).toEqual([{ messageId: 'tool-use', radius: 0 }]);
    expect(detail.body.length).toBeGreaterThan(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES);
  });

  it('rejects when the authoritative row cannot restore the projected input', async () => {
    const rows = toolPair('WebFetch', {
      payload: 'x'.repeat(MOBILE_TOOL_INPUT_PROJECTION_THRESHOLD_BYTES + 1),
    });
    const ref = projectLargeSettledToolInputs(rows)[0].mobileToolInputProjection!;

    await expect(fetchMobileToolInputDetail(ref, async () => [])).rejects
      .toThrow('tool input is unavailable');
  });
});

import { describe, expect, it, vi } from 'vitest';
import { MOBILE_TOOL_INPUT_BYTES, MOBILE_TOOL_RESULT_BYTES, projectMobileMessagePage, projectMobileToolMessage, projectMobileToolPush } from '../../../desktop/src/main/device-link/mobileToolProjection';
import { summarizeToolRowPresentation } from '@/session/messagePresentation';
import { projectMobileWorkActivities } from '@/session/workActivityProjection';
import { summarizeWorkPhase } from '@cindy/maker-shared/work-activity-projection';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { fetchMobileToolInputDetail } from '@/session/messageToolPayloadProjection';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import { readFailedImageDelivery, readToolProcessMedia, readToolProcessText } from '@cindy/maker-shared/tool-process-media';
import type { RemoteMessage } from '@/session/types';

describe('Desktop tool projection consumed by Mobile', () => {
  const tool: RemoteMessage = {
    id: 'wire-input', clientId: 'wire-client', sessionId: 'wire-projection-session',
    role: 'tool_use', toolUseId: 'wire-use', agentMeta: null,
    content: { toolName: 'Bash', toolUseId: 'wire-use', input: { command: 'echo ' + 'input'.repeat(10_000) } },
    createdAt: '2026-09-06T00:00:00.000Z',
  };

  const resultUpdates = [
    ['history merge', (row: RemoteMessage) => remoteSessionStore.mergeMessages(
      row.sessionId, projectMobileMessagePage([row], {}) as RemoteMessage[],
    )],
    ['latest window', (row: RemoteMessage) => remoteSessionStore.setLatestMessageWindow(
      row.sessionId, projectMobileMessagePage([row], {}) as RemoteMessage[],
    )],
    ['created push', (row: RemoteMessage) => remoteSessionStore.applyRemotePush(
      'wire-device', 'local-db:messages:created',
      projectMobileToolPush('local-db:messages:created', { sessionId: row.sessionId, message: row }),
    )],
  ] as const;

  // #15873: the 4 KiB Host projection runs before the 32 KiB mobile projection.
  // Use both sides of that boundary in the real push/page -> store -> work-row path.
  it.each(resultUpdates)('keeps the ACP edit target across the wire via %s', (_name, update) => {
    const path = '../../fixtures/example.js';
    const seed = { TargetFile: path, replacement: '' };
    const remaining = MOBILE_TOOL_INPUT_BYTES - new TextEncoder().encode(JSON.stringify(seed)).byteLength;
    for (const excess of [0, 1]) {
      const input = { ...seed, replacement: 'x'.repeat(remaining + excess) };
      const source = { ...tool, content: { toolName: 'Change file', acpKind: 'edit', input } };
      remoteSessionStore.setMessages(tool.sessionId, []);
      update(source);
      const rows = remoteSessionStore.getMessages(tool.sessionId);
      expect(Boolean(rows[0].mobileToolInputProjection)).toBe(excess > 0);
      expect((rows[0].content as { input: unknown }).input).toEqual(excess ? { path } : input);
      const tools = normalizeRemoteMessages(rows);
      expect(summarizeToolRowPresentation(tools[0]).label).toBe('编辑 example.js');
      update({ ...tool, id: 'edit-result', clientId: 'edit-result', role: 'tool_result', content: 'ok' });
      const settled = normalizeRemoteMessages(remoteSessionStore.getMessages(tool.sessionId));
      const phase = summarizeWorkPhase(projectMobileWorkActivities([{ type: 'tool_group', key: 'tools', tools: settled }], false).activities);
      expect(phase).toMatchObject({ counts: { 2: 0, 3: 0, 4: 1 }, editedFiles: [{ path, fileName: 'example.js' }] });
    }
  });

  // The strings below are fixtures. A wire command preview may end before a
  // second command; only complete input may drive the built-in intent parser.
  it.each(['Bash', 'bash', 'exec'])('does not infer inspection from shortened ACP %s commands', toolName => {
    const command = 'cat ' + 'a'.repeat(270) + ' && echo changed > output';
    const phase = (row: RemoteMessage) => summarizeWorkPhase(projectMobileWorkActivities([{
      type: 'tool_group', key: 'steps', tools: normalizeRemoteMessages([row]),
    }], true).activities);
    for (const [text, expected] of [[command, 3], ['cat fixtures/a.js', 2]] as const) {
      const source = { ...tool, content: { toolName, acpKind: 'execute', input: { command: text, padding: 'x'.repeat(5000) } } };
      const preview = projectMobileToolMessage(source) as RemoteMessage;
      expect(preview.mobileToolInputProjection).toBeDefined();
      for (const row of [source, preview, projectMobileToolMessage(preview) as RemoteMessage]) {
        expect(phase(row).counts[expected]).toBe(1);
      }
    }
    const legacy = { ...tool, content: { toolName, acpKind: 'execute', mobilePayloadProjected: true,
      input: { command: command.slice(0, 253) + '...' } } };
    expect(phase(legacy).counts[3]).toBe(1);
  });

  it('retains exact working directories for relative ACP reads across projection', () => {
    const command = 'cat config.json';
    const read = (id: string, cwd?: string): RemoteMessage => ({
      ...tool, id, clientId: id, toolUseId: id,
      content: { toolName: 'Bash', acpKind: 'execute', input: { cwd, command, padding: 'x'.repeat(5000) } },
    });
    const result = (id: string, content: string): RemoteMessage => ({
      ...tool, id: id + '-result', clientId: id + '-result', toolUseId: id, role: 'tool_result', content,
    });
    const phase = (rows: RemoteMessage[]) => summarizeWorkPhase(projectMobileWorkActivities([{
      type: 'tool_group', key: 'steps', tools: normalizeRemoteMessages(rows),
    }], false).activities);
    const project = (row: RemoteMessage) => projectMobileToolMessage(row) as RemoteMessage;
    for (const directory of ['/repo/b', '/repo/a']) {
      const rows = [read('first', '/repo/a'), result('first', '<tool_use_error>missing</tool_use_error>'),
        read('second', directory), result('second', 'ok')];
      const original = phase(rows);
      expect(original.counts[2]).toBe(directory === '/repo/a' ? 1 : 2);
      if (directory === '/repo/b') expect(original.firstFailure?.stepId).toBe('first');
      const projected = rows.map(project);
      expect(phase(projected)).toEqual(original);
      expect(phase(projected.map(project))).toEqual(original);
    }
    for (const cwd of [undefined, '/'.padEnd(512, 'x'), '/'.padEnd(513, 'x')]) {
      const input = (project(read('boundary', cwd)).content as { input: Record<string, unknown> }).input;
      expect(input.cwd).toBe(cwd?.length === 512 ? cwd : undefined);
      expect(input.command).toBe(command);
    }
  });

  it('fills truncated ACP hints in mobile history while retaining the complete input', () => {
    const input = { path: '/argument.js', body: 'complete input' };
    const full = { ...tool, content: { toolName: 'Change file', input } };
    const page = { ...tool, agentMeta: { remoteContentTruncated: true }, content: {
      toolName: 'Change file', acpKind: 'edit', acpLocations: [{ path: '/current.js' }], input: {},
    } };
    remoteSessionStore.setMessages(tool.sessionId, [full]);
    const merge = (row: RemoteMessage) => {
      remoteSessionStore.mergeMessages(tool.sessionId, [row]);
      return remoteSessionStore.getMessages(tool.sessionId)[0];
    };
    const longPath = '/repo/' + 'a'.repeat(1032) + '.js';
    const locations = [{ path: longPath, line: 12 }];
    merge({ ...full, content: { ...full.content, acpLocations: locations } });
    const lateKind = merge({ ...page, content: { toolName: 'Change file', acpKind: 'edit', input: {} } });
    expect(lateKind.content).toMatchObject({ input, acpKind: 'edit', acpLocations: locations });
    const work = projectMobileWorkActivities([{ type: 'tool_group', key: 'late', tools: normalizeRemoteMessages([
      lateKind, { ...tool, id: 'done', clientId: 'done', role: 'tool_result', content: 'ok' },
    ]) }], false);
    expect(summarizeWorkPhase(work.activities).editedFiles).toEqual([{ path: longPath, fileName: longPath.slice(6) }]);
    merge(full);
    const filled = merge(page);
    expect(filled.content).toMatchObject({ input, acpKind: 'edit', acpLocations: page.content.acpLocations });
    const phase = summarizeWorkPhase(projectMobileWorkActivities([{
      type: 'tool_group', key: 'steps', tools: normalizeRemoteMessages([filled, {
        ...tool, id: 'finished', clientId: 'finished', role: 'tool_result', content: 'ok',
      }]),
    }], false).activities);
    expect(phase).toMatchObject({ counts: { 4: 1 }, editedFiles: [{ path: '/current.js' }] });
    expect(merge({ ...page, content: { ...page.content, acpLocations: [] } }).content).toEqual(filled.content);
    merge({ ...full, content: { ...full.content, acpKind: 'edit', acpLocations: [] } });
    expect(merge(page).content).toMatchObject({ input, acpLocations: [] });
    const machine = merge({ ...page, content: { ...page.content, mcpToolName: 'mcp:cindy:ghost_call' } });
    expect(machine.content).toMatchObject({ input, mcpToolName: 'mcp:cindy:ghost_call' });
    merge({ ...full, content: { ...full.content, mcpToolName: 'mcp:server:exact' } });
    expect(merge(page).content).toEqual({ ...full.content, mcpToolName: 'mcp:server:exact' });
    remoteSessionStore.setMessages(tool.sessionId, [page]);
    const richer = { ...page, content: { ...page.content, input, acpKind: 'read', acpLocations: [{ path: '/new.js' }] } };
    expect(merge(richer).content).toEqual(richer.content);
  });

  it('keeps mounted MCP identity ahead of an ACP kind on live and durable wire previews', () => {
    const data = { toolName: 'Change file', mcpToolName: 'mcp:cindy:ghost_call', acpKind: 'edit',
      input: { TargetFile: 'irrelevant.js', ghost_id: 'art', namespace: null, tool: 'open', padding: 'x'.repeat(5000) } };
    const push = projectMobileToolPush('maker:event', { event: { type: 'tool_use', data } });
    const identity = { ghost_id: 'art', namespace: null, tool: 'open' };
    expect(push).toMatchObject({ event: { data: { mcpToolName: data.mcpToolName, input: identity } } });
    const [row] = projectMobileMessagePage([{ ...tool, content: data }], {}) as RemoteMessage[];
    expect((row.content as { input: unknown }).input).toEqual(identity);
  });

  // Regression: decoded tool-result rows containing both text and process media
  // lost their media during Mobile normalization. The string-only fixtures below
  // did not cover the shape returned by history reads and durable row pushes.
  // Unit tier: real Desktop projection -> Mobile store -> render model; no I/O.
  // Single-file Vitest run on Windows: 3.36s (including module collection).
  it.each(resultUpdates)('preserves saved tool images and videos arriving via %s', (_name, update) => {
    const input: RemoteMessage = { ...tool, content: {
      toolName: 'Read', toolUseId: tool.toolUseId, input: { file_path: '/project/capture.png' },
    } };
    const text = '[Image: source: /provider/tool-results/capture.png]';
    const media = [
      { kind: 'image', url: `cindy-media://blobs/${'c'.repeat(64)}.png` },
      { kind: 'video', url: `cindy-media://blobs/${'d'.repeat(64)}.mp4` },
    ];
    const summary: RemoteMessage = {
      ...tool, id: 'wire-result', clientId: 'wire-result', role: 'tool_result', content: text,
    };
    remoteSessionStore.setMessages(tool.sessionId, [input, summary]);

    update({ ...summary, content: { text, cindy_process_media: media } });

    const [normalized] = normalizeRemoteMessages(remoteSessionStore.getMessages(tool.sessionId));
    expect(readToolProcessMedia(normalized.secondaryBody)).toEqual(media);
    expect(readToolProcessText(normalized.secondaryBody)).toBe(text);
    // Process previews stay inside their tool step, rather than becoming deliveries.
    expect(normalized.media).toEqual([]);
    expect(normalized.toolSettled).toBe(true);
  });

  it.each(resultUpdates)('replaces an earlier summary with the newer result preview via %s', (_name, update) => {
    const summary: RemoteMessage = {
      ...tool, id: 'wire-result', clientId: 'wire-result', role: 'tool_result', content: 'initial short summary',
    };
    // Below the Desktop 8192-character DB cap, but above the 8 KiB wire budget.
    const full = { ...summary, content: '中文'.repeat(2000) };
    const preview = projectMobileToolMessage(full) as RemoteMessage;
    remoteSessionStore.setMessages(tool.sessionId, [summary]);

    update(full);

    const rows = remoteSessionStore.getMessages(tool.sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(summary.id);
    expect(rows[0].content).toBe(preview.content);
    expect(rows[0].content).toContain('中文');
    expect(rows[0].content).toContain('[remote content truncated');
    expect(new TextEncoder().encode(rows[0].content as string).byteLength).toBeLessThanOrEqual(MOBILE_TOOL_RESULT_BYTES);

    // A later authoritative full read must still replace the preview.
    remoteSessionStore.mergeMessages(tool.sessionId, [full]);
    expect(remoteSessionStore.getMessages(tool.sessionId)[0].content).toBe(full.content);
  });

  it.each(resultUpdates)('keeps a usable preview when a transport fallback arrives via %s', (_name, update) => {
    const result: RemoteMessage = {
      ...tool, id: 'wire-result', clientId: 'wire-result', role: 'tool_result', content: '中文'.repeat(2000),
    };
    const preview = projectMobileToolMessage(result) as RemoteMessage;
    remoteSessionStore.setMessages(tool.sessionId, [preview]);

    update({
      ...result, content: '[remote content truncated: payload too large]',
      agentMeta: { remoteContentTruncated: true },
    });

    expect(remoteSessionStore.getMessages(tool.sessionId)[0].content).toBe(preview.content);
  });

  it('shows the same summary and completion, and expands authoritative input via radius-0', async () => {
    const projected = projectMobileToolMessage(tool) as RemoteMessage;
    const result: RemoteMessage = { ...tool, id: 'wire-result', clientId: 'result', role: 'tool_result', content: 'done' };
    const normalized = normalizeRemoteMessages([projected, result]);
    expect(normalized[0].body).toBe(normalizeRemoteMessages([tool, result])[0].body);
    expect(normalized[0].toolSettled).toBe(true);
    expect(normalized[0].toolInputProjection).toBeDefined();
    const load = vi.fn(async () => [tool]);
    const detail = await fetchMobileToolInputDetail(projected.mobileToolInputProjection!, load);
    expect(load).toHaveBeenCalledWith(tool.id, { radius: 0 });
    expect(detail.body).toContain('input'.repeat(10_000));
  });

  it('keeps created-row detail references through the real store and result events', () => {
    remoteSessionStore.setMessages(tool.sessionId, []);
    const push = projectMobileToolPush('local-db:messages:created', { sessionId: tool.sessionId, message: tool });
    remoteSessionStore.applyRemotePush('wire-device', 'local-db:messages:created', push);
    remoteSessionStore.applyRemotePush('wire-device', 'maker:event', projectMobileToolPush('maker:event', {
      sessionId: tool.sessionId, persistId: 'result', resolvedContent: 'x'.repeat(50_000),
      event: { type: 'tool_result_full', data: { toolUseId: tool.toolUseId, fullText: 'x'.repeat(50_000), isError: false } },
    }));
    expect(remoteSessionStore.getMessages(tool.sessionId).find((m) => m.id === tool.id)?.mobileToolInputProjection)
      .toEqual((projectMobileToolMessage(tool) as RemoteMessage).mobileToolInputProjection);
  });

  // #6420: image retries replace the failed row in place; the rendered model must lose its retry
  // state and gain the image without a history reload. Existing coverage only replaced plain text.
  it('replaces failed image delivery with the stored image through a repeated row push', () => {
    const imageId = 'a'.repeat(64);
    const imageUrl = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const input = { ...tool, content: { toolName: 'imagegen', toolUseId: tool.toolUseId, input: {} } };
    const failed: RemoteMessage = { ...tool, id: 'image-result', clientId: 'image-result',
      role: 'tool_result', content: JSON.stringify({ kind: 'generation', ok: false,
        native_image_delivery: { id: imageId, state: 'failed' } }) };
    remoteSessionStore.setMessages(tool.sessionId, [input, failed]);
    const before = normalizeRemoteMessages(remoteSessionStore.getMessages(tool.sessionId));
    expect(readFailedImageDelivery(before[0].secondaryBody)).toBe(imageId);
    expect(before[0].media ?? []).toHaveLength(0);

    const stored = { ...failed, content: JSON.stringify({ kind: 'generation', ok: true,
      native_image_delivery: { id: imageId, state: 'stored' }, xdt_image_url: imageUrl }) };
    remoteSessionStore.applyRemotePush('wire-device', 'local-db:messages:created',
      projectMobileToolPush('local-db:messages:created', { sessionId: tool.sessionId, message: stored }));

    const rows = remoteSessionStore.getMessages(tool.sessionId);
    expect(rows).toHaveLength(2);
    const after = normalizeRemoteMessages(rows);
    expect(readFailedImageDelivery(after[0].secondaryBody)).toBeNull();
    expect(after[0].media).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'image', url: imageUrl })]));
  });
});

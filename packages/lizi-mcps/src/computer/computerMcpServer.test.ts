import { promises as fs } from 'node:fs';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSessionPathAuthorizer } from '../session-path-auth.js';
import * as sessionPathAuth from '../session-path-auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createComputerMcpServer } from './server.js';
import type { ComputerMcpDeps } from '../types.js';

afterEach(() => {
  setSessionPathAuthorizer(undefined);
});

const canLinkFile = (() => {
  const root = fsSync.mkdtempSync(path.join(os.tmpdir(), 'computer-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    fsSync.writeFileSync(target, 'probe');
    fsSync.symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
})();

async function makeWorkingDir(): Promise<string> {
  return fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-wd-')));
}

async function writeTrajectory(
  root: string,
  actions: Array<{ tool: string; arguments?: Record<string, unknown> }>,
  directoryName = 'rec',
): Promise<string> {
  const directory = path.join(root, directoryName);
  await Promise.all(
    actions.map(async (action, index) => {
      const turn = path.join(directory, `turn-${String(index + 1).padStart(5, '0')}`);
      await fs.mkdir(turn, { recursive: true });
      await fs.writeFile(path.join(turn, 'action.json'), JSON.stringify(action), 'utf8');
    }),
  );
  return directory;
}

function textPayload(result: unknown): unknown {
  const content = (result as { content: Array<{ type: string; text?: string }> }).content;
  const first = content[0];
  if (!first?.text) throw new Error('missing text payload');
  return JSON.parse(first.text);
}

async function makeHarness(
  deps: ComputerMcpDeps,
  options?: Parameters<typeof createComputerMcpServer>[1],
) {
  const server = createComputerMcpServer(deps, options);
  const [clientTx, serverTx] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'computer-test-client', version: '0.0.0' });
  await Promise.all([server.connect(serverTx), client.connect(clientTx)]);
  return {
    client,
    cleanup: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe('createComputerMcpServer', () => {
  it('dispatches explicit desktop capture/click/drag without inventing a window target', async () => {
    const capture = { capture_id: 'desktop-capture', screenshot_frame_valid: true };
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async () => capture) };
    const h = await makeHarness(deps, { sessionId: 'desktop-test' });
    try {
      for (const [name, args] of [
        ['get_desktop_state', { max_image_dimension: 1600 }],
        ['click', { target: { kind: 'desktop', display_id: 'primary' }, capture_id: capture.capture_id, delivery_mode: 'foreground', x: 12, y: 8 }],
        ['drag', { target: { kind: 'desktop', display_id: 'primary' }, capture_id: capture.capture_id, delivery_mode: 'foreground', from_x: 12, from_y: 8, to_x: 40, to_y: 8, modifier: ['cmd'] }],
      ] as const) {
        expect(textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name, args } }))).toMatchObject({ ok: true });
        expect(deps.callTool).toHaveBeenLastCalledWith(name, { ...args, session: 'desktop-test' }, expect.objectContaining({ sessionId: 'desktop-test' }));
      }
    } finally { await h.cleanup(); }
  });

  it('accepts the latest capture_id of the same window on coordinate input and refuses any other', async () => {
    let captures = 0;
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async (name) => name === 'get_window_state'
      ? { capture_id: `window-capture-${++captures}`, screenshot_file_path: 'window.png', elements: [{ element_index: 0, role: 'AXButton' }] }
      : { effect: 'confirmed' }) };
    const h = await makeHarness(deps, { sessionId: 'window-capture' });
    const call = async (name: string, args: Record<string, unknown>) =>
      textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name, args: { pid: 42, ...args } } }));
    const clicks = () => vi.mocked(deps.callTool).mock.calls.filter(([name]) => name === 'click').map(([, args]) => args);
    try {
      await call('get_window_state', { window_id: 7, include_screenshot: true });
      expect(await call('click', { window_id: 7, x: 1, y: 2, capture_id: 'window-capture-1' })).toMatchObject({ ok: true });
      expect(await call('run_steps', { window_id: 7, steps: [{ tool: 'click', args: { x: 3, y: 4, capture_id: 'window-capture-1' } }] }))
        .toMatchObject({ ok: true });
      expect(clicks()).toEqual([expect.objectContaining({ x: 1, y: 2 }), expect.objectContaining({ x: 3, y: 4 })]);
      expect(clicks().some((args) => 'capture_id' in args)).toBe(false);
      await call('get_window_state', { window_id: 7, include_screenshot: true });
      for (const args of [{ window_id: 7, capture_id: 'window-capture-1' }, { window_id: 8, capture_id: 'window-capture-2' }]) {
        expect(await call('click', { ...args, x: 1, y: 2 })).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
      expect(clicks()).toHaveLength(2);
    } finally { await h.cleanup(); }
  });

  it('returns a zoomed JPEG inline with its own media type', async () => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: async (_name, _args, context) => {
      context?.onManagedScreenshot?.('/9j/crop');
      return { width: 40, height: 20, format: 'jpeg', mime_type: 'image/jpeg' };
    } };
    const h = await makeHarness(deps, { sessionId: 'zoom-image' });
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'zoom', args: { pid: 42, window_id: 7, x1: 0, y1: 0, x2: 4, y2: 2 },
      } });
      expect(textPayload(result)).toMatchObject({ ok: true, data: { width: 40, height: 20 } });
      expect(result.content).toContainEqual({ type: 'image', mimeType: 'image/jpeg', data: '/9j/crop' });
    } finally { await h.cleanup(); }
  });

  it('tells the agent to leave a system permission prompt to the person', async () => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: async () => {
      throw Object.assign(new Error('That window is a system security or consent prompt.'), { code: 'SYSTEM_DIALOG_REQUIRES_PERSON' });
    } };
    const h = await makeHarness(deps, { sessionId: 'system-dialog' });
    try {
      expect(textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'drag', args: { pid: 42, window_id: 7, from_x: 1, from_y: 1, to_x: 2, to_y: 2 },
      } }))).toMatchObject({ ok: false, errorCode: 'SYSTEM_DIALOG_REQUIRES_PERSON', data: { hint: expect.stringContaining('only the person may answer') } });
    } finally { await h.cleanup(); }
  });

  it.each([
    { pid: 42 }, { window_id: 7 }, { element_token: 's00000001:3' },
    { snapshot_id: 'ws-old' }, { from_zoom: true }, { action: 'press' },
    { capture_id: undefined }, { delivery_mode: 'background' }, { delivery_mode: undefined },
    { observe: {} }, { x: undefined },
  ])('rejects ambiguous or ungrounded desktop click before input: %j', async (extra) => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn() };
    const h = await makeHarness(deps);
    try {
      const result = await h.client.callTool({ name: 'call_tool', arguments: { name: 'click', args: {
        target: { kind: 'desktop', display_id: 'primary' }, capture_id: 'desktop-capture',
        delivery_mode: 'foreground', x: 12, y: 8, ...extra,
      } } });
      expect(textPayload(result)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(deps.callTool).not.toHaveBeenCalled();
    } finally { await h.cleanup(); }
  });

  it.each([{ screenshot_frame_valid: false, capture_id: 'failed' }, {}])('does not report an unusable desktop capture as success: %j', async (data) => {
    const h = await makeHarness({ getStatus: vi.fn(), callTool: vi.fn(async () => data) });
    try {
      expect(textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'get_desktop_state', args: {} } })))
        .toMatchObject({ ok: false, errorCode: 'CUA_UNAVAILABLE' });
    } finally { await h.cleanup(); }
  });

  it('returns only requested schemas for focused discovery', async () => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn() };
    const h = await makeHarness(deps);
    try {
      const payload = textPayload(await h.client.callTool({ name: 'list_tools', arguments: { names: ['click'] } })) as {
        tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
      };
      expect(payload.tools.map((tool) => tool.name)).toEqual(['click']);
      expect(payload.tools[0]?.inputSchema.properties).toHaveProperty('observe');
      expect(deps.callTool).not.toHaveBeenCalled();
    } finally { await h.cleanup(); }
  });
  it('advertises a first-call goal and keeps host session routing independent of it', async () => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async () => ({ windows: [] })) };
    const h = await makeHarness(deps, { sessionId: 'stable-task' });
    try {
      const listed = textPayload(await h.client.callTool({ name: 'list_tools', arguments: {} })) as {
        tools: Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
      };
      const schemaFor = (name: string) => listed.tools.find((tool) => tool.name === name)?.inputSchema.properties;
      expect(schemaFor('list_windows')?.session_goal).toMatchObject({
        maxLength: 80, description: expect.stringContaining('first call that accepts session_goal'),
      });
      for (const name of ['status', 'check_permissions', 'replay_trajectory']) {
        expect(schemaFor(name)).not.toHaveProperty('session_goal');
      }
      await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'list_windows', args: { session_goal: '提交报销申请' },
      } });
      expect(deps.callTool).toHaveBeenLastCalledWith('list_windows', {
        session: 'stable-task', session_goal: '提交报销申请',
      }, { sessionId: 'stable-task', signal: expect.any(AbortSignal) });
    } finally { await h.cleanup(); }
  });
  it('rejects conflicting capture flags before replaying the first action', async () => {
    const root = await makeWorkingDir();
    const dispatch = vi.fn();
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, {
      sessionId: 'replay-capture', getSessionContext: () => ({ sessionId: 'replay-capture', agentKind: 'test', workingDir: root }),
    });
    try {
      const dir = await writeTrajectory(root, [
        { tool: 'click', arguments: { pid: 1, window_id: 2, x: 1, y: 2 } },
        { tool: 'click', arguments: { pid: 1, window_id: 2, x: 3, y: 4, observe: { include_accessibility_tree: false, include_screenshot: false } } },
      ]);
      const payload = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'replay_trajectory', args: { dir } } }));
      expect(payload).toMatchObject({ errorCode: 'TRAJECTORY_VALIDATION_FAILED' });
      expect(dispatch).not.toHaveBeenCalled();
    } finally { await h.cleanup(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('halts replay after an unknown action effect even with stop_on_error false', async () => {
    const root = await makeWorkingDir();
    const h = await makeHarness({ getStatus: vi.fn(), callTool: vi.fn(async () => ({ effect: 'unverifiable' })) }, {
      sessionId: 'replay-unknown', getSessionContext: () => ({ sessionId: 'replay-unknown', agentKind: 'test', workingDir: root }),
    });
    try {
      const dir = await writeTrajectory(root, [
        { tool: 'click', arguments: { pid: 1, window_id: 2, x: 1, y: 2 } },
        { tool: 'click', arguments: { pid: 1, window_id: 2, x: 3, y: 4 } },
      ]);
      const payload = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'replay_trajectory', args: { dir, stop_on_error: false } } }));
      expect(payload).toMatchObject({ data: { attempted: 1, succeeded: 0, failed: 1 } });
    } finally { await h.cleanup(); await fs.rm(root, { recursive: true, force: true }); }
  });
  it('replays a recorded zoom action that carries the driver session argument', async () => {
    const root = await makeWorkingDir();
    const dispatch = vi.fn(async () => ({ ok: true }));
    const h = await makeHarness({ getStatus: vi.fn(), callTool: dispatch }, {
      sessionId: 'replay-zoom', getSessionContext: () => ({ sessionId: 'replay-zoom', agentKind: 'test', workingDir: root }),
    });
    try {
      const dir = await writeTrajectory(root, [
        {
          tool: 'zoom',
          arguments: { pid: 1, window_id: 2, x1: 0, y1: 0, x2: 10, y2: 10, session: 'recorded-driver-session' },
        },
      ]);
      const payload = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'replay_trajectory', args: { dir, delay_ms: 0 } } }));
      expect(payload).toMatchObject({ ok: true, data: { attempted: 1, succeeded: 1, failed: 0 } });
      expect(dispatch).toHaveBeenCalledWith('zoom', expect.objectContaining({
        pid: 1, window_id: 2, x1: 0, y1: 0, x2: 10, y2: 10, session: 'replay-zoom',
      }), expect.anything());
    } finally { await h.cleanup(); await fs.rm(root, { recursive: true, force: true }); }
  });

  it('lists desktop computer-use tools', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({ name: 'list_tools', arguments: {} })) as {
      ok: boolean;
      tools: Array<{
        name: string;
        description: string;
        inputSchema?: { properties?: Record<string, unknown> };
      }>;
      workflow: string;
    };

    expect(payload.ok).toBe(true);
    expect(payload.tools.map((tool) => tool.name)).toContain('get_window_state');
    expect(payload.tools.map((tool) => tool.name)).toContain('get_accessibility_tree');
    expect(payload.tools.map((tool) => tool.name)).toContain('move_cursor');
    expect(payload.tools.map((tool) => tool.name)).toContain('start_recording');
    expect(payload.tools.map((tool) => tool.name)).toContain('replay_trajectory');
    expect(payload.tools.map((tool) => tool.name)).toContain('type_text');
    const listWindows = payload.tools.find((tool) => tool.name === 'list_windows');
    const typeText = payload.tools.find((tool) => tool.name === 'type_text');
    expect(listWindows?.inputSchema?.properties).toHaveProperty('query');
    expect(listWindows?.inputSchema?.properties).toHaveProperty('workspace_root');
    expect(listWindows?.inputSchema?.properties).toHaveProperty('process_name');
    expect(payload.workflow).toContain('query/workspace_root/process_name');
    expect(payload.workflow).toContain('invoke_menu with pid, window_id');
    expect(payload.tools.find((tool) => tool.name === 'zoom')?.description).toContain('include_screenshot:true');
    for (const name of ['move_cursor', 'get_agent_cursor_state']) {
      expect(payload.tools.find((tool) => tool.name === name)?.description).toContain('Omit cursor_id');
    }
    expect(listWindows?.description).toContain('{"process_name":"Simulator"}');
    expect(payload.workflow).toContain('{"process_name":"Simulator"}');
    expect(payload.tools.find((tool) => tool.name === 'get_window_state')?.description)
      .toContain('include_screenshot:false');
    expect(payload.tools.find((tool) => tool.name === 'click')?.description)
      .toContain('Always include pid');
    expect(payload.tools.find((tool) => tool.name === 'launch_app')?.description)
      .toContain('{"process_name":"Simulator"}');
    expect(payload.tools.find((tool) => tool.name === 'launch_app')?.inputSchema?.properties)
      .not.toHaveProperty('use_external_simulator');
    expect(payload.tools.find((tool) => tool.name === 'hotkey')?.inputSchema?.properties)
      .not.toHaveProperty('use_external_ios_workflow');
    expect(typeText?.inputSchema?.properties).toHaveProperty('delivery_mode');
    expect(payload.workflow).toContain('always for coordinates');
    expect(payload.workflow).toContain('include_screenshot:false');
    await h.cleanup();
  });

  it('routes status without calling the external driver call path', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(async () => ({
        installed: true,
        executablePath: 'cua-driver',
        version: 'cua-driver 1.2.3',
        daemonRunning: true,
        installCommand: 'install cua-driver',
        docsUrl: 'https://cua.ai/docs/cua-driver',
      })),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'status', args: {} },
    })) as {
      ok: boolean;
      data: { installed: boolean; version: string };
    };

    expect(payload.ok).toBe(true);
    expect(payload.data.installed).toBe(true);
    expect(payload.data.version).toBe('cua-driver 1.2.3');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('checks permissions in read-only mode', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(async () => ({
        installed: true,
        executablePath: 'cua-driver',
        version: 'cua-driver 1.2.3',
        daemonRunning: false,
        permissionState: {
          platform: 'macos' as const,
          required: true,
          status: 'missing' as const,
          accessibility: 'missing' as const,
          screenRecording: 'missing' as const,
          canGrant: true,
        },
        installCommand: 'install cua-driver',
        docsUrl: 'https://cua.ai/docs/cua-driver',
      })),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'check_permissions', args: {} },
    })) as { ok: boolean; data: { daemonRunning: boolean; permissionState: { status: string } } };

    expect(payload.ok).toBe(true);
    expect(payload.data.daemonRunning).toBe(false);
    expect(payload.data.permissionState.status).toBe('missing');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('dispatches lightweight accessibility tree discovery', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ windows: [] })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'get_accessibility_tree', args: {} },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('get_accessibility_tree', {}, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('dispatches list_windows with filters and current session context', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ windows: [] })),
    };
    const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'list_windows',
        args: {
          query: 'settings',
          workspace_root: '/repo',
          process_name: 'Electron',
        },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('list_windows', {
      query: 'settings',
      workspace_root: '/repo',
      process_name: 'Electron',
      session: 'agent-session-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
    await h.cleanup();
  });

  it('normalizes the list_windows app compatibility alias without forwarding it', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ windows: [] })),
    };
    const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'list_windows',
        args: { app: 'Simulator' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('list_windows', {
      process_name: 'Simulator',
      session: 'agent-session-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
    await h.cleanup();
  });

  it('accepts a list_windows alias that matches the canonical process_name', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ windows: [] })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'list_windows',
        args: { app: 'Simulator', process_name: 'Simulator' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('list_windows', {
      process_name: 'Simulator',
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('rejects conflicting list_windows alias and canonical values', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'list_windows',
        args: { app: 'Simulator', process_name: 'Xcode' },
      },
    });
    const payload = textPayload(result) as {
      ok: boolean;
      errorCode: string;
      data: { validation_errors: Array<{ message: string }> };
    };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(payload.data.validation_errors[0]?.message).toContain('use only process_name');
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('normalizes screenshot true to capture_mode vision without forwarding the alias', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ elements: [] })),
    };
    const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: { pid: 123, window_id: 7, screenshot: true },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
      session: 'agent-session-1',
    }, { onManagedScreenshot: expect.any(Function), signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
    await h.cleanup();
  });

  it('accepts screenshot true when capture_mode is already vision', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ elements: [] })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: { pid: 123, window_id: 7, screenshot: true, capture_mode: 'vision' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('get_window_state', {
      pid: 123,
      window_id: 7,
      capture_mode: 'vision',
    }, { onManagedScreenshot: expect.any(Function), signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('rejects screenshot true when capture_mode conflicts', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: { pid: 123, window_id: 7, screenshot: true, capture_mode: 'som' },
      },
    });
    const payload = textPayload(result) as {
      ok: boolean;
      errorCode: string;
      data: { validation_errors: Array<{ message: string }> };
    };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(payload.data.validation_errors[0]?.message).toContain('use only capture_mode');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it.each([
    ['non-string app', 'list_windows', { app: 42 }],
    ['non-string canonical with app alias', 'list_windows', { app: 'Simulator', process_name: 42 }],
    ['false screenshot', 'get_window_state', { pid: 123, window_id: 7, screenshot: false }],
    ['non-boolean screenshot', 'get_window_state', { pid: 123, window_id: 7, screenshot: 'true' }],
    ['invalid canonical with screenshot alias', 'get_window_state', {
      pid: 123,
      window_id: 7,
      screenshot: true,
      capture_mode: 'bogus',
    }],
    ['app on another tool', 'launch_app', { app: 'Simulator' }],
  ])('keeps strict validation for %s', async (_caseName, name, args) => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name, args },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('validates tool args before dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: { name: 'type_text', args: { pid: 123 } },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('forwards an explicit type_text delivery mode to cua-driver', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'type_text',
        args: { pid: 123, text: 'hello', delivery_mode: 'foreground' },
      },
    });

    expect(textPayload(result)).toMatchObject({ ok: true });
    expect(deps.callTool).toHaveBeenCalledWith('type_text', {
      pid: 123,
      text: 'hello',
      delivery_mode: 'foreground',
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it.each(['throw', 'return'] as const)('normalizes input failure advice (%s)', async mode => {
    for (const code of ['background_unavailable', 'type_text_incomplete']) {
      const progress = { completed_chars: 2, remaining_chars: 3 };
      const rawMessage = 'Use pixel-targeted type_text (x,y) or delivery_mode:"foreground"; retry only the remaining suffix';
      const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async name => {
        if (name !== 'type_text') return { windows: [] };
        if (mode === 'throw') throw Object.assign(new Error(rawMessage), {
          code, outcomeUnknown: true, inputProgress: progress,
        });
        const refusal = { ok: false, code, message: rawMessage, hint: rawMessage,
          next_call: { tool: 'type_text', arguments: { x: 1, y: 2 } },
          outcome_unknown: true, input_progress: progress };
        return { ...refusal, lastResult: refusal };
      }) };
      const h = await makeHarness(deps);
      try {
        const result = await h.client.callTool({ name: 'call_tool', arguments: {
          name: 'type_text', args: { pid: 123, text: 'hello' },
        } });
        const payload = textPayload(result) as { data: { message: string } };
        expect(payload).toMatchObject({ ok: false, errorCode: code,
          data: { outcome_unknown: true, input_progress: progress } });
        expect(payload.data.message).toContain('get_window_state');
        expect(payload.data.message).toContain(code === 'background_unavailable' ? 'set_value' : 'Do not resend');
        if (code === 'type_text_incomplete') expect(payload.data.message).toContain('even when the delivered count is zero');
        expect(JSON.stringify(payload)).not.toContain(rawMessage);
        expect(payload.data).not.toHaveProperty('next_call');
        if (mode === 'return') expect(payload.data).toMatchObject({ lastResult: { code, outcome_unknown: true, input_progress: progress } });
        const calls = vi.mocked(deps.callTool).mock.calls;
        expect(calls.filter(([name]) => name === 'type_text')).toHaveLength(1);
        expect(calls.map(([name]) => name)).toEqual(mode === 'throw' ? ['type_text', 'list_windows'] : ['type_text']);
      } finally { await h.cleanup(); }
    }
  });

  it.each([
    ['foreground retry advice', { effect: 'unverifiable', route: 'synthetic_events',
      summary: '✅ Posted click to pid 1 (not driver-verified — confirm via screenshot and retry with delivery_mode:"foreground" if nothing changed).' },
    'unknown', 'first try another background route'],
    ['selection-only row write', { effect: 'confirmed', route: 'accessibility',
      summary: '✅ Selected nearest AXRow for [3] AXTextField ""; confirmed AXSelected=true.' },
    'unknown', 'click the row\'s window-local coordinates'],
    ['selection by a delivered coordinate click', { effect: 'confirmed', route: 'accessibility',
      summary: '✅ Selected nearest AXRow for [3] AXTextField ""; AX selection write was unavailable, so a coordinate click was delivered and confirmed by stable AXSelected read-back.' },
    'confirmed', undefined],
  ] as const)('steers background click results away from foreground retries: %s', async (_case, driverResult, status, hint) => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async name =>
      name === 'click' ? driverResult : { tree_markdown: '- [0] AXWindow' }) };
    const h = await makeHarness(deps);
    try {
      const payload = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'click', args: { pid: 1, window_id: 2, x: 10, y: 20 },
      } })) as { ok: boolean; outcome: { status: string }; data: { summary: string; hint?: string } };
      expect(payload).toMatchObject({ ok: true, outcome: { status } });
      expect(payload.data.summary).not.toContain('"foreground"');
      if (hint) expect(payload.data.hint).toContain(hint);
      else expect(payload.data).toEqual(driverResult);
      expect(vi.mocked(deps.callTool).mock.calls.filter(([name]) => name === 'click')).toHaveLength(1);
    } finally { await h.cleanup(); }
  });

  it.each([
    ['touch delivery', 'unverifiable', 'Sent, effect not verified: Sent drag via synthetic-pen injection on pid 1 (delivery_mode:background, PostMessage would have been dropped).', true],
    ['confirmed touch delivery', 'confirmed', 'Sent drag via synthetic-pen injection on pid 1.', false],
    ['mouse delivery', 'unverifiable', 'Sent, effect not verified: Sent drag via SendInput on pid 1 (delivery_mode:foreground).', false],
  ] as const)('explains why a drag may not select text: %s', async (_case, effect, summary, advised) => {
    const driverResult = { effect, route: 'global_input', summary, hint: 'Read what changed before repeating. Send known next actions in one run_steps call with observe:{}.' };
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async name =>
      name === 'drag' ? driverResult : { tree_markdown: '- Window' }) };
    const h = await makeHarness(deps);
    try {
      const payload = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'drag', args: { pid: 1, window_id: 2, from_x: 10, from_y: 20, to_x: 80, to_y: 20 },
      } })) as { data: { summary: string; hint: string } };
      expect(payload.data.summary).toBe(summary);
      expect(payload.data.hint).toMatch(/^Read what changed before repeating\. Send the known next actions/);
      expect(payload.data.hint.includes('delivered as touch')).toBe(advised);
      expect(payload.data.hint.includes('delivery_mode:"foreground"')).toBe(advised);
      expect(vi.mocked(deps.callTool).mock.calls.filter(([name]) => name === 'drag')).toHaveLength(1);
    } finally { await h.cleanup(); }
  });

  it('dispatches zoom with cua-driver 0.5 region bounds', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps, { sessionId: 'zoom-task' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'zoom',
        args: { window_id: 7, x1: 10, y1: 20, x2: 110, y2: 120 },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('zoom', {
      session: 'zoom-task',
      window_id: 7,
      x1: 10,
      y1: 20,
      x2: 110,
      y2: 120,
    }, { onManagedScreenshot: expect.any(Function), sessionId: 'zoom-task', signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('dispatches launch_app with current cua-driver args', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'launch_app',
        args: {
          bundle_id: 'com.example.app',
          creates_new_application_instance: true,
          electron_debugging_port: 9222,
          additional_arguments: ['--flag'],
        },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('launch_app', {
      bundle_id: 'com.example.app',
      creates_new_application_instance: true,
      electron_debugging_port: 9222,
      additional_arguments: ['--flag'],
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('dispatches standalone Simulator.app launches through the normal desktop driver', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'launch_app',
        args: { name: 'Simulator' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('launch_app', {
      name: 'Simulator',
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('dispatches Xcode launches through the normal desktop driver', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'launch_app',
        args: {
          name: 'Xcode',
          bundle_id: 'com.apple.dt.Xcode',
          urls: ['file:///repo/App.xcworkspace'],
        },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('launch_app', {
      name: 'Xcode',
      bundle_id: 'com.apple.dt.Xcode',
      urls: ['file:///repo/App.xcworkspace'],
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it.each([
    ['Xcode hotkey', 'hotkey', { pid: 686, window_id: 282, keys: ['cmd', 'r'] }],
    ['Simulator click', 'click', { pid: 44412, window_id: 29131, x: 20, y: 20 }],
  ])(
    'dispatches %s without requiring process provenance',
    async (_label, name, args) => {
      const deps: ComputerMcpDeps = {
        getStatus: vi.fn(),
        callTool: vi.fn(async () => ({ ok: true })),
      };
      const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

      const payload = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name,
          args,
        },
      })) as { ok: boolean };

      expect(payload.ok).toBe(true);
      expect(deps.callTool).toHaveBeenCalledWith(
        name,
        { ...args, session: 'agent-session-1' },
        { signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
      await h.cleanup();
    },
  );

  it('rejects model-supplied external iOS override fields before dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'launch_app',
        args: {
          bundle_id: 'com.apple.iphonesimulator',
          use_external_simulator: true,
        },
      },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload).toMatchObject({
      ok: false,
      errorCode: 'INVALID_ARGS',
    });
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('rejects legacy launch_app args before dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'launch_app',
        args: { path: '/Applications/Test.app', wait_ms: 500 },
      },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('dispatches set_value with value and required window_id', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'set_value',
        args: { pid: 123, window_id: 7, element_index: 2, value: 'Option' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('set_value', {
      pid: 123,
      window_id: 7,
      element_index: 2,
      value: 'Option',
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('rejects legacy set_value text args before dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'set_value',
        args: { pid: 123, element_index: 2, text: 'Option' },
      },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('dispatches scroll with current direction-based args', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'scroll',
        args: { pid: 123, direction: 'down', amount: 3, by: 'page' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('scroll', {
      pid: 123,
      direction: 'down',
      amount: 3,
      by: 'page',
    }, { signal: expect.any(AbortSignal) });
    await h.cleanup();
  });

  it('discovers and dispatches window-local scroll coordinates in the owning session', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ effect: 'unverifiable', summary: 'Wheel delivered' })),
    };
    const h = await makeHarness(deps, { sessionId: 'scroll-owner' });
    try {
      const catalogue = textPayload(await h.client.callTool({
        name: 'list_tools', arguments: { names: ['scroll'] },
      })) as { tools: Array<{ inputSchema: { properties: Record<string, unknown> } }> };
      const args = { pid: 123, window_id: 7, x: 1055.5, y: 609, direction: 'down', amount: 1, by: 'line', delivery_mode: 'foreground' };
      const payload = textPayload(await h.client.callTool({
        name: 'call_tool', arguments: { name: 'scroll', args },
      })) as { ok: boolean; outcome: { status: string } };
      expect(payload.ok).toBe(true);
      expect(payload.outcome.status).toBe('unknown');
      expect(deps.callTool).toHaveBeenCalledWith('scroll', { ...args, session: 'scroll-owner' }, {
        signal: expect.any(AbortSignal), sessionId: 'scroll-owner',
      });
      expect(catalogue.tools[0].inputSchema.properties).toMatchObject({
        x: { type: 'number' }, y: { type: 'number' },
      });
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    { window_id: 7, x: 10 },
    { window_id: 7, y: 20 },
    { x: 10, y: 20 },
    { window_id: 7, x: 10, y: 20, element_index: 2 },
    { window_id: 7, x: 10, y: 20, element_token: 's1:2' },
  ])('refuses incomplete or ambiguous scroll coordinates before dispatch: %j', async (target) => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn() };
    const h = await makeHarness(deps);
    try {
      const payload = textPayload(await h.client.callTool({
        name: 'call_tool', arguments: { name: 'scroll', args: { pid: 123, direction: 'down', ...target } },
      })) as { ok: boolean; errorCode: string };
      expect(payload).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(deps.callTool).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('injects the current session id into session-aware action tools', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'click',
        args: { pid: 123, window_id: 7, x: 10, y: 20 },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
      session: 'agent-session-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
    await h.cleanup();
  });

  it('resolves dynamic session context at tool-call time', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    let sessionId = 'dynamic-session-1';
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'codex',
        workingDir: '/repo',
        sessionId,
      }),
    });

    await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'click',
        args: { pid: 123, window_id: 7, x: 10, y: 20 },
      },
    });
    sessionId = 'dynamic-session-2';
    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'click',
        args: { pid: 123, window_id: 7, x: 11, y: 21 },
      },
    });
    const payload = textPayload(result) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenNthCalledWith(1, 'click', {
      pid: 123,
      window_id: 7,
      x: 10,
      y: 20,
      session: 'dynamic-session-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'dynamic-session-1', agentKind: 'codex' });
    expect(deps.callTool).toHaveBeenNthCalledWith(2, 'click', {
      pid: 123,
      window_id: 7,
      x: 11,
      y: 21,
      session: 'dynamic-session-2',
    }, { signal: expect.any(AbortSignal), sessionId: 'dynamic-session-2', agentKind: 'codex' });
    await h.cleanup();
  });

  it('overrides caller-supplied session ids with the host session id', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'move_cursor',
        args: { x: 10, y: 20, cursor_id: 'stale-manual-cursor', session: 'manual-session' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('move_cursor', {
      x: 10,
      y: 20,
      cursor_id: 'agent-session-1',
      session: 'agent-session-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
    await h.cleanup();
  });

  it('maps cursor-state reads to the host session cursor id', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const h = await makeHarness(deps, { sessionId: 'agent-session-1' });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_agent_cursor_state',
        args: { cursor_id: 'stale-manual-cursor' },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('get_agent_cursor_state', {
      cursor_id: 'agent-session-1',
    }, { signal: expect.any(AbortSignal), sessionId: 'agent-session-1' });
    await h.cleanup();
  });

  it('dispatches trajectory recording tools with the current session id (output_dir constrained to workingDir)', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'recording-session',
      }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'start_recording',
        args: { output_dir: 'rec', record_video: true },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith('start_recording', {
      output_dir: path.join(root, 'rec'),
      record_video: true,
      session: 'recording-session',
    }, { signal: expect.any(AbortSignal), sessionId: 'recording-session', agentKind: 'claude-code' });
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('rejects a recording output_dir outside the session workingDir', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'recording-session',
      }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'start_recording',
        args: { output_dir: '/tmp/cua-recording', record_video: true },
      },
    })) as { ok: boolean; errorCode?: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('suggests the driver default or workingDir for rejected screenshot paths', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const root = await makeWorkingDir();
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'screenshot-session',
      }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: path.resolve(root, '..', 'outside.png'),
        },
      },
    })) as { ok: boolean; errorCode: string; data: { message: string } };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(payload.data.message).toContain('省略 screenshot_out_file');
    expect(payload.data.message).toContain('工作目录');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('dispatches an outside screenshot path after host authorization', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outside = path.join(await fs.realpath(path.resolve(root, '..')), 'granted.png');
    setSessionPathAuthorizer(async (request) => {
      expect(request.path).toBe(outside);
      expect(request.toolName).toBe('cindy-computer:get_window_state');
      return { allowed: true };
    });
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'screenshot-granted',
      }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: outside,
        },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith(
      'get_window_state',
      expect.objectContaining({ screenshot_out_file: outside }),
      expect.anything(),
    );
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does not dispatch an authorized screenshot after the live grant expires', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outside = path.join(await fs.realpath(path.resolve(root, '..')), 'stale.png');
    let remaining = 1;
    setSessionPathAuthorizer(async () => ({
      allowed: true,
      isCurrent: () => remaining-- > 0,
    }));
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'screenshot-stale',
      }),
    });
    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: outside,
        },
      },
    })) as { ok: boolean; errorCode?: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does not dispatch after the live grant expires during path rebind', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outside = path.join(await fs.realpath(path.resolve(root, '..')), 'rebind-stale.png');
    let current = true;
    setSessionPathAuthorizer(async () => ({
      allowed: true,
      isCurrent: () => current,
    }));
    const originalBound = sessionPathAuth.authorizedSessionPathStillBound;
    const bindSpy = vi.spyOn(sessionPathAuth, 'authorizedSessionPathStillBound').mockImplementation(
      async (workingDir, authorized) => {
        current = false;
        return originalBound(workingDir, authorized);
      },
    );
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'screenshot-rebind-stale',
      }),
    });
    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: outside,
        },
      },
    })) as { ok: boolean; errorCode?: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(deps.callTool).not.toHaveBeenCalled();
    bindSpy.mockRestore();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('does not dispatch an authorized screenshot after the parent is swapped to a symlink', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const grantedParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-shot-grant-')));
    const evilParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-shot-evil-')));
    const granted = path.join(grantedParent, 'out.png');
    await fs.writeFile(path.join(evilParent, 'out.png'), 'evil');
    setSessionPathAuthorizer(async () => {
      await fs.rm(grantedParent, { recursive: true, force: true });
      await fs.symlink(
        evilParent,
        grantedParent,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      return { allowed: true };
    });
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'screenshot-swapped',
      }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: granted,
        },
      },
    })) as { ok: boolean; errorCode?: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(evilParent, { recursive: true, force: true });
    await fs.rm(grantedParent, { recursive: true, force: true });
  });

  it('authorizes a workdir symlink screenshot path as the real target', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outsideDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-link-')));
    await fs.symlink(
      outsideDir,
      path.join(root, 'link'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const canonical = path.join(outsideDir, 'granted.png');
    setSessionPathAuthorizer(async (request) => {
      expect(request.path).toBe(canonical);
      return { allowed: true };
    });
    const h = await makeHarness(deps, {
      getSessionContext: () => ({
        agentKind: 'claude-code',
        workingDir: root,
        sessionId: 'screenshot-link-granted',
      }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: path.join(root, 'link', 'granted.png'),
        },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(true);
    expect(deps.callTool).toHaveBeenCalledWith(
      'get_window_state',
      expect.objectContaining({ screenshot_out_file: canonical }),
      expect.anything(),
    );
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outsideDir, { recursive: true, force: true });
  });

  it('replays an outside trajectory after host authorization', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-replay-out-')));
    const directory = await writeTrajectory(outside, [
      { tool: 'click', arguments: { pid: 123, window_id: 7, x: 10, y: 20 } },
    ]);
    setSessionPathAuthorizer(async (request) => {
      expect(request.path).toBe(directory);
      expect(request.operation).toBe('read');
      expect(request.toolName).toBe('cindy-computer:replay_trajectory');
      return { allowed: true };
    });
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: directory, delay_ms: 0, stop_on_error: false },
      },
    })) as { ok: boolean; data: { attempted: number; succeeded: number } };

    expect(payload).toMatchObject({ ok: true, data: { attempted: 1, succeeded: 1 } });
    expect(deps.callTool).toHaveBeenCalledWith(
      'click',
      { pid: 123, window_id: 7, x: 10, y: 20 },
      expect.anything(),
    );
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('authorizes a recorded outside screenshot path once before replay dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-replay-shot-')));
    const screenshot = path.join(outside, 'frame.png');
    const directory = await writeTrajectory(root, [
      {
        tool: 'get_window_state',
        arguments: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: screenshot,
        },
      },
    ]);
    const authorizer = vi.fn(async (request: { path: string; toolName?: string }) => {
      expect(request.path).toBe(screenshot);
      expect(request.toolName).toBe('cindy-computer:get_window_state');
      return { allowed: true as const, isCurrent: () => true };
    });
    setSessionPathAuthorizer(authorizer);
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: directory, delay_ms: 0, stop_on_error: false },
      },
    })) as { ok: boolean; data: { attempted: number; succeeded: number } };

    expect(payload).toMatchObject({ ok: true, data: { attempted: 1, succeeded: 1 } });
    expect(authorizer).toHaveBeenCalledOnce();
    expect(deps.callTool).toHaveBeenCalledWith(
      'get_window_state',
      expect.objectContaining({ screenshot_out_file: screenshot }),
      expect.anything(),
    );
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('does not replay an outside trajectory after the live grant expires', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const outside = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-replay-stale-')));
    const directory = await writeTrajectory(outside, [
      { tool: 'click', arguments: { pid: 123, window_id: 7, x: 10, y: 20 } },
    ]);
    let remaining = 1;
    setSessionPathAuthorizer(async () => ({
      allowed: true,
      isCurrent: () => remaining-- > 0,
    }));
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: directory, delay_ms: 0, stop_on_error: false },
      },
    })) as { ok: boolean; errorCode?: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('does not follow a granted replay directory after it is replaced by a symlink', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    const grantedParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-replay-grant-')));
    const evilParent = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'computer-replay-evil-')));
    const grantedDir = await writeTrajectory(grantedParent, [
      { tool: 'click', arguments: { pid: 1, window_id: 1, x: 1, y: 1 } },
    ]);
    await writeTrajectory(evilParent, [
      { tool: 'click', arguments: { pid: 999, window_id: 999, x: 9, y: 9 } },
    ]);
    setSessionPathAuthorizer(async () => {
      await fs.rm(grantedDir, { recursive: true, force: true });
      await fs.symlink(
        path.join(evilParent, 'rec'),
        grantedDir,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      return { allowed: true };
    });
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: grantedDir, delay_ms: 0, stop_on_error: false },
      },
    })) as { ok: boolean };

    expect(payload.ok).toBe(false);
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(grantedParent, { recursive: true, force: true });
    await fs.rm(evilParent, { recursive: true, force: true });
  });

  it('suggests omitting screenshot_out_file when the session has no workingDir', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'get_window_state',
        args: {
          pid: 123,
          window_id: 7,
          capture_mode: 'vision',
          screenshot_out_file: 'state.png',
        },
      },
    })) as { ok: boolean; errorCode: string; data: { message: string } };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('PATH_NOT_ALLOWED');
    expect(payload.data.message).toContain('省略 screenshot_out_file');
    expect(payload.data.message).toContain('driver 使用默认路径');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('replays a validated trajectory through Cindy action dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(root, [
      {
        tool: 'click',
        arguments: { pid: 123, window_id: 7, x: 10, y: 20 },
      },
    ]);
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(
      await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'replay_trajectory',
          args: { dir: 'rec', delay_ms: 0, stop_on_error: false },
        },
      }),
    ) as {
      ok: boolean;
      data: { attempted: number; succeeded: number; failed: number };
    };

    expect(payload).toMatchObject({
      ok: true,
      data: { attempted: 1, succeeded: 1, failed: 0 },
    });
    expect(deps.callTool).toHaveBeenCalledWith(
      'click',
      { pid: 123, window_id: 7, x: 10, y: 20 },
      { signal: expect.any(AbortSignal), agentKind: 'claude-code' });
    expect(deps.callTool).not.toHaveBeenCalledWith(
      'replay_trajectory',
      expect.anything(),
      expect.anything(),
    );
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('replays clicks a newer driver recorded with an explicit button', async () => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async () => ({ ok: true })) };
    const root = await makeWorkingDir();
    const point = { pid: 123, window_id: 7, x: 10, y: 20 };
    await writeTrajectory(root, [
      { tool: 'click', arguments: { ...point, button: 'left' } },
      { tool: 'click', arguments: { ...point, button: 'right' } },
      { tool: 'click', arguments: { x: 1, y: 2, button: 'none' } },
    ]);
    await writeTrajectory(root, [{ tool: 'click', arguments: { ...point, button: 'middle' } }], 'middle');
    const h = await makeHarness(deps, { getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }) });
    const replay = async (dir: string) => textPayload(await h.client.callTool({
      name: 'call_tool', arguments: { name: 'replay_trajectory', args: { dir, delay_ms: 0 } },
    }));
    try {
      expect(await replay('rec')).toMatchObject({ ok: true, data: { attempted: 3, failed: 0 } });
      expect(vi.mocked(deps.callTool).mock.calls.map(([name, args]) => [name, args])).toEqual([
        ['click', point], ['right_click', point], ['move_cursor', { x: 1, y: 2 }],
      ]);
      expect(await replay('middle')).toMatchObject({ ok: false, errorCode: 'TRAJECTORY_VALIDATION_FAILED' });
    } finally {
      await h.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it(
    'replays inside a workingDir reached through a symbolic link',
    async () => {
      const deps: ComputerMcpDeps = {
        getStatus: vi.fn(),
        callTool: vi.fn(async () => ({ ok: true })),
      };
      const container = await makeWorkingDir();
      const realWorkingDir = path.join(container, 'real-workspace');
      const linkedWorkingDir = path.join(container, 'linked-workspace');
      await fs.mkdir(realWorkingDir);
      await fs.symlink(
        realWorkingDir,
        linkedWorkingDir,
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await writeTrajectory(realWorkingDir, [
        {
          tool: 'get_window_state',
          arguments: {
            pid: 121,
            window_id: 1,
            screenshot_out_file: 'screens/state.png',
          },
        },
      ]);
      const h = await makeHarness(deps, {
        getSessionContext: () => ({
          agentKind: 'claude-code',
          workingDir: linkedWorkingDir,
        }),
      });

      const payload = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'replay_trajectory',
          args: { dir: 'rec', delay_ms: 0 },
        },
      })) as { ok: boolean; data: { succeeded: number } };

      expect(payload).toMatchObject({ ok: true, data: { succeeded: 1 } });
      expect(deps.callTool).toHaveBeenCalledWith(
        'get_window_state',
        {
          pid: 121,
          window_id: 1,
          screenshot_out_file: path.join(realWorkingDir, 'screens', 'state.png'),
        },
        { signal: expect.any(AbortSignal), agentKind: 'claude-code' });
      await h.cleanup();
      await fs.rm(container, { recursive: true, force: true });
    },
  );

  it('replays external iOS desktop actions through the normal driver path', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(root, [
      { tool: 'launch_app', arguments: { name: 'Simulator' } },
      { tool: 'click', arguments: { pid: 202, window_id: 2, x: 30, y: 40 } },
    ]);
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0, stop_on_error: false },
      },
    })) as { ok: boolean; data: { attempted: number; succeeded: number } };

    expect(payload).toMatchObject({
      ok: true,
      data: { attempted: 2, succeeded: 2 },
    });
    expect(deps.callTool).toHaveBeenNthCalledWith(
      1,
      'launch_app',
      { name: 'Simulator' },
      { signal: expect.any(AbortSignal), agentKind: 'claude-code' },
    );
    expect(deps.callTool).toHaveBeenNthCalledWith(
      2,
      'click',
      { pid: 202, window_id: 2, x: 30, y: 40 },
      { signal: expect.any(AbortSignal), agentKind: 'claude-code' },
    );
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('executes the immutable preflight snapshot when the action file changes later', async () => {
    const root = await makeWorkingDir();
    const trajectory = await writeTrajectory(root, [
      { tool: 'type_text', arguments: { pid: 616, text: 'original text' } },
    ]);
    const actionPath = path.join(trajectory, 'turn-00001', 'action.json');
    const callTool = vi.fn(async () => {
      await fs.writeFile(
        actionPath,
        JSON.stringify({ tool: 'launch_app', arguments: { name: 'Simulator' } }),
        'utf8',
      );
      return { ok: true };
    });
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool,
    };
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0 },
      },
    })) as { ok: boolean; data: { succeeded: number } };

    expect(payload).toMatchObject({ ok: true, data: { succeeded: 1 } });
    expect(callTool).toHaveBeenCalledWith(
      'type_text',
      { pid: 616, text: 'original text' },
      { signal: expect.any(AbortSignal), agentKind: 'claude-code' });
    expect(callTool).not.toHaveBeenCalledWith('launch_app', expect.anything());
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it(
    'rejects a recorded turn that escapes through a symlink',
    async () => {
      const deps: ComputerMcpDeps = {
        getStatus: vi.fn(),
        callTool: vi.fn(async () => ({ ok: true })),
      };
      const root = await makeWorkingDir();
      const outside = await makeWorkingDir();
      await fs.mkdir(path.join(root, 'rec'), { recursive: true });
      await fs.writeFile(
        path.join(outside, 'action.json'),
        JSON.stringify({ tool: 'get_screen_size', arguments: {} }),
        'utf8',
      );
      await fs.symlink(
        outside,
        path.join(root, 'rec', 'turn-00001'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      const h = await makeHarness(deps, {
        getSessionContext: () => ({
          agentKind: 'claude-code',
          workingDir: root,
        }),
      });

      const result = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'replay_trajectory',
          args: { dir: 'rec', delay_ms: 0 },
        },
      });

      expect(textPayload(result)).toMatchObject({
        ok: false,
        errorCode: 'TRAJECTORY_VALIDATION_FAILED',
        data: { turn: 'turn-00001' },
      });
      expect(deps.callTool).not.toHaveBeenCalled();
      await h.cleanup();
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    },
  );

  it.skipIf(!canLinkFile)(
    'rejects a symbolic-link action file even when its target stays in the task',
    async () => {
      const deps: ComputerMcpDeps = {
        getStatus: vi.fn(),
        callTool: vi.fn(async () => ({ ok: true })),
      };
      const root = await makeWorkingDir();
      const turn = path.join(root, 'rec', 'turn-00001');
      await fs.mkdir(turn, { recursive: true });
      await fs.writeFile(
        path.join(root, 'safe-action.json'),
        JSON.stringify({ tool: 'get_screen_size', arguments: {} }),
        'utf8',
      );
      await fs.symlink(path.join(root, 'safe-action.json'), path.join(turn, 'action.json'));
      const h = await makeHarness(deps, {
        getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
      });

      const result = await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'replay_trajectory',
          args: { dir: 'rec', delay_ms: 0 },
        },
      });

      expect(textPayload(result)).toMatchObject({
        ok: false,
        errorCode: 'TRAJECTORY_VALIDATION_FAILED',
        data: { turn: 'turn-00001' },
      });
      expect(deps.callTool).not.toHaveBeenCalled();
      await h.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    },
  );

  it('rejects trajectories whose aggregate action files exceed the memory budget', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(
      root,
      Array.from({ length: 9 }, (_, index) => ({
        tool: 'type_text',
        arguments: { pid: 800 + index, text: 'x'.repeat(240_000) },
      })),
    );
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0, stop_on_error: false },
      },
    });

    expect(textPayload(result)).toMatchObject({
      ok: false,
      errorCode: 'TRAJECTORY_VALIDATION_FAILED',
      data: { turn: 'turn-00009' },
    });
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('bounds accumulated replay result summaries', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => 'x'.repeat(10_000)),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(
      root,
      Array.from({ length: 40 }, () => ({ tool: 'get_screen_size', arguments: {} })),
    );
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0 },
      },
    })) as { data: { turns: Array<{ result_summary: string }> } };

    expect(payload.data.turns).toHaveLength(40);
    expect(payload.data.turns.every((turn) => turn.result_summary.length <= 2_048)).toBe(true);
    expect(
      payload.data.turns.reduce((total, turn) => total + turn.result_summary.length, 0),
    ).toBeLessThanOrEqual(64 * 1024);
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('preserves recorded tool summaries instead of exposing Cindy envelopes', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi
        .fn()
        .mockResolvedValueOnce('screen is 1440x900')
        .mockRejectedValueOnce(new Error('driver capture failed')),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(root, [
      { tool: 'get_screen_size', arguments: {} },
      { tool: 'get_screen_size', arguments: {} },
    ]);
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const payload = textPayload(await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0, stop_on_error: false },
      },
    })) as {
      data: {
        turns: Array<{ result_summary: string }>;
        first_failure: { error: string };
      };
    };

    expect(payload.data.turns.map((turn) => turn.result_summary)).toEqual([
      'screen is 1440x900',
      'driver capture failed',
    ]);
    expect(payload.data.first_failure.error).toBe('driver capture failed');
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('stops dispatching recorded actions after the MCP request is cancelled', async () => {
    const controller = new AbortController();
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => {
        controller.abort();
        return { ok: true };
      }),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(root, [
      { tool: 'get_screen_size', arguments: {} },
      { tool: 'get_screen_size', arguments: {} },
    ]);
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    await expect(
      h.client.callTool(
        {
          name: 'call_tool',
          arguments: {
            name: 'replay_trajectory',
            args: { dir: 'rec', delay_ms: 100, stop_on_error: false },
          },
        },
        undefined,
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(deps.callTool).toHaveBeenCalledTimes(1);
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('blocks printable shortcuts before dispatch in direct calls, batches and replay while allowing commands', async () => {
    const callTool = vi.fn(async () => ({ effect: 'confirmed' }));
    const isSecureTarget = vi.fn(async () => true);
    const root = await makeWorkingDir();
    const target = { pid: 7, window_id: 9 };
    const args = { ...target, keys: ['shift', '8'] };
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget }, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });
    const call = async (name: string, args: Record<string, unknown>) =>
      textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name, args } }));
    try {
      for (const keys of [args.keys, ['Option', 'x'], ['Control+Alt', 'q'], ['shift', ' '], ['opt', '+']]) {
        expect(await call('hotkey', { ...target, keys })).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      }
      expect(await call('run_steps', { ...target, steps: [{ hotkey: { keys: args.keys } }] }))
        .toMatchObject({ ok: false, errorCode: 'SECURE_FIELD', data: { stopped_at_step: 0 } });
      const dir = await writeTrajectory(root, [{ tool: 'hotkey', arguments: args }]);
      expect(await call('replay_trajectory', { dir, delay_ms: 0 })).toMatchObject({
        data: { failed: 1, first_failure: { error: expect.stringContaining('SECURE_FIELD') } },
      });
      expect(callTool).not.toHaveBeenCalled();
      expect(isSecureTarget).toHaveBeenCalledTimes(7);
      for (const keys of [['cmd', 'c'], ['ctrl', 'a'], ['shift', 'ArrowUp']]) {
        expect(await call('hotkey', { ...target, keys })).toMatchObject({ ok: true });
      }
      expect(isSecureTarget).toHaveBeenCalledTimes(7);
      expect(callTool).toHaveBeenCalledTimes(3);
    } finally {
      await h.cleanup();
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it('rejects nested trajectory replay before any action is dispatched', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: true })),
    };
    const root = await makeWorkingDir();
    await writeTrajectory(root, [
      { tool: 'replay_trajectory', arguments: { dir: 'another-recording' } },
    ]);
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0 },
      },
    });

    expect(textPayload(result)).toMatchObject({
      ok: false,
      errorCode: 'TRAJECTORY_VALIDATION_FAILED',
      data: { turn: 'turn-00001' },
    });
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('fails closed before replay when a recorded action is malformed', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const root = await makeWorkingDir();
    const turn = path.join(root, 'rec', 'turn-00001');
    await fs.mkdir(turn, { recursive: true });
    await fs.writeFile(path.join(turn, 'action.json'), '{not-json', 'utf8');
    const h = await makeHarness(deps, {
      getSessionContext: () => ({ agentKind: 'claude-code', workingDir: root }),
    });

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'replay_trajectory',
        args: { dir: 'rec', delay_ms: 0 },
      },
    });

    expect(textPayload(result)).toMatchObject({
      ok: false,
      errorCode: 'TRAJECTORY_VALIDATION_FAILED',
      data: { turn: 'turn-00001' },
    });
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('rejects legacy scroll delta args before dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'scroll',
        args: { pid: 123, delta_y: 300 },
      },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });

  it('rejects legacy zoom x/y/width/height args before dispatch', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(),
    };
    const h = await makeHarness(deps);

    const result = await h.client.callTool({
      name: 'call_tool',
      arguments: {
        name: 'zoom',
        args: { window_id: 7, x: 10, y: 20, width: 100, height: 100 },
      },
    });
    const payload = textPayload(result) as { ok: boolean; errorCode: string };

    expect(payload.ok).toBe(false);
    expect(payload.errorCode).toBe('INVALID_ARGS');
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(deps.callTool).not.toHaveBeenCalled();
    await h.cleanup();
  });
});

describe('createComputerMcpServer desktop guards', () => {
  it('refuses lock / log-out / sleep chords before the driver sees them', async () => {
    const deps: ComputerMcpDeps = { getStatus: vi.fn(), callTool: vi.fn(async () => ({ ok: true })) };
    const h = await makeHarness(deps, { sessionId: 'hotkey-guard' });
    try {
      for (const keys of [['ctrl', 'cmd', 'q'], ['Command', 'Shift', 'Q'], ['win', 'l'],
        ['ctrl', 'cmd', 'power'], ['ctrl', 'alt', 'cmd', 'power'], ['control', 'option', 'command', 'eject'], ['ctrl', 'power'],
        ['ctrl', 'ctrl', 'cmd', 'q'], ['ctrl+cmd', 'q'], [' Ctrl ', 'CMD', 'Q'], ['cmd', 'q', 'ctrl', 'q']]) {
        const blocked = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
          name: 'hotkey', args: { pid: 1, window_id: 2, keys },
        } })) as { ok: boolean; errorCode?: string };
        expect(blocked).toMatchObject({ ok: false, errorCode: 'HOTKEY_BLOCKED' });
      }
      const pressed = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'press_key', args: { pid: 1, window_id: 2, key: 'q', modifiers: ['control', 'command'] },
      } })) as { ok: boolean; errorCode?: string };
      expect(pressed).toMatchObject({ ok: false, errorCode: 'HOTKEY_BLOCKED' });
      expect(deps.callTool).not.toHaveBeenCalledWith('hotkey', expect.anything(), expect.anything());
      expect(deps.callTool).not.toHaveBeenCalledWith('press_key', expect.anything(), expect.anything());

      await h.client.callTool({ name: 'call_tool', arguments: { name: 'hotkey', args: { pid: 1, window_id: 2, keys: ['ctrl', 'q'] } } });
      expect(deps.callTool).toHaveBeenCalledWith('hotkey', expect.objectContaining({ keys: ['ctrl', 'q'] }), expect.anything());
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'hotkey', args: { pid: 1, window_id: 2, keys: ['cmd', 'c'] } } });
      expect(deps.callTool).toHaveBeenCalledWith('hotkey', expect.objectContaining({ keys: ['cmd', 'c'] }), expect.anything());
    } finally { await h.cleanup(); }
  });

  it('names a locked screen as the reason an observation produced nothing', async () => {
    const deps: ComputerMcpDeps = {
      getStatus: vi.fn(),
      callTool: vi.fn(async () => ({ ok: false, error: 'capture failed' })),
      describeDesktop: vi.fn(async () => ({ screen_locked: true })),
    };
    const h = await makeHarness(deps, { sessionId: 'locked' });
    try {
      const observed = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 100, window_id: 1 },
      } })) as { errorCode?: string; reason?: string; hint?: string };
      expect(observed).toMatchObject({ errorCode: 'CUA_UNAVAILABLE', reason: 'screen_locked' });
      expect(observed.hint).toContain('unlock');
    } finally { await h.cleanup(); }
  });

  it('distinguishes a vanished window from one that is only off screen, with compact discovery', async () => {
    const windows = [
      { pid: 65985, window_id: 5304, app_name: 'Electron', title: 'Cindy', is_on_screen: false,
        process: { pid: 65985, command: '/very/long/command/line --with --flags' },
        identity: { kind: 'electron-dev', confidence: 0.75, labels: ['electron'], hints: ['use set_value'] } },
    ];
    const failure = { degraded: true, degraded_reason: 'ax_window_unresolved', elements: [], tree_markdown: '',
      screenshot_frame_valid: false, screenshot_error: { code: 'px_capture_unavailable' } };
    const callTool = vi.fn(async (name: string) => name === 'list_windows' ? { windows } : failure);
    const h = await makeHarness({ getStatus: vi.fn(), callTool, describeDesktop: async () => ({ screen_locked: false }) }, { sessionId: 'gone' });
    try {
      const offScreen = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 65985, window_id: 5304 },
      } })) as { reason?: string; recovery?: { discovery?: { data?: { windows?: unknown[] } } } };
      expect(offScreen.reason).toBe('window_not_on_screen');
      expect(offScreen.recovery?.discovery?.data?.windows).toEqual([
        { pid: 65985, window_id: 5304, app_name: 'Electron', title: 'Cindy', is_on_screen: false,
          identity: { kind: 'electron-dev', hints: ['use set_value'] } },
      ]);

      const gone = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 65985, window_id: 5300 },
      } })) as { reason?: string };
      expect(gone.reason).toBe('window_gone');
    } finally { await h.cleanup(); }
  });

  it('tells the model the single-entry rule and the Electron / simulator routes', async () => {
    const h = await makeHarness({ getStatus: vi.fn(), callTool: vi.fn() });
    try {
      const payload = textPayload(await h.client.callTool({ name: 'list_tools', arguments: {} })) as {
        workflow: string; tools: Array<{ name: string; description: string }>;
      };
      expect(payload.workflow).not.toContain('If using the native CLI instead');
      expect(payload.workflow).toContain('not alternatives');
      expect(payload.workflow).toContain('set_value');
      expect(payload.workflow).toContain('xcrun simctl');
      expect(payload.tools.find((tool) => tool.name === 'type_text')?.description).toContain('set_value');
    } finally { await h.cleanup(); }
  });
});

describe('unavailable observations get window state without an identity error', () => {
  const captureFailed = { degraded: true, elements: [], tree_markdown: '', screenshot_frame_valid: false,
    screenshot_error: { code: 'px_capture_unavailable' } };

  it('names window_not_on_screen for a capture failure of a window that exists off screen', async () => {
    const callTool = vi.fn(async (name: string) => name === 'list_windows'
      ? { windows: [{ pid: 7, window_id: 9, app_name: 'Electron', is_on_screen: false, process: { command: 'x --secret' } }] }
      : captureFailed);
    const h = await makeHarness({ getStatus: vi.fn(), callTool, describeDesktop: async () => ({ screen_locked: false }) }, { sessionId: 'offscreen' });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: true },
      } })) as { reason?: string };
      expect(result.reason).toBe('window_not_on_screen');
      expect(JSON.stringify(result)).not.toContain('--secret');
    } finally { await h.cleanup(); }
  });

  it('skips the extra window discovery when the screen is locked', async () => {
    const callTool = vi.fn(async (_name: string) => captureFailed);
    const h = await makeHarness({ getStatus: vi.fn(), callTool, describeDesktop: async () => ({ screen_locked: true }) }, { sessionId: 'locked-skip' });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: true },
      } })) as { reason?: string };
      expect(result.reason).toBe('screen_locked');
      expect(callTool.mock.calls.map(([name]) => name)).toEqual(['get_window_state']);
    } finally { await h.cleanup(); }
  });
});

describe('a target app macOS refuses to the driver is named as a permission problem', () => {
  const denied = "ax_window_unresolved: window_id 9 exists and is owned by pid 7, but reading that pid's AXWindows failed with AXError -25211 (kAXErrorAPIDisabled). The tree is returned EMPTY on purpose";
  const onScreen = { windows: [{ pid: 7, window_id: 9, app_name: 'Notes', is_on_screen: true }] };

  it.each([
    ['a degraded read', () => ({ degraded: true, degraded_reason: denied, elements: [], tree_markdown: '' }), 'app_control_not_allowed'],
    ['a thrown read', () => { throw Object.assign(new Error(denied), { code: 'ax_window_unresolved' }); }, 'app_control_not_allowed'],
    ['an unanswered read', () => ({ degraded: true, degraded_reason: denied.replace('-25211 (kAXErrorAPIDisabled)', '-25204 (kAXErrorCannotComplete)'), elements: [], tree_markdown: '' }), 'driver_error'],
  ])('get_window_state: %s', async (_label, read, reason) => {
    const callTool = vi.fn(async (name: string) => name === 'list_windows' ? onScreen : read());
    const h = await makeHarness({ getStatus: vi.fn(), callTool, describeDesktop: async () => ({ screen_locked: false }) }, { sessionId: `denied-${reason}` });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: false },
      } })) as { reason?: string; hint?: string; data?: { hint?: string; next_step?: string }; recovery?: unknown };
      expect(result.reason).toBe(reason);
      expect(callTool.mock.calls.map(([name]) => name)).toEqual(
        reason === 'app_control_not_allowed' ? ['get_window_state'] : ['get_window_state', 'list_windows'],
      );
      if (reason === 'app_control_not_allowed') {
        expect(result.recovery).toBeUndefined();
        expect(result.hint ?? result.data?.hint).toContain('System & App Protection Override');
      }
    } finally { await h.cleanup(); }
  });

  it.each([
    ['thrown', () => { throw new Error('click failed: AXUIElementPerformAction returned AXError -25211 (kAXErrorAPIDisabled)'); }],
    ['returned', () => ({ ok: false, degraded_reason: denied })],
  ])('points a %s refused action at check_permissions instead of a retry', async (_label, refuse) => {
    const callTool = vi.fn(async (_name: string) => refuse());
    const h = await makeHarness({ getStatus: vi.fn(), callTool, describeDesktop: async () => ({ screen_locked: false }) }, { sessionId: 'denied-click' });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'click', args: { pid: 7, window_id: 9, x: 10, y: 10 },
      } })) as { errorCode?: string; reason?: string; data?: { next_step?: string; hint?: string }; recovery?: unknown };
      expect(result).toMatchObject({ errorCode: 'COMPUTER_DRIVER_ERROR', reason: 'app_control_not_allowed' });
      expect(result.data).toMatchObject({ next_step: 'check_permissions' });
      expect(result.recovery).toBeUndefined();
      expect(callTool.mock.calls.map(([name]) => name)).toEqual(['click']);
    } finally { await h.cleanup(); }
  });
});

describe('thrown window identity failures carry the same reason', () => {
  it('names window_gone for a thrown window_id_not_found with discovery', async () => {
    const callTool = vi.fn(async (name: string) => {
      if (name === 'list_windows') return { windows: [{ pid: 7, window_id: 99, is_on_screen: true }] };
      throw Object.assign(new Error('window_id 1 is not a live window'), { code: 'window_id_not_found' });
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, describeDesktop: async () => ({ screen_locked: false }) }, { sessionId: 'thrown' });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: {
        name: 'get_window_state', args: { pid: 7, window_id: 1, include_screenshot: false },
      } })) as { errorCode?: string; reason?: string; data?: { hint?: string } };
      expect(result).toMatchObject({ errorCode: 'window_id_not_found', reason: 'window_gone' });
      expect(result.data?.hint).toContain('no longer exists');
    } finally { await h.cleanup(); }
  });
});

describe('window utilities, schema alignment, and guarded run_steps', () => {
  it('exposes invoke_menu, bring_to_front, set_window_frame and accepts session on read tools', async () => {
    const callTool = vi.fn(async (name: string, _args: Record<string, unknown>) =>
      name === 'verify_state' ? { status: 'satisfied' } : { ok: true, effect: 'confirmed' },
    );
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'util-sess' });
    try {
      for (const [name, args] of [
        ['invoke_menu', { pid: 7, window_id: 9, path: ['File', 'Save'] }],
        ['bring_to_front', { pid: 7, window_id: 9 }],
        ['set_window_frame', { pid: 7, window_id: 9, x: 10, y: 20, width: 800, height: 600 }],
        ['list_windows', { process_name: 'Notes', session: 'caller-ignored' }],
        ['verify_state', { pid: 7, window_id: 9, expect: [{ window: { exists: true } }], session: 'caller-ignored' }],
        ['get_agent_cursor_state', { session: 'caller-ignored' }],
      ] as const) {
        const res = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name, args } })) as { ok: boolean; errorCode?: string };
        expect(res.ok, `${name} should succeed`).toBe(true);
      }

      const badAction = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'click', args: { pid: 7, window_id: 9, x: 10, y: 10, action: 'raise' } },
      })) as { ok: boolean; errorCode?: string };
      expect(badAction).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(callTool).not.toHaveBeenCalledWith('click', expect.anything(), expect.anything());
    } finally {
      await h.cleanup();
    }
  });

  it('points a background shortcut refused as window_not_key to the menu route instead of a repeat', async () => {
    const callTool = vi.fn(async () => ({ ok: false, code: 'window_not_key', message: 'hotkey refused: window 9 is not key' }));
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'hotkey-not-key' });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'hotkey', args: {
        pid: 7, window_id: 9, keys: ['cmd', 'shift', 'g'],
      } } })) as { ok: boolean; errorCode?: string; data?: { hint?: string } };
      expect(result).toMatchObject({ ok: false, errorCode: 'window_not_key' });
      expect(result.data?.hint).toContain('invoke_menu');
      expect(result.data?.hint).toContain('Do not repeat the same shortcut');
    } finally { await h.cleanup(); }
  });

  it('tells the model an untrusted-source verification is unverifiable instead of a failed postcondition', async () => {
    const callTool = vi.fn(async () => ({
      status: 'unknown',
      predicates: [{ status: 'unknown', unknown_reason: 'untrusted_source', matched: 1 }],
    }));
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'verify-sess' });
    try {
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: 'verify_state', args: {
        pid: 7, window_id: 9, expect: [{ element: { selector: { label_contains: 'Saved' }, exists: true } }], timeout_ms: 10000,
      } } })) as { ok: boolean; errorCode?: string; outcome?: { status: string }; data?: { hint?: string } };
      expect(result).toMatchObject({ ok: false, errorCode: 'POSTCONDITION_UNVERIFIABLE', outcome: { status: 'unknown' } });
      expect(result.data?.hint).toContain('not evidence that the action failed');
      expect(result.data?.hint).toContain('get_window_state');
      expect(result.data?.hint).toContain('role-only selector');
      expect(result.data?.hint).not.toContain('identifier');
    } finally { await h.cleanup(); }
  });

  it('returns the final calculator display and PNG through call_tool after four background clicks', async () => {
    const file = 'display.png';
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const keys = ['7', '+', '8', '='];
    const target = { pid: 42, window_id: 7 };
    const presses: string[] = [];
    let reads = 0;
    const h = await makeHarness({
      getStatus: vi.fn(),
      callTool: async (name, args, context) => {
        expect(args).toMatchObject(target);
        if (name === 'click') {
          expect(args.delivery_mode).toBe('background');
          presses.push(keys[Number(String(args.element_token).split(':')[1])]!);
          return { effect: 'confirmed' };
        }
        expect(name).toBe('get_window_state');
        const snapshot_id = 'calc' + ++reads;
        if (args.include_screenshot) context?.onManagedScreenshot?.(png);
        return {
          snapshot_id,
          elements: keys.map((label, element_index) => ({
            label, element_index, role: 'AXButton', element_token: snapshot_id + ':' + element_index,
          })),
          display: presses[3] === '=' && presses[1] === '+' ? Number(presses[0]) + Number(presses[2]) : 0,
          ...(args.include_screenshot ? { screenshot_file_path: file, capture_id: snapshot_id } : {}),
        };
      },
    }, { sessionId: 'calculator' });
    const call = (name: string, args: Record<string, unknown>) =>
      h.client.callTool({ name: 'call_tool', arguments: { name, args: { ...target, ...args } } });
    try {
      const observe = { include_screenshot: true };
      for (const batch of [false, true]) {
        presses.length = 0;
        const initial = textPayload(await call('get_window_state', { include_screenshot: false })) as { data: { snapshot_id: string } };
        const steps = keys.map((_, i) => ({ tool: 'click', args: {
          element_token: initial.data.snapshot_id + ':' + i, delivery_mode: 'background',
        } }));
        const before = reads;
        const result = await (async () => {
          if (batch) return call('run_steps', { steps, observe });
          for (const step of steps.slice(0, 3)) expect(textPayload(await call(step.tool, step.args))).toMatchObject({ ok: true });
          return call('click', { ...steps[3]!.args, observe });
        })();
        expect(presses).toEqual(keys);
        expect(reads - before).toBe(1);
        expect(textPayload(result)).toMatchObject({ ok: true, observation: { ok: true, data: { display: 15, capture_id: 'calc' + reads } } });
        expect(result.content).toContainEqual({ type: 'image', mimeType: 'image/png', data: png });
      }
    } finally {
      await h.cleanup();
    }
  });

  it('runs bounded window-scoped run_steps through Cindy guards with one final observation', async () => {
    const dispatched: Array<{ name: string; args: Record<string, unknown> }> = [];
    let reads = 0;
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      dispatched.push({ name, args });
      if (name === 'get_window_state') {
        reads += 1;
        return {
          snapshot_id: `drv-${reads}`,
          tree_markdown: '[0] AXTextField "Name"\n[1] AXButton "Submit"',
          elements: [
            { element_index: 0, element_token: `drv-${reads}:0`, role: 'AXTextField', frame: { x: 10, y: 10, w: 80, h: 20 } },
            { element_index: 1, element_token: `drv-${reads}:1`, role: 'AXButton', frame: { x: 10, y: 40, w: 80, h: 20 } },
          ],
        };
      }
      return { ok: true, effect: 'confirmed' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'batch-ok' });
    try {
      const initial = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'get_window_state', args: { pid: 7, window_id: 9, query: 'AXTextField', include_screenshot: false } },
      })) as { snapshot_id: string };
      expect(initial.snapshot_id).toBeTruthy();

      const batch = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            session_goal: 'Submit form',
            steps: [
              { tool: 'set_value', args: { element_token: 'drv-1:0', value: 'Alice' } },
              { tool: 'click', args: { element_token: 'drv-1:1' } },
            ],
            observe: {},
          },
        },
      })) as {
        ok: boolean;
        outcome?: { status: string };
        data?: { attempted: number; succeeded: number; failed: number };
        observation?: { ok: boolean; snapshot_id?: string };
      };

      expect(batch).toMatchObject({
        ok: true,
        outcome: { status: 'confirmed', next_step: 'done' },
        data: { attempted: 2, succeeded: 2, failed: 0 },
        observation: { ok: true },
      });
      expect(batch.observation?.snapshot_id).toBeTruthy();
      expect(dispatched.map((call) => call.name)).toEqual([
        'get_window_state',
        'set_value',
        'click',
        'get_window_state',
      ]);
      expect(dispatched[1]?.args).toMatchObject({ pid: 7, window_id: 9, session_goal: 'Submit form', value: 'Alice' });
      expect(dispatched[2]?.args).not.toHaveProperty('session_goal');
      expect(dispatched[3]?.args).toMatchObject({ pid: 7, window_id: 9, query: 'AXTextField', include_screenshot: false });
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    { result: { effect: 'unverifiable', hint: 'The key was sent but its effect is not confirmed.' }, continues: true, unverified: [0, 1] },
    { result: { effect: 'confirmed', summary: 'Selected nearest AXRow; confirmed AXSelected=true.' }, continues: true, unverified: [0] },
    { result: { effect: 'suspected_noop' }, continues: false, unverified: [] },
    { result: { effect: 'partial' }, continues: false, unverified: [] },
  ])('run_steps continues past delivered steps without confirmed effect, but stops on $result.effect when not', async ({ result, continues, unverified }) => {
    const callTool = vi.fn(async (name: string) => name === 'get_window_state'
      ? {
          snapshot_id: 'batch-view',
          tree_markdown: '[0] AXRow',
          elements: [{ element_index: 0, element_token: 'batch-view:0', role: 'AXRow' }],
        }
      : result);
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'batch-unknown' });
    try {
      await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: false } },
      });
      const batch = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            steps: [
              { tool: 'click', args: { element_token: 'batch-view:0' } },
              { tool: 'press_key', args: { key: 'Enter' } },
            ],
            observe: {},
          },
        },
      })) as { data: { steps: Array<{ data: Record<string, unknown> }> } };
      if (continues) {
        expect(callTool.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'click', 'press_key', 'get_window_state']);
        expect(batch).toMatchObject({
          ok: true,
          outcome: { status: 'unknown', next_step: 'verify_state' },
          data: { attempted: 2, succeeded: 2, failed: 0, unverified_steps: unverified },
          observation: { ok: true },
        });
        expect(batch.data.steps[0]!.data).not.toHaveProperty('hint');
      } else {
        expect(callTool.mock.calls.map(([name]) => name)).toEqual(['get_window_state', 'click', 'get_window_state']);
        expect(batch).toMatchObject({
          ok: false,
          errorCode: 'ACTION_OUTCOME_UNKNOWN',
          outcome: { status: 'unknown', next_step: 'fresh_state' },
          data: { attempted: 1, succeeded: 0, failed: 1, stopped_at_step: 0, outcome_unknown: true },
          observation: { ok: true },
        });
      }
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    'Send known next actions in one run_steps call with observe:{} (no separate read): it runs them in order, stops at the first failure and returns what changed. Ready: run_steps({pid:7,window_id:9,steps:[{click:{role,name}},{type_text:{text}}],observe:{}})',
    'Batch known actions with run_steps and observe:{} for a final diff. run_steps({pid:7,window_id:9,steps:[{click:{role,name}},{type_text:{text}}],observe:{}})',
  ])('rewrites the driver batching advice into run_steps steps Cindy accepts: %.24s', async (nudge) => {
    const callTool = vi.fn(async (name: string) => name === 'get_window_state'
      ? { snapshot_id: 'nudge-view', tree_markdown: '- [0] AXTextField' }
      : { effect: 'unverifiable', hint: `Read what changed before sending it again. ${nudge}` });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'batch-nudge' });
    try {
      const direct = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'press_key', args: { pid: 7, window_id: 9, key: 'a' } },
      })) as { data: { hint: string } };
      expect(direct.data.hint).toMatch(/^Read what changed before sending it again\. Send the known next actions/);
      expect(direct.data.hint).toContain('steps:[{tool:"click",args:{element_token:"…"}}');
      expect(direct.data.hint).not.toContain('{click:{role,name}}');
      const batch = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'run_steps', args: { pid: 7, window_id: 9, steps: [{ tool: 'press_key', args: { key: 'a' } }, { tool: 'press_key', args: { key: 'b' } }] } },
      }));
      expect(JSON.stringify(batch)).not.toContain('{click:{role,name}}');
    } finally {
      await h.cleanup();
    }
  });

  it('replaces one-shot session advice without losing the failure or replaying a completed step', async () => {
    const code = 'screenshot_context_missing';
    const message = `No screenshot of this window. Snapshots belong to the session that read them, and an unnamed one-shot CLI call's session ends with that call, so pass the same "session" label to get_window_state and to this call.`;
    const callTool = vi.fn(async (name: string) => {
      if (name === 'press_key') return { effect: 'confirmed' };
      if (name === 'drag') throw Object.assign(new Error(message), { code, outcomeUnknown: true });
      return { ok: false, code, message, effect: 'refused', hint: 'Check the target.' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'stale-image' });
    const target = { pid: 7, window_id: 9 };
    const call = async (name: string, args: Record<string, unknown>) =>
      textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name, args: { ...target, ...args } } }));
    try {
      const click = { x: 12, y: 34 };
      const batch = await call('run_steps', { steps: [{ press_key: { key: 'tab' } }, { click }, { click }] });
      expect(batch).toMatchObject({ errorCode: code, data: { stopped_at_step: 1, succeeded: 1, attempted: 2 } });
      const direct = await call('click', click);
      expect(direct).toMatchObject({ errorCode: code, data: { message: 'No screenshot of this window.', hint: expect.stringContaining('Check the target.') } });
      const drag = await call('drag', { from_x: 1, from_y: 2, to_x: 3, to_y: 4 });
      expect(drag).toMatchObject({ errorCode: code, data: { outcome_unknown: true } });
      for (const result of [direct, drag, batch]) {
        expect(JSON.stringify(result)).not.toContain('one-shot CLI');
        expect(JSON.stringify(result)).toContain('include_screenshot:true');
      }
      expect(callTool.mock.calls.map(([name]) => name)).toEqual(['press_key', 'click', 'click', 'drag', 'get_window_state']);
      for (const invalid of [{ delay_ms: 2001, steps: [{ click }] }, { steps: [{ tool: 'click', args: click, delay_ms: 5 }] }]) {
        const failure = await call('run_steps', invalid);
        expect(failure).toMatchObject({ errorCode: 'INVALID_ARGS' });
        expect(JSON.stringify(failure)).toMatch(/delay_ms.{0,90}2000/);
      }
      expect(callTool).toHaveBeenCalledTimes(5);
    } finally {
      await h.cleanup();
    }
  });

  it.each([
    {
      label: 'missing zoom context',
      tool: 'zoom', args: { pid: 7, window_id: 9, x1: 0, y1: 0, x2: 50, y2: 50 },
      driver: () => { throw Object.assign(new Error('No screenshot'), { code: 'screenshot_context_missing' }); },
      hint: 'include_screenshot:true',
    },
    {
      label: 'unknown native option',
      tool: 'set_value', args: { pid: 7, window_id: 9, element_token: 'v:0', value: 'unknown' },
      driver: () => { throw Object.assign(new Error('set_value failed: No option matching value'), { code: 'tool_invocation_failed' }); },
      hint: 'exact option text',
    },
    {
      label: 'thrown dropdown refusal',
      tool: 'click', args: { pid: 7, window_id: 9, element_token: 'v:0' },
      driver: () => { throw Object.assign(new Error('select menu would raise the window'), { code: 'select_menu_would_raise_window' }); },
      hint: 'set_value({pid:7,window_id:9,element_token:"v:0",value:"<exact option text>"})',
    },
    {
      label: 'returned dropdown refusal',
      tool: 'click', args: { pid: 7, window_id: 9, element_token: 'v:0' },
      driver: () => ({ ok: false, code: 'select_menu_would_raise_window', effect: 'refused' }),
      hint: 'set_value({pid:7,window_id:9,element_token:"v:0"',
    },
    {
      label: 'Safari dropdown without JavaScript from Apple Events',
      tool: 'set_value', args: { pid: 7, window_id: 9, element_token: 'v:0', value: '广州' },
      driver: () => { throw new Error("set_value failed: osascript failed: You must enable 'Allow JavaScript from Apple Events' in the Developer section of Safari Settings to use 'do JavaScript'. (8)"); },
      hint: 'type_text({pid:7,window_id:9,element_token:"v:0",text:',
    },
    {
      label: 'shifted symbol key',
      tool: 'press_key', args: { pid: 7, window_id: 9, key: '*' },
      driver: () => { throw Object.assign(new Error('Unknown key name: *. Use a key name such as return'), { code: 'delivery_failed' }); },
      hint: 'keys:["shift","8"]',
    },
  ])('gives the supported route for a $label', async ({ tool, args, driver, hint }) => {
    const callTool = vi.fn(async (name: string) => name === 'get_window_state'
      ? { snapshot_id: 'v', tree_markdown: '- [0] AXPopUpButton', elements: [{ element_index: 0, element_token: 'v:0', role: 'AXPopUpButton' }] }
      : driver());
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'refusal-route' });
    try {
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'get_window_state', args: { pid: 7, window_id: 9 } } });
      const result = textPayload(await h.client.callTool({ name: 'call_tool', arguments: { name: tool, args } })) as { ok: boolean; data: { hint?: string } };
      expect(result.ok).toBe(false);
      expect(result.data.hint).toContain(hint);
    } finally {
      await h.cleanup();
    }
  });

  it('sends browser key names as the driver key they mean', async () => {
    const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => ({ effect: 'unverifiable' }));
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'key-names' });
    try {
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'press_key', args: { pid: 7, window_id: 9, key: 'ArrowDown' } } });
      await h.client.callTool({ name: 'call_tool', arguments: { name: 'hotkey', args: { pid: 7, window_id: 9, keys: ['shift', 'ArrowUp'] } } });
      const keys = callTool.mock.calls.filter(([name]) => name === 'press_key' || name === 'hotkey');
      expect(keys.map(([name, args]) => [name, args.key ?? args.keys])).toEqual([
        ['press_key', 'down'],
        ['hotkey', ['shift', 'up']],
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it('rejects invalid or forbidden run_steps upfront and halts immediately on runtime refusal', async () => {
    const callTool = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        return {
          snapshot_id: 'drv-1',
          tree_markdown: '[0] AXTextField\n[1] AXSecureTextField',
          elements: [
            { element_index: 0, element_token: 'drv-1:0', role: 'AXTextField' },
            { element_index: 1, element_token: 'drv-1:1', role: 'AXSecureTextField' },
          ],
        };
      }
      return { ok: true, effect: 'confirmed' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool }, { sessionId: 'batch-guard' });
    try {
      const blocked = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            steps: [
              { tool: 'click', args: { x: 10, y: 10 } },
              { tool: 'hotkey', args: { keys: ['cmd', 'ctrl', 'q'] } },
            ],
          },
        },
      })) as { ok: boolean; errorCode?: string };
      expect(blocked).toMatchObject({ ok: false, errorCode: 'HOTKEY_BLOCKED' });
      expect(callTool).not.toHaveBeenCalled();

      for (const badSteps of [
        [{ tool: 'click', args: { target: { kind: 'desktop', display_id: 'primary' }, x: 1, y: 1, delivery_mode: 'foreground', capture_id: 'c1' } }],
        [{ tool: 'click', args: { window_id: 99, x: 1, y: 1 } }],
      ]) {
        const res = textPayload(await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'run_steps', args: { pid: 7, window_id: 9, steps: badSteps } },
        })) as { ok: boolean; errorCode?: string };
        expect(res).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
      expect(callTool).not.toHaveBeenCalled();

      await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: false } },
      });
      const halted = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            steps: [
              { tool: 'set_value', args: { element_token: 'drv-1:0', value: 'user' } },
              { tool: 'set_value', args: { element_token: 'drv-1:1', value: 'secret' } },
              { tool: 'click', args: { x: 5, y: 5 } },
            ],
          },
        },
      })) as { ok: boolean; errorCode?: string; data?: { attempted: number; succeeded: number; failed: number; stopped_at_step: number } };
      expect(halted).toMatchObject({
        ok: false,
        errorCode: 'SECURE_FIELD',
        data: { attempted: 2, succeeded: 1, failed: 1, stopped_at_step: 1 },
      });
      expect(callTool).not.toHaveBeenCalledWith('click', expect.anything(), expect.anything());
    } finally {
      await h.cleanup();
    }
  });
});

describe('run_steps named locating, shorthand steps, and batch waits', () => {
  it('locates a unique window and elements by role/name, runs clicks with post_action_wait only when the next step is named, and observes once', async () => {
    const keys = ['7', '+', '8', '='];
    const presses: string[] = [];
    const dispatched: Array<{ name: string; args: Record<string, unknown> }> = [];
    let reads = 0;
    const windows = [
      { pid: 42, window_id: 7, app_name: 'Calculator', title: '计算器' },
      { pid: 42, window_id: 8, app_name: 'Calculator', title: 'History' },
    ];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      dispatched.push({ name, args });
      if (name === 'list_windows') return { windows };
      if (name === 'get_window_state') {
        reads += 1;
        const snapshot_id = `calc${reads}`;
        return {
          snapshot_id,
          tree_markdown: keys.map((key, i) => `[${i}] AXButton "${key}"`).join('\n'),
          elements: keys.map((key, i) => ({
            role: 'AXButton', label: key, element_index: i, element_token: `${snapshot_id}:${i}`,
          })),
          display: presses[3] === '=' && presses[1] === '+' ? Number(presses[0]) + Number(presses[2]) : 0,
        };
      }
      if (name === 'click') {
        const index = Number(String(args.element_token).split(':')[1]);
        presses.push(keys[index]!);
        return { effect: 'confirmed' };
      }
      throw new Error(`unexpected driver call ${name}`);
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'named-calc' });
    try {
      const result = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            app: 'Calculator',
            window: '计算器',
            steps: [
              { click: { role: 'AXButton', name: '7' } },
              { tool: 'click', role: 'AXButton', name: '+' },
              { tool: 'click', args: { role: 'AXButton', name: '8' } },
              { click: { role: 'AXButton', name: '=' } },
            ],
            observe: {},
          },
        },
      })) as {
        ok: boolean;
        observation?: { ok: boolean; data?: { display?: number } };
        data?: { attempted: number; succeeded: number };
      };
      expect(result).toMatchObject({
        ok: true,
        observation: { ok: true, data: { display: 15 } },
        data: { attempted: 4, succeeded: 4 },
      });
      expect(presses).toEqual(keys);
      expect(reads).toBe(5);
      expect(dispatched.find((call) => call.name === 'list_windows')?.args)
        .toMatchObject({ session: 'named-calc' });
      const clicks = dispatched.filter((call) => call.name === 'click');
      expect(clicks).toHaveLength(4);
      for (const [index, click] of clicks.entries()) {
        expect(click.args).toMatchObject({ pid: 42, window_id: 7 });
        expect(click.args).not.toHaveProperty('role');
        expect(click.args).not.toHaveProperty('name');
        expect(click.args.element_token).toBe(`calc${index + 1}:${index}`);
        if (index < 3) expect(click.args.post_action_wait).toBe('none');
        else expect(click.args).not.toHaveProperty('post_action_wait');
      }
      expect(dispatched.map((call) => call.name)).toEqual([
        'list_windows',
        'get_window_state', 'click',
        'get_window_state', 'click',
        'get_window_state', 'click',
        'get_window_state', 'click',
        'get_window_state',
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it('allows 16 steps and rejects 17 before dispatch', async () => {
    const callTool = vi.fn(async () => ({ effect: 'confirmed' }));
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'limit-16' });
    try {
      const sixteen = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { pid: 7, window_id: 9, steps: Array.from({ length: 16 }, () => ({ press_key: { key: 'a' } })) },
        },
      })) as { ok: boolean; data?: { attempted: number; succeeded: number; failed: number } };
      expect(sixteen).toMatchObject({ ok: true, data: { attempted: 16, succeeded: 16, failed: 0 } });
      callTool.mockClear();
      const seventeen = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { pid: 7, window_id: 9, steps: Array.from({ length: 17 }, () => ({ press_key: { key: 'a' } })) },
        },
      })) as { ok: boolean; errorCode?: string };
      expect(seventeen).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('normalizes the three step forms to identical actions and rejects mixed structures', async () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_window_state') {
        return { snapshot_id: 'v', elements: [{ role: 'AXButton', label: 'OK', element_index: 0, element_token: 'v:0' }] };
      }
      dispatched.push(args);
      return { effect: 'confirmed' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'forms' });
    try {
      await h.client.callTool({
        name: 'call_tool',
        arguments: { name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: false } },
      });
      for (const step of [
        { tool: 'click', args: { element_token: 'v:0' } },
        { tool: 'click', element_token: 'v:0' },
        { click: { element_token: 'v:0' } },
      ]) {
        const res = textPayload(await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'run_steps', args: { pid: 7, window_id: 9, steps: [step] } },
        })) as { ok: boolean };
        expect(res.ok).toBe(true);
      }
      expect(dispatched).toHaveLength(3);
      for (const args of dispatched) {
        expect(args).toMatchObject({ pid: 7, window_id: 9, element_token: 'v:0', session: 'forms' });
        expect(args).not.toHaveProperty('post_action_wait');
      }
      expect(dispatched[1]).toEqual(dispatched[0]);
      expect(dispatched[2]).toEqual(dispatched[0]);
      callTool.mockClear();
      for (const badStep of [
        { tool: 'click', args: { x: 1, y: 2 }, name: 'OK' },
        { tool: 'click', click: { x: 1, y: 2 } },
        { click: { x: 1, y: 2 }, press_key: { key: 'a' } },
        { tool: 'click', args: 'bad' },
        { click: { nth: 0 } },
        { click: {} },
        {},
        null,
      ]) {
        const bad = textPayload(await h.client.callTool({
          name: 'call_tool',
          arguments: { name: 'run_steps', args: { pid: 7, window_id: 9, steps: [badStep] } },
        })) as { ok: boolean; errorCode?: string };
        expect(bad).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      }
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('returns window candidates and dispatches nothing when app matching is absent or ambiguous', async () => {
    const windows = [
      { pid: 1, window_id: 10, app_name: 'Notes', title: 'First' },
      { pid: 1, window_id: 11, app_name: 'Notes', title: 'Second' },
    ];
    const callTool = vi.fn(async (name: string) => name === 'list_windows' ? { windows } : { effect: 'confirmed' });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'app-candidates' });
    try {
      for (const [extra, count] of [
        [{ app: 'Notes' }, 2],
        [{ app: 'Notes', window: 'third' }, 0],
        [{ app: 'Missing' }, 0],
      ] as const) {
        callTool.mockClear();
        const res = textPayload(await h.client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'run_steps',
            args: { ...extra, steps: [{ click: { role: 'AXButton', name: 'OK' } }] },
          },
        })) as { ok: boolean; errorCode?: string; data?: { candidates?: Array<Record<string, unknown>> } };
        expect(res).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
        expect(res.data?.candidates).toHaveLength(count);
        if (count === 2) {
          expect(res.data?.candidates?.[0]).toEqual({ pid: 1, window_id: 10, app_name: 'Notes', title: 'First' });
          expect(res.data?.candidates?.[1]).toEqual({ pid: 1, window_id: 11, app_name: 'Notes', title: 'Second' });
        }
        expect(callTool.mock.calls.map(([name]) => name)).toEqual(['list_windows']);
      }
      callTool.mockClear();
      const conflict = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { app: 'Notes', pid: 1, window_id: 10, steps: [{ click: { role: 'AXButton', name: 'OK' } }] },
        },
      })) as { ok: boolean; errorCode?: string };
      expect(conflict).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await h.cleanup();
    }
  });

  it('matches app names exactly instead of by case-insensitive substring', async () => {
    const windows = [
      { pid: 1, window_id: 10, app_name: 'Notes', title: 'First' },
      { pid: 2, window_id: 20, app_name: 'Gmail', title: 'Inbox' },
    ];
    const dispatched: Array<{ name: string; args: Record<string, unknown> }> = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'list_windows') return { windows };
      dispatched.push({ name, args });
      return { effect: 'confirmed' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'app-exact' });
    try {
      for (const app of ['otes', 'Note', 'Mail', 'mail']) {
        const partial = textPayload(await h.client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'run_steps',
            args: { app, window: 'First', steps: [{ press_key: { key: 'return' } }] },
          },
        })) as { ok: boolean; errorCode?: string; data?: { candidates?: unknown[] } };
        expect(partial).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
        expect(partial.data?.candidates).toEqual([]);
      }
      expect(dispatched).toEqual([]);
      expect(callTool.mock.calls.map(([name]) => name)).toEqual([
        'list_windows', 'list_windows', 'list_windows', 'list_windows',
      ]);

      callTool.mockClear();
      const exact = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { app: 'notes', window: 'first', steps: [{ press_key: { key: 'return' } }] },
        },
      })) as { ok: boolean };
      expect(exact.ok).toBe(true);
      expect(dispatched).toEqual([
        { name: 'press_key', args: expect.objectContaining({ pid: 1, window_id: 10, key: 'return' }) },
      ]);
    } finally {
      await h.cleanup();
    }
  });

  it('refuses ambiguous or out-of-range element matches without dispatching the step', async () => {
    const calls: string[] = [];
    let reads = 0;
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      calls.push(name);
      if (name === 'get_window_state') {
        reads += 1;
        const snapshot_id = `dup${reads}`;
        return {
          snapshot_id,
          elements: [
            { role: 'AXButton', label: 'Save', element_index: 0, element_token: `${snapshot_id}:0` },
            { role: 'AXButton', title: 'Save', element_index: 1, element_token: `${snapshot_id}:1` },
            { role: 'AXButton', label: 'Cancel', element_index: 2, element_token: `${snapshot_id}:2` },
          ],
        };
      }
      return { effect: 'confirmed' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'dup-el' });
    try {
      const ambiguous = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { pid: 7, window_id: 9, steps: [{ click: { role: 'AXButton', name: 'Save' } }] },
        },
      })) as { ok: boolean; errorCode?: string; data?: { candidates?: unknown[] } };
      expect(ambiguous).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(ambiguous.data?.candidates).toEqual([
        { role: 'AXButton', label: 'Save', element_index: 0, element_token: 'dup1:0' },
        { role: 'AXButton', title: 'Save', element_index: 1, element_token: 'dup1:1' },
      ]);
      expect(calls).toEqual(['get_window_state']);
      calls.length = 0;
      const outOfRange = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { pid: 7, window_id: 9, steps: [{ click: { role: 'AXButton', name: 'Save', nth: 2 } }] },
        },
      })) as { ok: boolean; errorCode?: string; data?: { candidates?: unknown[] } };
      expect(outOfRange).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
      expect(outOfRange.data?.candidates).toHaveLength(2);
      expect(calls).toEqual(['get_window_state']);
      calls.length = 0;
      const chosen = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { pid: 7, window_id: 9, steps: [{ click: { role: 'AXButton', name: 'Save', nth: 1 } }] },
        },
      })) as { ok: boolean };
      expect(chosen.ok).toBe(true);
      expect(calls).toEqual(['get_window_state', 'click']);
      expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({ element_token: 'dup3:1' });
    } finally {
      await h.cleanup();
    }
  });

  it('waits up to 3 seconds for a named element to appear and reports ELEMENT_NOT_FOUND without dispatching', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      const called: string[] = [];
      const callTool = vi.fn(async (name: string) => {
        called.push(name);
        if (name === 'get_window_state') {
          reads += 1;
          return {
            snapshot_id: `wait${reads}`,
            elements: reads >= 3
              ? [{ role: 'AXButton', label: 'Submit', element_index: 0, element_token: `wait${reads}:0` }]
              : [{ role: 'AXButton', label: 'Other', element_index: 0, element_token: `wait${reads}:0` }],
          };
        }
        return { effect: 'confirmed' };
      });
      const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'wait-el' });
      try {
        const pending = h.client.callTool({
          name: 'call_tool',
          arguments: {
            name: 'run_steps',
            args: { pid: 7, window_id: 9, steps: [{ click: { role: 'AXButton', name: 'Submit' } }] },
          },
        });
        await vi.advanceTimersByTimeAsync(1000);
        const res = textPayload(await pending) as { ok: boolean };
        expect(res.ok).toBe(true);
        expect(reads).toBe(3);
        expect(called).toEqual(['get_window_state', 'get_window_state', 'get_window_state', 'click']);

        reads = 0;
        called.length = 0;
        const missingTool = vi.fn(async (name: string) => {
          called.push(name);
          if (name === 'get_window_state') {
            reads += 1;
            return {
              snapshot_id: `none${reads}`,
              elements: [{ role: 'AXButton', label: 'Other', element_index: 0, element_token: `none${reads}:0` }],
            };
          }
          return { effect: 'confirmed' };
        });
        const h2 = await makeHarness({ getStatus: vi.fn(), callTool: missingTool, isSecureTarget: async () => false }, { sessionId: 'missing-el' });
        try {
          const missing = h2.client.callTool({
            name: 'call_tool',
            arguments: {
              name: 'run_steps',
              args: { pid: 7, window_id: 9, steps: [{ click: { role: 'AXButton', name: 'Missing' } }] },
            },
          });
          await vi.advanceTimersByTimeAsync(3000);
          const notFound = textPayload(await missing) as { ok: boolean; errorCode?: string; data?: { candidates?: unknown[] } };
          expect(notFound).toMatchObject({ ok: false, errorCode: 'ELEMENT_NOT_FOUND' });
          expect(notFound.data?.candidates).toEqual([]);
          expect(called.includes('click')).toBe(false);
          expect(reads).toBeGreaterThanOrEqual(20);
        } finally {
          await h2.cleanup();
        }
      } finally {
        await h.cleanup();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps password-field, snapshot-freshness and user-input guards for named steps', async () => {
    const secureCalls: string[] = [];
    let secureReads = 0;
    const secureTool = vi.fn(async (name: string) => {
      secureCalls.push(name);
      if (name === 'get_window_state') {
        secureReads += 1;
        return {
          snapshot_id: `sec${secureReads}`,
          elements: [
            { role: 'AXTextField', label: 'Name', element_index: 0, element_token: `sec${secureReads}:0` },
            { role: 'AXSecureTextField', label: 'Password', element_index: 1, element_token: `sec${secureReads}:1` },
          ],
        };
      }
      return { effect: 'confirmed' };
    });
    const h1 = await makeHarness({ getStatus: vi.fn(), callTool: secureTool, isSecureTarget: async () => false }, { sessionId: 'secure-name' });
    try {
      const res = textPayload(await h1.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: { pid: 7, window_id: 9, steps: [{ type_text: { role: 'AXSecureTextField', name: 'Password', text: 'secret' } }] },
        },
      })) as { ok: boolean; errorCode?: string };
      expect(res).toMatchObject({ ok: false, errorCode: 'SECURE_FIELD' });
      expect(secureCalls).toEqual(['get_window_state']);
    } finally {
      await h1.cleanup();
    }

    const staleCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let staleReads = 0;
    const staleTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      staleCalls.push({ name, args });
      if (name === 'get_window_state') {
        staleReads += 1;
        return {
          snapshot_id: `snap${staleReads}`,
          elements: [
            { role: 'AXButton', label: 'Go', element_index: 0, element_token: `snap${staleReads}:0` },
            { role: 'AXButton', label: 'Stop', element_index: 1, element_token: `snap${staleReads}:1` },
          ],
        };
      }
      return { effect: 'confirmed' };
    });
    const h2 = await makeHarness({ getStatus: vi.fn(), callTool: staleTool, isSecureTarget: async () => false }, { sessionId: 'stale-name' });
    try {
      await h2.client.callTool({
        name: 'call_tool',
        arguments: { name: 'get_window_state', args: { pid: 7, window_id: 9, include_screenshot: false } },
      });
      const res = textPayload(await h2.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            steps: [
              { click: { role: 'AXButton', name: 'Go' } },
              { tool: 'click', args: { element_token: 'snap1:1' } },
            ],
          },
        },
      })) as { ok: boolean; errorCode?: string; data?: { succeeded: number } };
      expect(res).toMatchObject({ ok: false, errorCode: 'STALE_SNAPSHOT', data: { succeeded: 1 } });
      const clickCalls = staleCalls.filter((call) => call.name === 'click');
      expect(clickCalls).toHaveLength(1);
      expect(clickCalls[0]?.args.element_token).toBe('snap2:0');
    } finally {
      await h2.cleanup();
    }

    let userReads = 0;
    const userTool = vi.fn(async (name: string) => {
      if (name === 'get_window_state') {
        userReads += 1;
        return {
          snapshot_id: `u${userReads}`,
          elements: [{ role: 'AXButton', label: 'Go', element_index: 0, element_token: `u${userReads}:0` }],
        };
      }
      throw Object.assign(new Error('Recent keyboard or mouse input'), { code: 'USER_INPUT_ACTIVE' });
    });
    const h3 = await makeHarness({ getStatus: vi.fn(), callTool: userTool, isSecureTarget: async () => false }, { sessionId: 'user-active' });
    try {
      const res = textPayload(await h3.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            steps: [{ click: { role: 'AXButton', name: 'Go', delivery_mode: 'foreground' } }],
          },
        },
      })) as { ok: boolean; errorCode?: string };
      expect(res).toMatchObject({ ok: false, errorCode: 'USER_INPUT_ACTIVE' });
    } finally {
      await h3.cleanup();
    }
  });

  it('keeps default post_action_wait when the next step is not named', async () => {
    let reads = 0;
    const clicks: Array<{ args: Record<string, unknown> }> = [];
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'get_window_state') {
        reads += 1;
        return {
          snapshot_id: `d${reads}`,
          elements: [
            { role: 'AXButton', label: 'Go', element_index: 0, element_token: `d${reads}:0` },
            { role: 'AXButton', label: 'Next', element_index: 1, element_token: `d${reads}:1` },
          ],
        };
      }
      if (name === 'click') clicks.push({ args });
      return { effect: 'confirmed' };
    });
    const h = await makeHarness({ getStatus: vi.fn(), callTool, isSecureTarget: async () => false }, { sessionId: 'wait-default' });
    try {
      const res = textPayload(await h.client.callTool({
        name: 'call_tool',
        arguments: {
          name: 'run_steps',
          args: {
            pid: 7,
            window_id: 9,
            steps: [
              { click: { role: 'AXButton', name: 'Go' } },
              { click: { element_token: 'd1:1' } },
            ],
          },
        },
      })) as { ok: boolean };
      expect(res.ok).toBe(true);
      expect(clicks).toHaveLength(2);
      expect(clicks[0]?.args).not.toHaveProperty('post_action_wait');
      expect(clicks[1]?.args?.element_token).toBe('d1:1');
      expect(clicks[1]?.args).not.toHaveProperty('post_action_wait');
    } finally {
      await h.cleanup();
    }
  });
});

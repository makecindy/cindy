import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it, vi } from 'vitest';
import { createXdtHelperMcpServer, type XdtHelperMcpDeps } from '../lizi_xdtHelperMcpServer.js';
import type { AiVirtualDisplayToolCallbacks } from '../xdt-helper/ai_virtual_display.js';

/**
 * Protects cindy_helper discovery (`devices.ai-virtual-display`), agent-user parity
 * for local and cross-device AI virtual display operations, task-permission authorization,
 * and graceful UNSUPPORTED_BY_HOST propagation for legacy remote hosts.
 */
async function connect(callbacks: AiVirtualDisplayToolCallbacks, extra: Partial<XdtHelperMcpDeps> = {}) {
  const server = createXdtHelperMcpServer(
    {
      logger: { trace: () => {}, info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      aiVirtualDisplay: callbacks,
      ...extra,
    },
    { sessionId: 's1', agentKind: 'claude-code', workingDir: '/tmp' },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const raw = await client.callTool({ name, arguments: args });
    const text = (raw.content as Array<{ text?: string }>)[0]?.text ?? '{}';
    return JSON.parse(text) as Record<string, unknown>;
  };

  return { call, close: () => Promise.all([client.close(), server.close()]) };
}

describe('cindy_helper AI virtual display tools', () => {
  it('discovers devices.ai-virtual-display via list_tools and executes local & remote actions', async () => {
    const callbacks: AiVirtualDisplayToolCallbacks = {
      getStatus: vi.fn(async ({ device }) => ({
        ok: true as const,
        scope: device ? ('remote' as const) : ('local' as const),
        ...(device ? { device } : {}),
        status: { supported: true, active: false, backend: 'linux-xvfb', display: null },
      })),
      start: vi.fn(async ({ device, width, height }) => ({
        ok: true as const,
        scope: device ? ('remote' as const) : ('local' as const),
        ...(device ? { device } : {}),
        created: true,
        status: {
          supported: true,
          active: true,
          backend: 'macos-cg-virtual-display',
          display: { displayId: '55', geometry: { x: 1920, y: 0, width: width ?? 1920, height: height ?? 1080, scaleFactor: 1 } },
        },
      })),
      stop: vi.fn(async () => ({
        ok: true as const,
        scope: 'local' as const,
        destroyed: true,
        status: { supported: true, active: false, backend: 'macos-cg-virtual-display', display: null },
      })),
      routeWindow: vi.fn(async () => ({
        ok: true as const,
        scope: 'local' as const,
        result: { moved: true, target: 'browser', displayId: '55', focusPreserved: true },
      })),
    };

    const { call, close } = await connect(callbacks);
    try {
      const searchZh = await call('list_tools', { query: '虚拟屏' });
      const items = (searchZh.controls ?? searchZh.items ?? []) as Array<{ key?: string }>;
      expect(items.some((item) => item.key === 'devices.ai-virtual-display')).toBe(true);

      const detail = await call('list_tools', { key: 'devices.ai-virtual-display' });
      const control = detail.control as { operations?: Array<{ name: string }> };
      expect(control.operations?.map((op) => op.name)).toEqual([
        'get_ai_virtual_display',
        'start_ai_virtual_display',
        'stop_ai_virtual_display',
        'move_window_to_ai_virtual_display',
      ]);

      expect(await call('call_tool', { name: 'get_ai_virtual_display', args: {} })).toMatchObject({
        ok: true,
        scope: 'local',
      });

      expect(
        await call('call_tool', {
          name: 'start_ai_virtual_display',
          args: { device: 'mac-mini-1', width: 1600, height: 900 },
        }),
      ).toMatchObject({ ok: true, scope: 'remote', device: 'mac-mini-1', created: true });

      expect(
        await call('call_tool', {
          name: 'move_window_to_ai_virtual_display',
          args: { target: 'browser' },
        }),
      ).toMatchObject({ ok: true, result: { moved: true, focusPreserved: true } });

      expect(
        await call('call_tool', {
          name: 'move_window_to_ai_virtual_display',
          args: { target: 'window' },
        }),
      ).toMatchObject({ ok: false, errorCode: 'VIRTUAL_DISPLAY_INVALID_PARAMS' });

      expect(await call('call_tool', { name: 'stop_ai_virtual_display', args: {} })).toMatchObject({
        ok: true,
        destroyed: true,
      });
    } finally {
      await close();
    }
  });

  it('respects task permission authorizer and propagates UNSUPPORTED_BY_HOST from legacy remote hosts', async () => {
    const callbacks: AiVirtualDisplayToolCallbacks = {
      getStatus: vi.fn(async () => ({
        ok: false as const,
        errorCode: 'UNSUPPORTED_BY_HOST',
        message: 'Target computer needs an update.',
      })),
      start: vi.fn(async () => ({ ok: true as const, scope: 'local' as const, created: true, status: {} })),
      stop: vi.fn(async () => ({ ok: true as const, scope: 'local' as const, destroyed: true, status: {} })),
      routeWindow: vi.fn(async () => ({ ok: true as const, scope: 'local' as const, result: {} })),
    };

    const { call, close } = await connect(callbacks, {
      authorizeCall: async ({ tool }) =>
        tool === 'start_ai_virtual_display'
          ? { ok: false, errorCode: 'PERMISSION_DENIED', message: 'User declined' }
          : { ok: true },
    });
    try {
      expect(
        await call('call_tool', { name: 'get_ai_virtual_display', args: { device: 'old-host' } }),
      ).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_BY_HOST' });

      expect(
        await call('call_tool', { name: 'start_ai_virtual_display', args: {} }),
      ).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
      expect(callbacks.start).not.toHaveBeenCalled();
    } finally {
      await close();
    }
  });
});

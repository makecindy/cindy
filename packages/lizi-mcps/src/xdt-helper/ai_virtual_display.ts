import { z } from 'zod';
import type { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { ControlResult, LiziMcpSessionContext } from '../types.js';
import { errorPayload, okPayload } from './_payload.js';

/**
 * AI 独立虚拟屏（macOS CoreGraphics 扩展屏 / Linux Hyprland 无头输出或 Xvfb）的
 * Agent 同权工具（docs/product-rules/agent-user-parity.md）。
 *
 * 作用范围：默认本机（omit 或 `local`），也可指定 `list_machines` 返回的同账号在线电脑 ID；
 * 严禁在共享任务中由访客调用。权限由任务权限档位控制，工具层不另设 Agent 专属收窄。
 */
export const GET_AI_VIRTUAL_DISPLAY_TOOL = 'get_ai_virtual_display';
export const START_AI_VIRTUAL_DISPLAY_TOOL = 'start_ai_virtual_display';
export const STOP_AI_VIRTUAL_DISPLAY_TOOL = 'stop_ai_virtual_display';
export const MOVE_WINDOW_TO_AI_VIRTUAL_DISPLAY_TOOL = 'move_window_to_ai_virtual_display';

export interface AiVirtualDisplayToolCallbacks {
  getStatus(params: {
    callerSessionId: string;
    device?: string;
  }): Promise<ControlResult<{ scope: 'local' | 'remote'; device?: string; status: unknown }, string>>;
  start(params: {
    callerSessionId: string;
    device?: string;
    width?: number;
    height?: number;
    label?: string;
  }): Promise<ControlResult<{ scope: 'local' | 'remote'; device?: string; created: boolean; status: unknown }, string>>;
  stop(params: {
    callerSessionId: string;
    device?: string;
  }): Promise<ControlResult<{ scope: 'local' | 'remote'; device?: string; destroyed: boolean; status: unknown }, string>>;
  routeWindow(params: {
    callerSessionId: string;
    device?: string;
    target: 'browser' | 'window';
    pid?: number;
    windowId?: string;
    title?: string;
  }): Promise<ControlResult<{ scope: 'local' | 'remote'; device?: string; result: unknown }, string>>;
}

const deviceField = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .optional()
  .describe(
    'Optional same-account computer ID from list_machines. Omit or pass "local" to inspect/operate on this computer only.',
  );

export function registerAiVirtualDisplayTools(
  registry: XdtHelperToolRegistry,
  deps: {
    getSessionContext: () => LiziMcpSessionContext;
    callbacks: AiVirtualDisplayToolCallbacks;
  },
): void {
  registry.register({
    name: GET_AI_VIRTUAL_DISPLAY_TOOL,
    category: 'cindy',
    description:
      'Read the status, backend support, displayId, geometry, and Linux X11 DISPLAY (if Xvfb) of the persistent AI virtual display (non-focus-stealing work canvas). Defaults to this computer only (result includes scope: "local"); pass device (exact deviceId from list_machines) to query another online same-account computer. Returns UNSUPPORTED_BY_HOST if the target runs an older Cindy version, or VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM on Windows.',
    inputShape: {
      device: deviceField,
    },
    handler: async ({ device }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NO_SESSION_CONTEXT', 'An active task is required');
      const result = await deps.callbacks.getStatus({ callerSessionId, device });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        scope: result.scope,
        ...(result.device ? { device: result.device } : {}),
        status: result.status,
      });
    },
  });

  registry.register({
    name: START_AI_VIRTUAL_DISPLAY_TOOL,
    category: 'cindy',
    description:
      'Start a persistent, independent AI virtual display (extended CoreGraphics display on macOS; Hyprland headless output or managed Xvfb on Linux) so browser automation or desktop work runs off the user’s physical screen without stealing focus. Independent from temporary remote-desktop aspect-ratio fitting. Defaults to this computer; pass device from list_machines for another online same-account computer. Fails closed on missing Linux dependencies or unsupported platforms (Windows).',
    inputShape: {
      device: deviceField,
      width: z.number().int().min(640).max(4096).optional().describe('Logical width in pixels (640-4096, default 1920).'),
      height: z.number().int().min(480).max(4096).optional().describe('Logical height in pixels (480-4096, default 1080).'),
      label: z.string().trim().min(1).max(64).optional().describe('Optional display label (default "Cindy AI Canvas").'),
    },
    handler: async ({ device, width, height, label }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NO_SESSION_CONTEXT', 'An active task is required');
      const result = await deps.callbacks.start({ callerSessionId, device, width, height, label });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        scope: result.scope,
        ...(result.device ? { device: result.device } : {}),
        created: result.created,
        status: result.status,
      });
    },
  });

  registry.register({
    name: STOP_AI_VIRTUAL_DISPLAY_TOOL,
    category: 'cindy',
    description:
      'Destroy the active AI virtual display and release its OS display/headless process. Defaults to this computer; pass device from list_machines for another online same-account computer.',
    inputShape: {
      device: deviceField,
    },
    handler: async ({ device }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NO_SESSION_CONTEXT', 'An active task is required');
      const result = await deps.callbacks.stop({ callerSessionId, device });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        scope: result.scope,
        ...(result.device ? { device: result.device } : {}),
        destroyed: result.destroyed,
        status: result.status,
      });
    },
  });

  registry.register({
    name: MOVE_WINDOW_TO_AI_VIRTUAL_DISPLAY_TOOL,
    category: 'cindy',
    description:
      'Route the Cindy managed Browser Use window (target="browser") or a specific app window (target="window" with pid, window_id, or title) onto the active AI virtual display without stealing focus from the user’s physical display. On Linux Xvfb, target="browser" returns the isolated DISPLAY value to launch headless sessions with. Defaults to this computer; pass device from list_machines for another online same-account computer.',
    inputShape: {
      device: deviceField,
      target: z.enum(['browser', 'window']).describe('Move Cindy managed Browser Use ("browser") or a specific app window ("window").'),
      pid: z.number().int().positive().optional().describe('Target process ID (required for target="window" on macOS).'),
      window_id: z.string().trim().min(1).max(128).optional().describe('Optional window address/ID (e.g. Hyprland 0x... address).'),
      title: z.string().trim().min(1).max(256).optional().describe('Optional substring filter on window title.'),
    },
    handler: async ({ device, target, pid, window_id, title }) => {
      const callerSessionId = deps.getSessionContext().sessionId;
      if (!callerSessionId) return errorPayload('NO_SESSION_CONTEXT', 'An active task is required');
      if (target === 'window' && pid === undefined && window_id === undefined && title === undefined) {
        return errorPayload(
          'VIRTUAL_DISPLAY_INVALID_PARAMS',
          'Specify at least one of pid, window_id, or title when target="window".',
        );
      }
      const result = await deps.callbacks.routeWindow({
        callerSessionId,
        device,
        target,
        pid,
        windowId: window_id,
        title,
      });
      if (!result.ok) return errorPayload(result.errorCode, result.message);
      return okPayload({
        scope: result.scope,
        ...(result.device ? { device: result.device } : {}),
        result: result.result,
      });
    },
  });
}

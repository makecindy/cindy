import type {
  AiVirtualDisplayRouteResult,
  AiVirtualDisplayStatus,
} from '@cindy/device-link';

/** Local-only Renderer ↔ Main IPC channels for the AI virtual display settings/status UI. */
export const AI_VIRTUAL_DISPLAY_LOCAL = {
  STATUS: 'ai-virtual-display:status',
  CREATE: 'ai-virtual-display:create',
  DESTROY: 'ai-virtual-display:destroy',
  ROUTE_WINDOW: 'ai-virtual-display:route-window',
  CHANGED: 'ai-virtual-display:changed',
} as const;

export interface AiVirtualDisplayApi {
  status(): Promise<AiVirtualDisplayStatus>;
  create(options?: { width?: number; height?: number; label?: string }): Promise<{
    status: AiVirtualDisplayStatus;
    created: boolean;
  }>;
  destroy(): Promise<{
    status: AiVirtualDisplayStatus;
    destroyed: boolean;
  }>;
  routeWindow(
    request:
      | { target: 'browser' }
      | { target: 'window'; pid?: number; windowId?: string; title?: string },
  ): Promise<AiVirtualDisplayRouteResult>;
  onChanged(listener: (status: AiVirtualDisplayStatus) => void): () => void;
}

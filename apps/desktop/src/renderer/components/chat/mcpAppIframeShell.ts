import type { AppRpc } from '@cindy/maker-shared/mcp-app-controller';
import {
  isMcpAppSandboxNotification,
  mcpAppSandboxNotice,
  mcpAppSandboxPetNotice,
  type McpAppSandboxPetNotification,
  type McpAppSandboxCommand,
  type McpAppSandboxNotification,
} from '../../../shared/mcpAppSandboxNotifications';

export interface McpAppSandboxShell {
  mount(container: HTMLElement): void;
  send(command: McpAppSandboxCommand): void;
  postProxyRpc(message: AppRpc): void;
  paintBackdrop(color: string): void;
  reveal(): void;
  hideForClose(): void;
  dispose(): void;
}

export function createMcpAppIframeShell(hostWindow: Window, options: {
  viewId: string;
  title: string;
  scheme: 'light' | 'dark';
  backdrop: string;
  interactive?: boolean;
  onPetNotice?(message: McpAppSandboxPetNotification): void;
  onLoad(): void;
  onNotification(message: McpAppSandboxNotification): void;
  onProxyReady(resourceUrl: string): void;
  onProxyRpc(message: AppRpc): void;
}): McpAppSandboxShell {
  const origin = `cindy-mcp-app://${options.viewId}`;
  const frame = hostWindow.document.createElement('iframe');
  frame.title = options.title;
  frame.addEventListener('load', options.onLoad, { once: true });
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
  frame.setAttribute(
    'allow',
    "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-write 'none'",
  );
  frame.style.cssText = 'width:100%;height:100%;display:block;border:0;opacity:0;pointer-events:none';
  frame.style.backgroundColor = options.backdrop;
  if (options.interactive === false) {
    frame.tabIndex = -1;
    frame.inert = true;
  }
  frame.src = `${origin}/sandbox?scheme=${options.scheme}`;

  const receive = (event: MessageEvent) => {
    if (!frame.contentWindow || event.source !== frame.contentWindow) return;
    const pet = event.data;
    if (pet?.type === mcpAppSandboxPetNotice.position || pet?.type === mcpAppSandboxPetNotice.visibility) {
      if (event.origin !== origin) return;
      if (pet.type === mcpAppSandboxPetNotice.visibility && typeof pet.visible === 'boolean')
        options.onPetNotice?.({ type: pet.type, visible: pet.visible });
      if (pet.type === mcpAppSandboxPetNotice.position && Number.isFinite(pet.left) && Number.isFinite(pet.lift))
        options.onPetNotice?.({ type: pet.type, left: pet.left, lift: pet.lift, settled: pet.settled === true });
      return;
    }
    const message = event.data as AppRpc | null | undefined;
    if (!message) return;
    if (isMcpAppSandboxNotification(message)) {
      switch (message.method) {
        case mcpAppSandboxNotice.failed:
          if (message.params?.code === 'MCP_APP_RESOURCE_NAVIGATION_FAILED' && event.origin !== origin) return;
          break;
        case mcpAppSandboxNotice.initialToolActive:
          if (message.jsonrpc !== '2.0' || typeof message.params?.active !== 'boolean') return;
          if (event.origin !== origin) return;
          break;
        case mcpAppSandboxNotice.interaction:
        case mcpAppSandboxNotice.hiddenActivity:
        case mcpAppSandboxNotice.resourceLoaded:
          if (event.origin !== origin) return;
          break;
      }
      options.onNotification(message);
    } else if (message.method === 'ui/notifications/sandbox-proxy-ready') {
      options.onProxyReady(`${origin}-view/resource`);
    } else {
      options.onProxyRpc(message);
    }
  };

  return {
    mount(container) {
      hostWindow.addEventListener('message', receive);
      container.appendChild(frame);
    },
    send(command) {
      frame.contentWindow?.postMessage(command, origin);
    },
    postProxyRpc(message) {
      frame.contentWindow?.postMessage(message, '*');
    },
    paintBackdrop(color) {
      frame.style.backgroundColor = color;
    },
    reveal() {
      frame.style.opacity = '1';
      frame.style.pointerEvents = options.interactive === false ? 'none' : 'auto';
    },
    hideForClose() {
      const { top, left, width, height } = frame.getBoundingClientRect();
      Object.assign(frame.style, {
        position: 'fixed', top: `${top}px`, left: `${left}px`,
        width: `${width}px`, height: `${height}px`,
        opacity: '0', pointerEvents: 'none',
      });
      frame.inert = true;
      const body = hostWindow.document.body as HTMLElement & {
        moveBefore?: (node: Node, child: Node | null) => void;
      };
      if (frame.isConnected && body.isConnected && frame.ownerDocument === body.ownerDocument) {
        try {
          body.moveBefore?.(frame, null);
        } catch {
        }
      }
    },
    dispose() {
      frame.remove();
      hostWindow.removeEventListener('message', receive);
    },
  };
}

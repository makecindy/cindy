import { useState } from 'react';
import type { Session } from '../../../src/renderer/lib/ccAgent.types';
import { PluginSessionContent } from '../../../src/renderer/features/cc-agent/PluginSessionContent';
import { PluginSessionIcon } from '../../../src/renderer/features/cc-agent/sidebar/PluginSessionIcon';
import { Button } from '../../../src/renderer/components/ui/button';
import { AppFrame, ctx, mountPage, subscription } from '../../ui-page/harness';

const tasks = [
  { id: 'fixture-disabled', title: '季度回顾', pluginSession: { instanceId: 'fixture-workbench', name: '素材工作台' } },
  { id: 'fixture-uninstalled', title: '五月计划', pluginSession: { instanceId: 'fixture-board', name: '项目看板' } },
  { id: 'fixture-static', title: '静态任务页', pluginSession: { instanceId: 'fixture-workbench', name: '素材工作台' } },
  { id: 'fixture-init-error', title: '初始化失败页', pluginSession: { instanceId: 'fixture-workbench', name: '素材工作台' } },
].map(task => ({ ...task, source: 'plugin-page', status: 'active' }) as Session);
const isLoadedFixture = (id: string) => id === 'fixture-static' || id === 'fixture-init-error';
const iconDataUrl = 'data:image/svg+xml,' + encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="4" fill="#5879bb"/><path d="M7 15l3-4 2 2 3-4 3 6z" fill="white"/></svg>',
);
let opens = 0;
const cleared = new Set<string>();

// The renderer checks the Cindy protocol's message boundary. The Chromium
// fixture has no scheme handler and uses an in-memory, same-origin frame.
function supplyFixtureFrame(id: string): void {
  const original = document.createElement;
  document.createElement = ((tag: string, options?: ElementCreationOptions) => {
    const element = original.call(document, tag, options);
    if (!(element instanceof HTMLIFrameElement)) return element;
    document.createElement = original;
    Object.defineProperty(element, 'src', { writable: true, value: '' });
    element.addEventListener('load', event => event.stopImmediatePropagation(), { capture: true });
    const send = (method: string) => {
      if (!element.isConnected) return;
      window.dispatchEvent(new MessageEvent('message', {
        source: element.contentWindow, origin: 'cindy-mcp-app://' + id, data: { jsonrpc: '2.0', method },
      }));
    };
    queueMicrotask(() => {
      const body = element.contentDocument?.body;
      if (!body) return;
      body.style.cssText = 'color-scheme:light dark;font:14px system-ui;padding:16px';
      body.style.color = ctx.theme === 'dark' ? '#f1f1f1' : '#171717';
      const heading = original.call(element.contentDocument!, 'h2');
      heading.textContent = '静态文档';
      body.appendChild(heading);
      send('ui/notifications/sandbox-resource-loaded');
      if (id === 'fixture-init-error') setTimeout(() => {
        send('ui/notifications/sandbox-handshake-started');
        send('ui/notifications/sandbox-failed');
      }, 370);
    });
    return element;
  }) as typeof document.createElement;
}

function Fixture() {
  const [selected, setSelected] = useState<Session>();
  const visibleTasks = tasks.filter(task => ctx.case === 'readiness'
    ? task.id !== 'fixture-uninstalled' : !isLoadedFixture(task.id));
  return <AppFrame header={false} sidebarWidth={220} sidebar={
    <div className="flex flex-col gap-1 p-2">
      <span className="px-2 py-1 text-11 text-[var(--text-secondary)]">验收样本，非产品界面</span>
      {visibleTasks.map(task => <Button key={task.id} variant="secondary" tone="quiet" aria-pressed={selected?.id === task.id}
        onClick={() => setSelected(task)} className="justify-start">
        <PluginSessionIcon source={task.pluginSession} size={16} />
        <span>{task.title}</span>
      </Button>)}
    </div>
  }>
    <div data-testid="page-open-count" data-count={opens} data-cleared={[...cleared].join(',')} />
    {selected && <div className="flex h-full min-h-0 flex-col gap-2">
      <h1 className="shrink-0 px-3 pt-3 text-18 font-medium">{selected.title}</h1>
      <PluginSessionContent key={selected.id} session={selected} ownsRoute={false} visible />
    </div>}
  </AppFrame>;
}

void mountPage({
  route: '/cc-agent/fixture',
  host: {
    ghosts: {
      listSync: () => ({ ghosts: [{
        manifest: { id: 'fixture-workbench', name: '素材工作台' }, instanceKey: 'fixture-workbench',
        enabled: false, approval: { state: 'approved', revision: 'fixture' }, iconDataUrl,
      }] }),
      onChanged: subscription('ghosts:changed'),
    },
    agentIsland: { onSessionActivity: subscription('agent-island:activity') },
    async notificationClearSessionAttention(id: string) {
      cleared.add(id);
      document.querySelector('[data-testid="page-open-count"]')?.setAttribute('data-cleared', [...cleared].join(','));
    },
    maker: {
      async mcpApps(sessionId: string, request: { op: string }) {
        if (request.op !== 'open-session') return {};
        opens += 1;
        // Keep the count observable without relying on React to re-render on IPC.
        const value = document.querySelector('[data-testid="page-open-count"]');
        value?.setAttribute('data-count', String(opens));
        if (isLoadedFixture(sessionId)) {
          supplyFixtureFrame(sessionId);
          return { viewId: sessionId, transport: 'sandbox', prefersBorder: false,
            ...(sessionId === 'fixture-static' ? { readyWhen: 'document-load' } : {}) };
        }
        throw new Error(sessionId === 'fixture-disabled' ? 'MCP_APP_PLUGIN_DISABLED' : 'MCP_APP_PLUGIN_UNINSTALLED');
      },
    },
  },
  render: () => <Fixture />,
});

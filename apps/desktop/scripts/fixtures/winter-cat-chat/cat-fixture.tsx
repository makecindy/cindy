import { useEffect, useState } from 'react';
import { mountPage, subscription } from '../../ui-page/harness';
import { WinterMascot } from '../../../src/renderer/components/xmas/WinterMascot';
import { pluginUiInterestKey, type PluginUiInterest } from '../../../src/shared/pluginUi';
import { saveWinterPerch } from '../../../src/renderer/components/xmas/watchWinterPerch';
import '../../../src/renderer/components/xmas/winter.css';

function CatPage({ daily }: { daily: boolean }) {
  const [edge, setEdge] = useState('bottom');
  useEffect(() => saveWinterPerch(edge === 'left' ? 0 : edge === 'right' ? 1 : .5), [edge]);
  return <main className="h-screen bg-background p-6 text-foreground">
    <h1 className="text-lg font-medium">小猫聊天 · 插件入口</h1>
    <p className="mt-3 text-sm text-muted-foreground">真实客户端小猫与面板组件；插件清单为验收数据，尚未连接伙伴。</p>
    <label className="mt-4 block text-sm">锚点位置 <select aria-label="锚点位置" value={edge} onChange={event => setEdge(event.target.value)} className="rounded border bg-background p-2">
      {['bottom', 'top', 'left', 'right'].map(value => <option key={value}>{value}</option>)}
    </select></label>
    <div className="fixed rounded-xl border bg-card p-4" style={{ width: 'min(32rem, calc(100vw - 32px))', height: 72,
      left: edge === 'right' ? undefined : 16, right: edge === 'right' ? 16 : undefined,
      top: edge === 'top' ? 60 : undefined, bottom: edge === 'top' ? undefined : edge === 'left' || edge === 'right' ? '35%' : 24 }}>
      <WinterMascot busy={false} seasonal={!daily} />
      <input aria-label="外部输入框" className="w-full bg-transparent text-sm" placeholder="点击小猫打开 · 拖动保留 · Esc 关闭" />
    </div>
  </main>;
}

mountPage({
  host: ctx => ({
    restoreDisplayLanguage: async () => undefined,
    authHasPersistedSessionHintSync: () => false,
    appearanceSettings: undefined,
    setClassicalReplyStyle: async () => undefined,
    setUpdateRelaunchTheme: async () => undefined,
    ghosts: { listSync: () => ({ ghosts: ctx.case === 'missing' ? [] : [{
      manifest: { id: 'cat-fixture', name: '小猫聊天', mcpApps: {
        ui: { resources: [{ uri: 'ui://chat', file: 'chat.html' }], tools: {} }, host: {
        views: [{ id: 'chat', title: '小猫聊天', scope: 'global', resourceUri: 'ui://chat' }],
        contributions: [{ id: 'chat', title: '小猫聊天', position: 'window.mascot', view: 'chat', visible: ctx.case !== 'approved' }],
      } } }, enabled: ctx.case !== 'default', dir: 'cat-fixture',
      approval: ctx.case === 'approved' || ctx.case === 'daily' ? { state: 'approved', revision: 'fixture' } : { state: 'legacy-unapproved' },
    }] }), onChanged: subscription('ghosts.onChanged') },
    maker: {
      onPluginUiState: subscription('maker.onPluginUiState'),
      mcpApps: async (_session: string | null, input: { op: string; entries: PluginUiInterest[] }) => {
        if (input.op === 'native-interest') return { updates: input.entries.map(interest => ({
          key: pluginUiInterestKey(interest), revision: 1, state: { visible: true },
        })) };
        if (input.op === 'open-resource') return { viewId: 'cat-fixture', transport: 'sandbox' };
        return {};
      },
    },
    onWindowHiddenChange: subscription('onWindowHiddenChange'),
  }),
  render: ctx => <CatPage daily={ctx.case === 'daily'} />,
});

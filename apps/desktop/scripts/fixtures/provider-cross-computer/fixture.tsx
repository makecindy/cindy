import { useEffect, useState } from 'react';
import type { ProviderKeySyncAction, ProviderKeySyncView } from '../../../src/shared/providerKeySyncView';
import type { ProviderUseView, ProviderUseViewCell } from '../../../src/shared/providerUseView';
import { ProviderKeyApprovalHost, ProviderKeySyncCell } from '../../../src/renderer/components/settings/ProviderKeySyncPanel';
import { ProviderSyncSwitchCell, ProviderUseSection } from '../../../src/renderer/components/settings/ProviderUsePanel';
import { SettingsBlock, SettingsCard, SettingsSection } from '../../../src/renderer/components/ui/settings-rows';
import { useProviderUseView } from '../../../src/renderer/hooks/useProviderUseView';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const names: Record<string, string> = { laptop: '演示笔记本', studio: '演示工作室电脑', cloud: '演示云主机' };
const cell = (mode: ProviderUseViewCell['mode'], rest: Partial<ProviderUseViewCell> = {}): ProviderUseViewCell =>
  ({ mode, via: [], source: 'cell', canDirect: true, ...rest });
const keys: Record<string, Partial<ProviderKeySyncView>> = {
  default: { enabled: false },
  code: { join: { phase: 'code', code: '123456', sourceDeviceId: 'studio', confirmed: false, allowed: false } },
  'start-over': { join: { phase: 'failed', reason: 'no-computer' } },
  approve: { approved: true, members: ['laptop'], asking: { id: 'r1', deviceId: 'studio', code: '123456' } },
  members: { approved: true, members: ['laptop', 'studio'] },
  provider: { approved: true, members: ['laptop', 'studio'], entries: { acme: 'synced' } },
  narrow: { approved: true, members: ['laptop', 'studio'], entries: { acme: 'own' } },
};
let view: ProviderUseView = {
  enabled: true, known: true, signedIn: true, forced: null, ready: true, selfDeviceId: 'laptop',
  devices: Object.entries(names).map(([deviceId, name], addedAt) => ({
    deviceId, name, platform: deviceId === 'cloud' ? 'linux' : 'darwin', self: deviceId === 'laptop', addedAt,
  })),
  entries: [{
    key: 'acme', kind: 'api', name: '演示供应商', localProviderId: 'acme',
    cells: { laptop: cell('direct', { status: 'ready' }), studio: cell('direct', { status: 'ready' }), cloud: cell('via', { via: ['studio'] }) },
  }],
  keys: { known: true, enabled: true, secure: true, approved: false, members: [], entries: {}, ...keys[ctx.case] },
};
const actions: ProviderKeySyncAction[] = [];
Object.assign(window, { providerKeyActions: actions });

function Provider() {
  const current = useProviderUseView();
  const [shown, setShown] = useState(false);
  useEffect(() => setShown(true), []);
  return shown && current ? <SettingsCard><ProviderUseSection entry={current.entries[0]!} view={current} /></SettingsCard> : null;
}

mountPage({
  cases: Object.keys(keys),
  host: {
    maker: {
      getProviderUseView: async () => view,
      onProviderUseChanged: subscription('provider-use'),
      actOnProviderKeySync: async (action: ProviderKeySyncAction) => {
        actions.push(action);
        if (action.type === 'set-enabled') view = { ...view, keys: { ...view.keys!, enabled: action.enabled } };
        return view;
      },
    },
    deviceLink: {
      listDevices: async () => ({
        devices: Object.entries(names).map(([deviceId, name]) => ({
          deviceId, name, platform: deviceId === 'cloud' ? 'linux' : 'darwin', online: true,
          remoteControlEnabled: true, controlEnabled: true, isSelf: deviceId === 'laptop', lastSeenAt: null,
        })),
      }),
      onDevicesChanged: subscription('devices'),
      onPresenceChanged: subscription('presence'),
    },
  },
  render: (page) => (
    <div className="mx-auto max-w-3xl p-6">
      {page.case === 'provider' || page.case === 'narrow' ? <Provider /> : (
        <SettingsSection title="">
          <SettingsCard>
            <SettingsBlock className="p-0"><ProviderSyncSwitchCell /><ProviderKeySyncCell /></SettingsBlock>
          </SettingsCard>
        </SettingsSection>
      )}
      <ProviderKeyApprovalHost />
    </div>
  ),
});

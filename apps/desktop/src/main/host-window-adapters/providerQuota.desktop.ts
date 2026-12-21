import { onAppSessionInvalidated } from '../appSessionState.js';
import { broadcast } from '../device-link/windowBroadcast.js';
import { onQuit } from '../lifecycle.js';
import { createBailianPersonalUsageAdapter } from '../maker-host/bailian-personal-usage.desktop.js';
import { createQianfanPersonalUsageAdapter } from '../maker-host/qianfan-personal-usage.desktop.js';
import { installQuotaProxy } from './providerQuotaProxyCore.js';

export function installNativeQuotas(rebuild: () => void) {
  const active = new Set<() => Promise<boolean>>();
  let installed = false;
  const close = async () => { await Promise.allSettled([...active].map(clear => clear())); };
  installQuotaProxy({
    open(plan, id, stamp, live) {
      if (!installed) {
        onQuit('provider-quota-windows', close, 'async');
        onAppSessionInvalidated(() => { void close(); });
        installed = true;
      }
      let retired = false;
      const current = () => !retired && live() ? stamp : '';
      const q = plan === 'qianfan' ? createQianfanPersonalUsageAdapter(current, key => key === id && !!current(), null) : null;
      const b = q ? null : createBailianPersonalUsageAdapter(current, plan === 'coding' ? 'coding-plan' : 'token-plan',
        key => key === id ? current() : undefined, null);
      const clear = async () => {
        retired = true;
        const removed = q ? await q.clear().then(() => true) : await b!.clear();
        if (removed) active.delete(clear);
        return removed;
      };
      active.add(clear);
      return {
        connect: () => q ? q.connect(stamp, id) : b!.connect(stamp, id),
        read: force => q ? q.read(stamp, id, force) : b!.read(stamp, force, id),
        clear,
      };
    },
    changed(plan, providerId) {
      if (plan === 'qianfan') broadcast('maker:provider:qianfan-quota-changed', {});
      else broadcast('maker:provider:bailian-quota-changed', { providerId });
      rebuild();
    },
  });
}

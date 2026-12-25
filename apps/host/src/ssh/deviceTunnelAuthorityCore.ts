import type { SshTunnelForwarders } from '../../../desktop/src/main/ssh-access/sshTunnelForwarder.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Check = () => void;

export function createDeviceTunnelAuthorityCore(capture: (id: string) => Check) {
  const owners = new Map<string, Check>();
  function check(id: string) {
    const owner = owners.get(id);
    if (!owner) throwIpcError('PRECONDITION_FAILED', 'Device tunnel retired');
    owner();
  }
  function bind(forwarders: SshTunnelForwarders): SshTunnelForwarders {
    function retain(keep: (id: string, port: number) => boolean) {
      forwarders.retain((id, port) => {
        if (keep(id, port)) return true;
        owners.delete(id);
        return false;
      });
    }
    return {
      async ensure(id, preferred) {
        const existing = owners.get(id);
        if (existing) {
          try { existing(); }
          catch { retain(peer => peer !== id); }
        }
        const guard = owners.get(id) ?? capture(id);
        guard();
        owners.set(id, guard);
        try {
          const port = await forwarders.ensure(id, preferred);
          if (owners.get(id) !== guard) throwIpcError('PRECONDITION_FAILED', 'Device tunnel replaced');
          guard();
          return port;
        } catch (error) {
          if (owners.get(id) === guard) {
            owners.delete(id);
            retain(peer => peer !== id);
          }
          throw error;
        }
      },
      port(id) {
        try { check(id); }
        catch { return null; }
        return forwarders.port(id);
      },
      retain,
    };
  }
  return { check, bind };
}

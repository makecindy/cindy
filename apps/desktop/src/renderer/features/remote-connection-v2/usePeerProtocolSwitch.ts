import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { startRemoteSwitch, type RemoteSwitchTarget } from './agentNetRemoteSwitch';
import type { TopologyNode } from './topologyModel';

export function usePeerProtocolSwitch(): (node: TopologyNode, target: RemoteSwitchTarget) => void {
  const { t } = useTranslation();
  return useCallback((node, target) => {
    void startRemoteSwitch(node.id, target).then((result) => {
      const name = { name: node.name };
      if (result === 'done') {
        toast.success(t(target === 'agent-net' ? 'settings.remoteControl.v2.peerSwitch.toast.toAgentNet' : 'settings.remoteControl.v2.peerSwitch.toast.toDeviceLink', name));
      } else {
        toast.error(t(`settings.remoteControl.v2.peerSwitch.toast.${result}`, name));
      }
    });
  }, [t]);
}

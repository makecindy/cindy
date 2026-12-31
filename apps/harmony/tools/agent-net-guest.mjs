import { bindMobileAgentNetSharing, joinMobileAgentNetSharedTask, requestMobileAgentNetSharedTask,
  mobileAgentNetSharingMediaTarget, stopMobileAgentNetSharing } from '../../mobile/src/device-link/agentNetSharing';
import { useSharingPorts } from './agent-net-ports.mjs';

export function bindAgentNetGuest(ports,client,options) {
  const close=useSharingPorts(ports);
  const context={deviceId:ports.id,apiFetch:ports.apiFetch};
  const unbind=bindMobileAgentNetSharing(client,options,context);
  return {
    mediaTarget:mobileAgentNetSharingMediaTarget,
    async join(input,name) {
      const joined=await joinMobileAgentNetSharedTask(input,name,context);
      if(!joined || !ports.current()) throw Error('INVALID_AGENT_NET_SHARING_ADMISSION');
      return joined;
    },
    async request(path,request,legacy) {
      if (!ports.current() || !request.isCurrent()) throw Error('AGENT_NET_OWNER_CHANGED');
      const result=await requestMobileAgentNetSharedTask(path,request,context,legacy);
      if (!ports.current() || !request.isCurrent()) throw Error('AGENT_NET_OWNER_CHANGED');
      return result ?? legacy();
    },
    close() {
      unbind();
      stopMobileAgentNetSharing();
      close();
    }
  };
}

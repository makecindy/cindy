import { agentNetApiBaseUrl } from '../../../config/endpoint.json';

let active, generation=0;
const observers=new Set();
const current=()=>{
  if (!active || !active.current()) throw Error('AGENT_NET_OWNER_CHANGED');
  return active;
};

export function useSharingPorts(next) {
  if (active===next) return ()=>{};
  active=next;
  generation++;
  for(const notify of [...observers]) notify();
  return ()=>{
    if (active!==next) return;
    active=undefined;
    for(const notify of [...observers]) notify();
  };
}
export const getMobileAuthOwner=()=>active?.owner ?? {accountKey:'',accountId:'',generation:-1};
export const isMobileAuthOwnerCurrent=owner=>active?.owner===owner && active.current();
export function subscribeMobileAuthOwner(listener) { observers.add(listener); return ()=>observers.delete(listener); }
export const getActiveMobileSessionRealm=()=>'cn';
export {authApiBaseUrl as AUTH_API_BASE_URL} from '../../../config/endpoint.json';
export const currentMobileAgentNetIdentity=()=>null;
export const getOfficialAgentNetApiBaseUrl=()=>agentNetApiBaseUrl;
export const getSelfHostedRelayRouteGeneration=()=>generation;
export const subscribeSelfHostedRelayRoute=subscribeMobileAuthOwner;
export const completeSelfHostedAgentNetMembership=async()=>{throw Error('AGENT_NET_PAIRING_REQUIRED');};
export const mobileAgentNetIdentityRefused=()=>active?.refused===true;
export const getActiveSelfHostedRelay=()=>active?.relay;
export const isAgentNetOnlyRoute=route=>route?.agentNetOnly===true;
export const getMobileAgentNetPreferences=()=>({ready:!!active,enabled:!!active,onlyEncrypted:false});
export const mobileAgentNetAllowsLegacy=()=>!!active && !isAgentNetOnlyRoute(active.relay);
export const subscribeMobileAgentNetPreferences=subscribeMobileAuthOwner;
export const isNativeBackgroundUploadSupported=()=>false;
export const uploadBytesInBackground=async()=>{throw Error('NO_BACKGROUND_UPLOAD');};
export const getSecureItem=key=>current().readSecret(key);
export const setSecureItem=(key,value)=>current().writeSecret(value,key);
export default {
  getItem:key=>current().readBook(key),
  setItem:(key,value)=>current().writeBook(key,value)
};
export const agentNetNative={
  async create(options) {
    const {engine}=current();
    return {engine,handle:engine.create(options)};
  },
  async command({engine,handle},command) { return engine.command(handle,command); },
  async destroy({engine,handle}) { engine.destroy(handle); }
};
export const sharingFetch=(url,init)=>current().fetch(url,init);
export class SharingSocket {
  constructor(url,protocols,options) { return current().socket(url,options.headers); }
}

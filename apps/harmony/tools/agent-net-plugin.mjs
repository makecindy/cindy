import {readFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';

export function agentNetPlugin(root) {
  const ports=resolve(root,'apps/harmony/tools/agent-net-ports.mjs');
  const modules=new Set([
    '@react-native-async-storage/async-storage','@/auth/authOwnerGeneration','@/auth/secureStorage',
    '@/config/env','./selfHostedRelay','./agentNetRefusal','./agentNetPreferences','./selfHostedRelayRouting',
    '@/session/nativeBackgroundUpload','../../modules/cindy-agent-net/src'
  ]);
  return {name:'harmony-agent-net',setup(b) {
    b.onResolve({filter:/.*/},({path,importer})=>{
      if(path==='./agentNetIdentity' && importer.endsWith('agentNetSharing.ts')) return {path:ports};
      if(modules.has(path) && /[\\/]device-link[\\/](agentNetSharing|agentNetNative|agentNetMediaRouteStore|agentNetIdentity|agentNetMode|agentNetDirectoryCache)\.ts$/.test(importer)) return {path:ports};
    });
    b.onLoad({filter:/[\\/](agentNetSharing|agentNetIdentity|portableClient)\.ts$/},({path})=>{
      if(!path.endsWith('agentNetSharing.ts') && !path.endsWith('agentNetIdentity.ts') && !path.replaceAll('\\','/').endsWith('/agent-net/src/portableClient.ts')) return;
      const source=readFileSync(path,'utf8');
      const mobile=!path.endsWith('portableClient.ts');
      if(mobile && !source.includes('globalThis.WebSocket')) throw Error('Recheck the mobile sharing socket adapter');
      return {resolveDir:dirname(path),loader:'ts',contents:
        "import {sharingFetch as fetch, SharingSocket} from 'harmony-sharing-ports';\n"+
        (mobile?source.replace('globalThis.WebSocket','SharingSocket'):source)};
    });
    b.onResolve({filter:/^harmony-sharing-ports$/},()=>({path:ports}));
  }};
}

import path from 'node:path';
import { accountGrowthFields } from './account-growth-fields.mjs';
import { longScrollHeapFields } from './long-scroll-heap-proof.mjs';

const sources = new Map([
  ['package-reply',new Map([
    ['account-ui',['B1.firstDom','B3.terminal']],
    ['performance-summary-v1',['B3.turnTerminal','B3.awaitAcceptance','B3.queueResidence','B3.beforeEnqueue','B3.afterDequeue','B4.union']],
  ])],
  ...['pi-growth','claude-growth','codex-growth'].map(id=>[id,new Map([['account-physical-fields',['F4.nativeBytes','F4.deltaBytes']]])]),
  ['long-scroll',new Map([['performance-summary-v1',['H3.heap','H4.heapGrowth']]])],
]);
export function physicalInventorySource(sceneId,adapter,id){
  return sources.get(sceneId)?.get(adapter)?.includes(id)===true;
}

// The catalog adapter establishes the measured endpoint. These checks bind that
// adapter's row to the actual scene invocation before it can count in the inventory.
export async function verifiedPhysicalFields(context,loadReply) {
  const {sceneId,file,sha256,adapter}=context;
  if(!sources.get(sceneId)?.has(adapter))return [];
  if(sceneId==='long-scroll')return longScrollHeapFields(context);
  if(sceneId!=='package-reply')return accountGrowthFields(context);
  if(context.engine!=='pi')return [];
  const isUi=adapter==='account-ui';
  if(path.basename(file)!==(isUi?'accepted.json':'task-otel.json'))return [];
  const reply=await loadReply();
  return sha256===(isUi?reply.accepted:reply.trace)?sources.get(sceneId).get(adapter):[];
}

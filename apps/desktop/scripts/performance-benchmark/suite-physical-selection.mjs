import {physicalCollectionConfig,policySwitches} from './physical-collection-config.mjs';
import {catalog} from './report-catalog.mjs';
import {fieldFocus, isDeferredField} from './suite-fields.mjs';

function wantsLookup(s){
  if(!s.accountRun || s.accountVariant.task!=='tool')return false;
  return s.accountVariant.engine!=='pi' || s.experienceIds?.some(id=>
    ['pi-mcp-chain','mcp-cold-list','stdio-formal-list','host-stdio'].includes(id))===true;
}

function freezeConfig(value) {
  if (value && typeof value==='object') {
    for (const child of Object.values(value)) freezeConfig(child);
    Object.freeze(value);
  }
  return value;
}

// Resolve workload parameters from the physical owner before slicing the plan.
// Credentials, run IDs and other per-launch identities never enter the contract.
function accountConfig(scene,options) {
  const variant=scene.accountRun ? scene.accountVariant : null;
  const lookup=!!variant && wantsLookup(scene);
  const cancel=scene.id==='terminal-claude-code-cancel' && variant?.outcome==='cancel';
  return variant ? {profileMode:options['account-profile']==='fresh'?'fresh':'retained',
      loginTimeoutSeconds:Math.min(20,Number(options['login-timeout']??5)),ssoFlow:options['sso-flow']??null,engine:variant.engine, task:variant.task??variant.action, outcome:variant.outcome??null,
      lookup, toolRounds:variant.task==='tool'?(lookup?4:2):null,
      growthTurns:variant.task==='growth'?Number(options['growth-turns']??3):null,
      cancelChallenge:cancel?options['cancel-challenge']??'owned-tool-wait-v1':null,
      cancelChallengeExplicit:cancel&&options['cancel-challenge']!==undefined} : null;
}
export function physicalEffectiveConfig(scene,options={},inherited={}) {
  const formal=!!scene.packaged && !scene.accountRun && !!options['test-profile'] && options['package-sampling']!=='single';
  return freezeConfig({sceneId:scene.id,...physicalCollectionConfig(scene.id,options,inherited),
    packageSampling:formal ? {warmup:1,measured:3,independentProcesses:true} : null,account:accountConfig(scene,options)});
}

const groupsFor = group => [...new Set([...group.metrics.map(m => m.id), ...group.references])];

// Resolve responsibility against the complete expanded plan before slicing it.
// Fields with several possible owners and no declared focus remain suite-wide.
export function selectPhysicalGroups(plan, value, {filtered = false, options = {}} = {}) {
  const ids = plan.scenes.map(s => s.id);
  if(!filtered)for(const key of ['collectionConfigByScene','collectionRetentionByScene'])
    for(const id of Object.keys(options[key]??{}))if(!ids.includes(id))throw Error('Unknown '+key+' scene: '+id);
  const wanted = value === undefined ? ids : value.split(',').map(s => s.trim());
  if (wanted.some(id => !id) || new Set(wanted).size !== wanted.length)
    throw Error('Empty or duplicate physical scene');
  for (const id of wanted) if (!ids.includes(id)) throw Error('Unknown physical scene in this plan: '+id);
  const selected = plan.scenes.filter(s => wanted.includes(s.id)).map(scene=>({...scene,effectiveConfig:physicalEffectiveConfig(scene,options)}));
  const requested = value === undefined || selected.length===ids.length ? plan.requested :
    plan.requested.filter(id => selected.some(s => s.metrics.includes(id)));
  const ownership = Object.fromEntries(selected.map(s => [s.id,[]]));
  for (const g of catalog.filter(g=>requested.includes(g.id))) {
    const candidates = plan.scenes.filter(s=>!s.contractCheck && s.metrics.includes(g.id));
    for (const field of groupsFor(g)) {
      if (isDeferredField(field)) continue;
      const focus=fieldFocus(field);
      const exact=candidates.filter(s=>s.id===focus || s.supplements?.some(p=>p.id===focus));
      const owners=exact.length ? exact : candidates.length===1 ? candidates : [];
      for (const s of owners) if (ownership[s.id] && !ownership[s.id].includes(field)) ownership[s.id].push(field);
    }
  }
  return {...plan,scenes:selected,requested,unselected:catalog.map(g=>g.id).filter(id=>!requested.includes(id)),
    physicalSelection:{kind:selected.length===ids.length && !filtered?'full-suite':'physical-subset',
      universeSize:ids.length,sceneIds:selected.map(s=>s.id),fieldOwnership:ownership,
      contracts:Object.fromEntries(selected.map(s=>[s.id,{
        sampling:!!s.effectiveConfig.packageSampling,growthTurns:s.effectiveConfig.account?.growthTurns??null,toolRounds:s.effectiveConfig.account?.toolRounds??null,account:s.accountRun?{engine:s.accountVariant.engine,task:s.accountVariant.task,outcome:s.accountVariant.outcome}:null,
        specialists:(s.supplements??[]).map(p=>({id:p.id,scope:p.scope}))}]))}};
}

export function sceneAccountContext(ctx,scene) {
  const config=scene.effectiveConfig;
  const account=config ? config.account : accountConfig(scene,ctx), engine=account?.engine;
  return {...ctx, ...(scene.effectiveConfig ? {effectiveConfig:config,collectionRetention:config.retention,
      collectionRetentionByScene:undefined,collectionConfigByScene:undefined,collectionConfig:policySwitches(config.collectionPolicy),
      collectionEnabled:!config.collectionPolicy.absoluteOff,'login-timeout':account?.loginTimeoutSeconds??ctx['login-timeout'],
      'sso-flow':account?.ssoFlow??ctx['sso-flow'],'growth-turns':account?.growthTurns??undefined,
      'cancel-challenge':account?.cancelChallengeExplicit ? account.cancelChallenge : undefined} : {}),
    accountSceneId:scene.accountRun?scene.id:undefined, accountEngines:account?[engine]:[],
    probeCodex:!!account?.lookup && engine==='codex',probeClaude:!!account?.lookup && engine==='claude-code',
    probePi:!!account?.lookup && engine==='pi'};
}

export async function releaseSceneAccount(ctx) {
  // Keep the configuration intact if its live process may still be using it.
  if (ctx.closeAccount) {
    const receipt=await ctx.closeAccount();
    if (!receipt?.exited) throw Error('Owned account process exit unconfirmed');
    ctx.closeAccount=null;
  }
  if (ctx.removeProbe) {
    await ctx.removeProbe();
    ctx.removeProbe=null;
  }
}

export function physicalOperationErrors(slot, contract, runId) {
  const errors=[];
  if(!slot.executed || slot.driverUnchanged!==true)errors.push('operation-or-driver-unconfirmed');
  const artifacts=slot.artifacts??[];
  if(!artifacts.some(a=>/^[a-f0-9]{64}$/.test(a.sha256)))errors.push('missing-artifacts');
  if(slot.status==='collected' && !slot.observed?.length)errors.push('missing-field-observations');
  if(contract.sampling){
    const rounds=slot.windows??[];
    if(slot.quantitativeAcceptance!=='warmup-and-three-independent-windows' || rounds.length!==4 ||
      !['warmup','r1','r2','r3'].every((name,i)=>rounds[i].sampleName===name && rounds[i].status==='collected') ||
      !slot.repeatedFields?.length)errors.push('incomplete-independent-sampling');
  }
  if(contract.account){
    const a=slot.acceptance, {engine,task,outcome}=contract.account;
    const turn=a?.kind==='cindy-account-turn-v1' && ['success','cancel'].includes(task) && a.runId===runId &&
      a.sceneId===slot.id && a.attemptId && a.terminal===(outcome==='cancel'?'cancelled':outcome);
    const experience=a?.kind==='cindy-account-experience-v1' && a.task===task &&
      a.attemptIds?.length>0 && new Set(a.attemptIds).size===a.attemptIds.length;
    if(!artifacts.some(v=>!v.specialist && v.adapter==='account-ui' && v.file?.startsWith(slot.id+'/') &&
      /^[a-f0-9]{64}$/.test(v.sha256)))errors.push('missing-primary-account-observation');
    if(contract.growthTurns && a?.attemptIds?.length!==contract.growthTurns)errors.push('missing-growth-rounds');
    if(contract.toolRounds && a?.attemptIds?.length!==contract.toolRounds)errors.push('missing-tool-rounds');
    if(a?.engine!==engine || !(turn || experience))errors.push('unconfirmed-account-operation');
    if(experience && (!Array.isArray(slot.attempts) || slot.attempts.length!==a.attemptIds.length ||
      !a.attemptIds.every((id,i)=>id===slot.attempts[i])))errors.push('account-attempts-do-not-match');
    if(!['B1.firstDom','B3.terminal'].every(id=>slot.observed?.includes(id)))errors.push('missing-account-boundaries');
  }
  for(const expected of contract.specialists){
    const found=slot.supplements?.filter(s=>s.id===expected.id)??[];
    const records=artifacts.filter(a=>a.specialist?.id===expected.id);
    if(found.length!==1 || found[0].status!=='collected' || found[0].scope!==expected.scope ||
      records.length===0 || records.length!==found[0].files || !records.every(a=>
        a.specialist.runId===found[0].runId && a.specialist.receiptSha256===found[0].receiptSha256))
      errors.push('missing-specialist:'+expected.id);
  }
  return errors;
}

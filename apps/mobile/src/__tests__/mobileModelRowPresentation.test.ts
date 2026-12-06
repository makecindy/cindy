import { describe,expect,it } from 'vitest';
import { mobileCostMarks,mobileCycleQuota,mobileQuotaSource,mobileWeeklyQuota,quotaCountdown } from '@/session/mobileModelRowPresentation';
import type { ProviderView } from '@cindy/model-providers/registry';
const provider=(extra:object={})=>({id:'xd',connected:true,auth:{method:'api-key'},...extra}) as unknown as ProviderView;
describe('model row cost tiers',()=>{
  it.each([[3,'$'],[3.01,'$$'],[15,'$$'],[15.01,'$$$']])('uses Desktop standard output threshold %s',(output,expected)=>{
    expect(mobileCostMarks(provider(),'model','codex',{model:{inputUsdPerMtok:1,outputUsdPerMtok:output as number,costDiscount:.9}})).toBe(expected);
  });
  it('does not invent costs for missing, free or subscription prices',()=>{
    expect(mobileCostMarks(provider(),'model','codex',{})).toBeNull();
    expect(mobileCostMarks(provider(),'model','codex',{model:{inputUsdPerMtok:0,outputUsdPerMtok:0}})).toBeNull();
    expect(mobileCostMarks(provider({access:{kind:'subscription'}}),'model','codex',{model:{inputUsdPerMtok:1,outputUsdPerMtok:20}})).toBeNull();
  });
});
describe('account weekly quota',()=>{
  it('selects account quota instead of model promotion, exposes dual-layer 5h throttle only at 0%, and converts used into remaining',()=>{
    const healthyTight={limitId:'codex',primary:{windowMinutes:300,usedPercent:95,resetsAt:200},secondary:{windowMinutes:10080,usedPercent:20,resetsAt:1000}};
    expect(mobileWeeklyQuota('codex',{rateLimits:healthyTight,rateLimitsByLimitId:{codex:healthyTight}},100000)).toEqual({
      remaining:80,resetsAt:1000,windowMinutes:10080,
    });
    const throttled={limitId:'codex',primary:{windowMinutes:300,usedPercent:100,resetsAt:200},secondary:{windowMinutes:10080,usedPercent:20,resetsAt:1000}};
    expect(mobileWeeklyQuota('codex',{rateLimits:throttled,rateLimitsByLimitId:{codex:throttled}},100000)).toEqual({
      remaining:0,resetsAt:200,windowMinutes:300,cycleRemaining:80,cycleResetsAt:1000,shortThrottled:true,
    });
    // Review 2026-12-05: "use freely" reads the weekly window and its own reset, never the 5h countdown shown while throttled.
    expect(mobileCycleQuota(mobileWeeklyQuota('codex',{rateLimits:throttled,rateLimitsByLimitId:{codex:throttled}},100000)!)).toEqual({remaining:80,resetsAt:1000});
    const normal={limitId:'codex',primary:{windowMinutes:300,usedPercent:10,resetsAt:200},secondary:{windowMinutes:10080,usedPercent:20,resetsAt:1000}};
    expect(mobileWeeklyQuota('codex',{rateLimits:normal,rateLimitsByLimitId:{codex:normal}},100000)).toEqual({
      remaining:80,resetsAt:1000,windowMinutes:10080,
    });
    expect(mobileCycleQuota(mobileWeeklyQuota('codex',{rateLimits:normal,rateLimitsByLimitId:{codex:normal}},100000)!)).toEqual({remaining:80,resetsAt:1000});
  });
  it('hides expired windows, missing percentages and stale xAI snapshots',()=>{
    expect(mobileWeeklyQuota('claude',{sevenDay:{utilization:20,resetsAt:10}},10000)).toBeNull();
    expect(mobileWeeklyQuota('claude',{sevenDay:{resetsAt:1000}},10000)).toBeNull();
    expect(mobileWeeklyQuota('xai',{creditUsagePercent:20,updatedAt:1},31*60000)).toBeNull();
    expect(mobileWeeklyQuota('xai',{creditUsagePercent:20,updatedAt:100,resetsAt:1000},10000)).toEqual({remaining:80,resetsAt:1000,windowMinutes:null});
  });
  it('does not use same-brand API accounts as subscription accounts',()=>{
    expect(mobileQuotaSource(provider({id:'openai'}))).toBeNull();
    expect(mobileQuotaSource(provider({id:'bound',auth:{method:'oauth',native:'codex'}}))).toBe('codex');
    expect(mobileQuotaSource(provider({id:'bound',auth:{method:'oauth',native:'codex'},suspended:true}))).toBeNull();
    // Created subscription pool providers have oauth without auth.native; synthetic sroute: entries never own a quota source.
    expect(mobileQuotaSource(provider({id:'openai-sub-1',auth:{method:'oauth'},subscriptionPool:'openai'}))).toBe('codex');
    expect(mobileQuotaSource(provider({id:'anthropic-sub-1',auth:{method:'oauth'},subscriptionPool:'anthropic'}))).toBe('claude');
    expect(mobileQuotaSource(provider({id:'sroute:auto:openai',auth:{method:'oauth',native:'codex'},subscriptionPool:'openai'}))).toBeNull();
  });
  it('keeps reset countdown compact',()=>{
    expect(quotaCountdown(90060,0)).toBe('2d');
    expect(quotaCountdown(3660,0)).toBe('2h');
  });
});

it.each([[86400,'1d'],[86399,'24h'],[3600,'1h'],[3599,'60m'],[60,'1m'],[59,'59s'],[0,null],[-1,null],[NaN,null]])('uses Desktop compact countdown boundary %s',(reset,expected)=>{
  expect(quotaCountdown(reset as number,0)).toBe(expected);
});

it('caps the countdown at the known window right after a reset',()=>{
  const week=mobileWeeklyQuota('claude',{sevenDay:{utilization:0,resetsAt:7*86400+30}},0)!;
  expect(week.windowMinutes).toBe(10080);
  expect(quotaCountdown(week.resetsAt!,0,undefined,week.windowMinutes)).toBe('7d');
  expect(quotaCountdown(6*86400+60,0,undefined,10080)).toBe('7d');
  expect(quotaCountdown(5*86400+60,0,undefined,10080)).toBe('6d');
  // xAI resetsAt may be a non-weekly period end: never cap it
  const xai=mobileWeeklyQuota('xai',{creditUsagePercent:0,updatedAt:1,resetsAt:25*86400},2)!;
  expect(quotaCountdown(xai.resetsAt!,2,undefined,xai.windowMinutes)).toBe('25d');
});

it('localizes all countdown units using the supplied language',()=>{
  const unit=(name:string)=>({day:'天',hour:'小时',minute:'分钟',second:'秒'})[name]!;
  expect(quotaCountdown(273600,0,unit)).toBe('4天');
  expect(quotaCountdown(3700,0,unit)).toBe('2小时');
  expect(quotaCountdown(70,0,unit)).toBe('2分钟');
  expect(quotaCountdown(20,0,unit)).toBe('20秒');
});

import { mobileProviderAccountTitle } from '@/session/mobileModelRowPresentation';
it('names independently connected accounts without duplicating generated identity labels', () => {
  const identity = 'account@example.com';
  expect(mobileProviderAccountTitle(provider({ name: 'OpenAI', openAiAccount: { identity } }))).toBe(`OpenAI · ${identity}`);
  expect(mobileProviderAccountTitle(provider({ name: `OpenAI · ${identity} (2)`, openAiAccount: { identity } }))).toBe(`OpenAI · ${identity} (2)`);
  expect(mobileProviderAccountTitle(provider({ name: 'Work', subscriptionAccount: { identity } }))).toBe(`Work · ${identity}`);
  expect(mobileProviderAccountTitle(provider({ name: 'My API' }))).toBe('My API');
  // #15663: stale auto-generated "Brand · old@example.com" suffix is stripped before appending the current account email.
  expect(mobileProviderAccountTitle(provider({ name: 'OpenAI · old@example.com', openAiAccount: { identity } }))).toBe(`OpenAI · ${identity}`);
  expect(mobileProviderAccountTitle(provider({ name: 'Claude · old@example.com', subscriptionAccount: { identity } }))).toBe(`Claude · ${identity}`);
  // User-customized name without a generated brand prefix is preserved intact.
  expect(mobileProviderAccountTitle(provider({ name: 'Studio · Work', openAiAccount: { identity } }))).toBe(`Studio · Work · ${identity}`);
});

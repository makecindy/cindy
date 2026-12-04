// D13/M14: production adapter and lifecycle must retain unsupported fields and stop collection on opt-out.
// Existing diagnostics tests lack native envelope/identity coverage. Minimal input: native module absent.
// Tier: unit, fake timers + platform port; native and device validation remain separate.
import { describe,it,expect,vi } from 'vitest';
import { writeFile } from 'node:fs/promises';
vi.mock('expo-modules-core',()=>({requireOptionalNativeModule:()=>null}));
vi.mock('react-native',()=>({Platform:{OS:'ios'},AppState:{currentState:'active',addEventListener:vi.fn(()=>({remove:vi.fn()}))}}));
import { AppState } from 'react-native';
import { mobileMeasurements,startMobilePerformanceObservation,notePerformancePage } from '../debug/performanceObservation';
describe('mobile collection adapter',()=>{
  it('preserves unsupported native and JS heap without turning them into zero',()=>{
    const missing=mobileMeasurements(null,1250,250);
    expect(missing.find(m=>m.name==='residentBytes')).toMatchObject({value:null,status:'unsupported',missingReason:'native-module-unavailable'});
    expect(missing.find(m=>m.name==='jsTimerGap')).toMatchObject({value:250,unit:'ms'});
    expect(mobileMeasurements({frames:0},1000,0).find(m=>m.name==='frames')).toMatchObject({value:0,status:'collected'});
  });
  it('emits lifecycle and timer envelopes only while enabled, without route parameters',async()=>{
    vi.useFakeTimers();const sink=vi.fn();
    try{const stop=startMobilePerformanceObservation(sink);notePerformancePage(['sessions','[id]']);
      await vi.advanceTimersByTimeAsync(1000);stop();const count=sink.mock.calls.length;
      await vi.advanceTimersByTimeAsync(3000);expect(sink).toHaveBeenCalledTimes(count);
      const sample=sink.mock.calls.map(c=>c[0]).find(e=>e.eventName==='mobile-sample');
      expect(sample.route).toBe('sessions/[id]');expect(sample.quality.tier).toBe('real-path');
      expect(sample.attributes.nativeProcessInstanceId).toBeNull();
      // Explicit acceptance export only; default unit runs remain entirely in memory.
      if(process.env.CINDY_MOBILE_COLLECTION_FIXTURE_OUT)await writeFile(process.env.CINDY_MOBILE_COLLECTION_FIXTURE_OUT,
        sink.mock.calls.map(([event])=>JSON.stringify({...event,quality:{...event.quality,tier:'fixture'}})).join('\n')+'\n');
    }finally{vi.useRealTimers();}
  });
});

// SDK opt-out rule: no observation listeners/timers/output; existing native-null test
// did not cover configuration. Unit tier, fake timers and existing platform port.
it('global off has no listeners/timers/output; resource off preserves lifecycle without sampling',async()=>{
 vi.useFakeTimers();vi.mocked(AppState.addEventListener).mockClear();
 const sink=vi.fn(),onPolicy=vi.fn();
 try{
  const stop=startMobilePerformanceObservation(sink,{environment:{CINDY_PERFORMANCE_COLLECTION:'0'},onPolicy});stop();
  expect(vi.getTimerCount()).toBe(0);expect(AppState.addEventListener).not.toHaveBeenCalled();expect(sink).not.toHaveBeenCalled();expect(onPolicy).not.toHaveBeenCalled();
  const end=startMobilePerformanceObservation(sink,{host:{modules:{'mobile.resources':false}},onPolicy});
  expect(vi.getTimerCount()).toBe(0);expect(onPolicy).toHaveBeenCalledOnce();
  notePerformancePage(['settings']);await vi.advanceTimersByTimeAsync(3000);end();
  const names=sink.mock.calls.map(([event])=>event.eventName);
  expect(names).toContain('observer-start');expect(names).toContain('observer-stop');expect(names).not.toContain('mobile-sample');
 }finally{vi.useRealTimers();}
});

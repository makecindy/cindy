
/** @vitest-environment jsdom */
import React, { act, useImperativeHandle } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis,{IS_REACT_ACT_ENVIRONMENT:true});
const state = vi.hoisted(() => ({
  dims:{width:390,height:844,fontScale:1,scale:2},
  insets:{bottom:24,left:0,top:24,right:0},
  zones:{cancel:[28,610,60,88],edit:[302,610,60,88]} as Record<string,number[]>,
  count:0,
  rootLayout:null as null|((e:unknown)=>void),
  wrapperLayouts:{} as Record<string,undefined|(()=>void)>,
  measureDeferred:false,
  pendingMeasures:[] as Array<()=>void>,
  back:null as null|(()=>boolean),
  background:null as null|((s:string)=>void),
}));
vi.mock('react-native', async () => {
  const R=await import('react');
  const Div=R.forwardRef<any,any>((p,ref) => {
    const childID=R.isValidElement<any>(p.children) ? p.children.props.testID as string|undefined : undefined;
    const zone=childID?.endsWith('.cancel') ? 'cancel' : childID?.endsWith('.edit') ? 'edit' : undefined;
    if(p.testID==='mobileVoiceOverlay.root')state.rootLayout=p.onLayout??null;
    if(zone)state.wrapperLayouts[zone]=p.onLayout;
    useImperativeHandle(ref,()=>({
       measureInWindow:(cb:(x:number,y:number,w:number,h:number)=>void)=>{if(zone) {state.count++;const r=Array.from(state.zones[zone]) as [number,number,number,number];const done=()=>cb(...r);if(state.measureDeferred)state.pendingMeasures.push(done);else done();}},
       scrollToEnd:()=>{},
    }),[zone]);
    return <div data-testid={p.testID} data-pointer={p.pointerEvents} data-style={JSON.stringify(p.style)} data-max-font={p.maxFontSizeMultiplier} role={p.accessibilityRole} aria-label={p.accessibilityLabel}>{p.children}</div>;
  });
  return {
    View:Div, Text:Div, ScrollView:Div, ActivityIndicator:Div,
    Pressable:({children,disabled,onPress,testID,accessibilityLabel,style}:any)=><button type="button" disabled={disabled} data-testid={testID} data-style={JSON.stringify(style)} aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
    TextInput:Div,
    Platform:{OS:'android',select:(c:any)=>c.android??c.default},
    StyleSheet:{create:(s:any)=>s,absoluteFill:{position:'absolute',top:0,left:0,right:0,bottom:0},hairlineWidth:.5},
    useWindowDimensions:()=>state.dims,
    AppState:{addEventListener:(_event:string,fn:(s:string)=>void)=>{state.background=fn;return {remove:()=>{state.background=null;}};}},
    BackHandler:{addEventListener:(_event:string,fn:()=>boolean)=>{state.back=fn;return {remove:()=>{state.back=null;}};}},
  };
});
vi.mock('react-native-safe-area-context',()=>({useSafeAreaInsets:()=>state.insets}));
vi.mock('lucide-react-native',()=>({ArrowUp:()=>null,Pencil:()=>null,X:()=>null}));
vi.mock('react-native-svg',()=>({default:({children}:any)=><div>{children}</div>,Defs:({children}:any)=><div>{children}</div>,Ellipse:()=>null, LinearGradient:({children}:any)=><div>{children}</div>,Rect:()=>null,Stop:()=>null}));
vi.mock('@/theme',()=>({useTheme:()=>({mode:'light',colors:{}}),useThemedStyles:(fn:any)=>fn({})}));
vi.mock('@/theme/ThemeProvider',()=>({useTheme:()=>({colors:{}})}));
vi.mock('@/hooks/useReduceMotion',()=>({useReduceMotionEnabled:()=>true}));
vi.mock('@/platform/haptics',()=>({playHaptic:()=>{}}));
import { MobileVoiceOverlayHost } from '@/session/MobileVoiceOverlayHost';
import { dismissMobileVoiceOverlay, getMobileVoiceOverlaySnapshot, moveMobileVoiceOverlayPointer, presentMobileVoiceOverlay, releaseMobileVoiceOverlayPointer, updateMobileVoiceOverlay } from '@/session/mobileVoiceOverlayStore';

const strings = {releaseToSend:'Release to send',releaseToCancel:'Release to cancel',releaseToEdit:'Release to edit',secondsLeft:'{count}s',tapToSend:'Tap Send',tapLimitReached:'Stopped at {count}s',cancel:'Cancel',edit:'Edit',send:'Send',listening:'Listening',preparing:'Preparing'};
let root:Root, node:HTMLElement; let action: ReturnType<typeof vi.fn>;
beforeEach(()=>{vi.useFakeTimers(); state.count=0;state.rootLayout=null;state.wrapperLayouts={};state.measureDeferred=false;state.pendingMeasures=[]; node=document.createElement('div'); root=createRoot(node);action=vi.fn();});
afterEach(async()=>{await act(async()=>{dismissMobileVoiceOverlay();root.unmount();});vi.useRealTimers();});
const id=(name:string)=>node.querySelector<HTMLElement>('[data-testid="mobileVoiceOverlay.'+name+'"]');
const raise=(tapMode:boolean, limitSeconds=180, sessionId='synthetic')=>act(async()=>{root.render(<MobileVoiceOverlayHost/>);presentMobileVoiceOverlay({sessionId,strings,onAction:action,tapMode,limitSeconds});});
const advance=(ms:number)=>act(async()=>{await vi.advanceTimersByTimeAsync(ms);});
const transcript=()=>act(async()=>{updateMobileVoiceOverlay('synthetic',{settled:'Some text, '.repeat(160),pending:'more',level:.4,phase:'listening'});});
const pointer=(x:number,y:number)=>moveMobileVoiceOverlayPointer('synthetic',x,y);
describe.each([
 ['compact',390,844,1,[28,610,60,88],[302,610,60,88]],
 ['tablet landscape',1194,834,1.2,[365,601,60,88],[770,601,60,88]],
 ['short landscape',928,280,2,[232,84,60,88],[635,84,60,88]],
 ['narrow split',420,360,2,[28,161,60,88],[332,161,60,88]],
])('%s Android virtual driver',(_,width,height,fontScale,cancel,edit)=>{
 beforeEach(()=>{ state.dims={width,height,fontScale,scale:2};state.zones={cancel,edit};});
 it('tap only performs an explicit Edit and never sends on transcript, pointer movement or layout',async()=>{
  await raise(true); await transcript();await advance(80);
  expect(state.count).toBeGreaterThanOrEqual(2);
  expect(id('root')?.dataset.pointer).toBe('auto');
  expect((id('send') as HTMLButtonElement).disabled).toBe(false);
  expect(id('text')?.dataset.maxFont).toBe('1.2');
  await act(async()=>{pointer(edit[0]+25,edit[1]+25);});
  expect(action).not.toHaveBeenCalled();expect(getMobileVoiceOverlaySnapshot()?.zone).toBe('send');
  await act(async()=>id('edit')!.click());expect(action.mock.calls.flat()).toEqual(['edit']);expect(id('root')).toBeNull();
 });
 it('hold controls are not tap targets and measured cancel/edit still choose the intended action on release only',async()=>{
  await raise(false);await transcript();await advance(80);
  expect(id('root')?.dataset.pointer).toBe('none');
  expect((id('send') as HTMLButtonElement).disabled).toBe(true);
  await act(async()=>{id('cancel')!.click();pointer(cancel[0]+30,cancel[1]+20);});
  expect(getMobileVoiceOverlaySnapshot()?.zone).toBe('cancel');expect(action).not.toHaveBeenCalled();
  await act(async()=>{pointer(edit[0]+30,edit[1]+20);});
  expect(getMobileVoiceOverlaySnapshot()?.zone).toBe('edit');expect(action).not.toHaveBeenCalled();
  await act(async()=>releaseMobileVoiceOverlayPointer('synthetic',{x:cancel[0]+30,y:cancel[1]+20}));
  expect(action.mock.calls.flat()).toEqual(['cancel']);
 });
});
it('tap reaching limit is not Send, remains editable, and exactly one explicit Send becomes pending',async()=>{
 await raise(true,1);await transcript();await advance(1200);
 expect(action.mock.calls.flat()).toEqual(['limitReached']);expect(getMobileVoiceOverlaySnapshot()?.held).toBe(true);
 await act(async()=>{id('send')!.click();id('send')!.click();});
 expect(action.mock.calls.flat()).toEqual(['limitReached','send']);
 expect(getMobileVoiceOverlaySnapshot()?.closing).toBe(true);
 expect((id('cancel') as HTMLButtonElement).disabled).toBe(true);
 expect((id('edit') as HTMLButtonElement).disabled).toBe(true);
 expect((id('send') as HTMLButtonElement).disabled).toBe(true);
});
it('hardware handler callback and app background cancel/interruption without Send',async()=>{
 await raise(true);await advance(80);
 await act(async()=>{expect(state.back?.()).toBe(true);});expect(action.mock.calls.flat()).toEqual(['cancel']);
 expect(state.back).toBeNull();
 await raise(false);
 await act(async()=>state.background?.('background'));expect(action.mock.calls.flat()).toEqual(['cancel','interrupted']);
});

const hRect=(kind:'cancel'|'edit',height:number) => {
  const newer=id('panel')!==null; const old:Record<string,number[]>={cancel:[40,92,72,104],edit:[308,92,72,104]};
  const recent:Record<string,number[]>={cancel:[28,160,71,88],edit:[332,160,60,88]};
  const b=(newer?recent:old)[kind]; return [b[0],b[1]+height-360,b[2],b[3]];
};
const issueZones=(height:number)=>({cancel:hRect('cancel',height),edit:hRect('edit',height)});
const rootResize=async(height:number, width=state.dims.width, event=true)=>{
  state.dims={...state.dims,height,width};
  await act(async()=>root.render(<MobileVoiceOverlayHost/>));
  if(event){
    await act(async()=>state.rootLayout?.({nativeEvent:{layout:{x:0,y:0,width,height}}}));
  }
  await advance(32);
};
const pointInButtonCenter=(target:number[])=>({x:target[0]+target[2]/2,y:target[1]+25});
const startTall=async()=>{
 state.dims={width:420,height:690,scale:2,fontScale:2};
 await raise(false);state.zones=issueZones(690);
 await emitCurrentRoot();await transcript();await advance(32);
 expect(state.count).toBeGreaterThanOrEqual(2);
};
it.each(['cancel','edit'] as const)('updates %s after same-width Android split-window resize, when the target wrappers did not emit local layout',async(kind)=>{
 await startTall(); const before=state.count;
 state.zones=issueZones(360);await rootResize(360);
 const point=pointInButtonCenter(state.zones[kind]);
 await act(async()=>{pointer(point.x,point.y);});
 const observedZone=getMobileVoiceOverlaySnapshot()?.zone;
 await act(async()=>releaseMobileVoiceOverlayPointer('synthetic',point));
 expect({observedZone,actions:action.mock.calls.flat()}).toEqual({observedZone:kind,actions:[kind]});
 expect(state.count).toBeGreaterThan(before);
});
it('still measures for a width change, and releases an ordinary hold to Send in the center only once',async()=>{
 await startTall();
 state.zones=issueZones(360);
 const before=state.count; await rootResize(360,430,false);
 expect(state.count).toBeGreaterThan(before);
 await act(async()=>{releaseMobileVoiceOverlayPointer('synthetic',{x:215,y:344});releaseMobileVoiceOverlayPointer('synthetic',{x:215,y:344});});
 expect(action.mock.calls.flat()).toEqual(['send']);
});
it('trusts the latest measured resize, and ignores delayed older measurements for Cancel',async()=>{
 await startTall();
 state.measureDeferred=true;state.zones=issueZones(550);await rootResize(550);
 expect(state.pendingMeasures).toHaveLength(2);
 state.measureDeferred=false;state.zones=issueZones(360);await rootResize(360);
 const point=pointInButtonCenter(state.zones.cancel);
 await act(async()=>{for(const cb of state.pendingMeasures.splice(0))cb();});
 await act(async()=>releaseMobileVoiceOverlayPointer('synthetic',point));
 expect(action.mock.calls.flat()).toEqual(['cancel']);
});
it('ignores a measurement callback from a closed prior recording when re-opened',async()=>{
 state.dims={width:420,height:690,scale:2,fontScale:2};
 state.measureDeferred=true;await raise(false);
 state.zones=issueZones(690);await advance(32);expect(state.pendingMeasures).toHaveLength(2);
 await act(async()=>dismissMobileVoiceOverlay('synthetic'));
 state.dims={...state.dims,height:360};state.measureDeferred=false;
 await raise(false,180,'replacement');state.zones=issueZones(360);await advance(32);
 const point=pointInButtonCenter(state.zones.cancel);
 await act(async()=>{for(const cb of state.pendingMeasures.splice(0))cb();});
 await act(async()=>releaseMobileVoiceOverlayPointer('replacement',point));
 expect(action.mock.calls.flat()).toEqual(['cancel']);
});

it('re-measures after the keyboard-sized viewport expands at the same width',async()=>{
 state.dims={width:420,height:360,scale:2,fontScale:2};
 await raise(false);state.zones=issueZones(360);
 await emitCurrentRoot();await transcript();await advance(32);
 const before=state.count;state.zones=issueZones(690);
 await rootResize(690);
 const point=pointInButtonCenter(state.zones.edit);
 await act(async()=>releaseMobileVoiceOverlayPointer('synthetic',point));
 expect(action.mock.calls.flat()).toEqual(['edit']);
 expect(state.count).toBeGreaterThan(before);
});

const emitCurrentRoot=()=>act(async()=>state.rootLayout?.({nativeEvent:{layout:{x:0,y:0,width:state.dims.width,height:state.dims.height}}}));
const deferredResize=async(height=360)=>{
 state.measureDeferred=true;state.zones=issueZones(height);await rootResize(height);
 expect(state.pendingMeasures).toHaveLength(2);
};
const releaseAt=(point?:{x:number;y:number})=>act(async()=>releaseMobileVoiceOverlayPointer('synthetic',point));
const settleNext=async()=>{const cb=state.pendingMeasures.shift();expect(cb).toBeTypeOf('function');await act(async()=>cb?.());};
it('holds the app-level Cancel until both current native rectangles arrive, then selects Cancel once',async()=>{
 await startTall();await deferredResize();
 const point=pointInButtonCenter(state.zones.cancel);
 await releaseAt(point);await releaseAt({x:215,y:343});
 expect(action).not.toHaveBeenCalled();
 await settleNext();expect(action).not.toHaveBeenCalled();
 await settleNext();expect(action.mock.calls.flat()).toEqual(['cancel']);
 await advance(400);expect(action.mock.calls.flat()).toEqual(['cancel']);
});
it('still sends an intentional released Send after the paired resize measurement',async()=>{
 await startTall();await deferredResize();await releaseAt({x:215,y:343});
 expect(action).not.toHaveBeenCalled();
 await settleNext();expect(action).not.toHaveBeenCalled();
 await settleNext();expect(action.mock.calls.flat()).toEqual(['send']);
 await advance(400);expect(action.mock.calls.flat()).toEqual(['send']);
});
it('preserves the draft as Edit within 150ms when a resize never finishes measurement',async()=>{
 await startTall();await deferredResize();
 await releaseAt(pointInButtonCenter(state.zones.cancel));await settleNext();
 await advance(149);expect(action).not.toHaveBeenCalled();
 await advance(1);expect(action.mock.calls.flat()).toEqual(['edit']);
 await settleNext();await advance(500);expect(action.mock.calls.flat()).toEqual(['edit']);
});
it('uses the existing draft-edit action instead of guessing Send after another resize has moved a pending release point',async()=>{
 await startTall();await deferredResize();await releaseAt(pointInButtonCenter(state.zones.cancel));
 state.zones=issueZones(600);await rootResize(600);
 expect(action.mock.calls.flat()).toEqual(['edit']);
 await settleNext();await settleNext();await advance(500);expect(action.mock.calls.flat()).toEqual(['edit']);
});
it.each(['background','back','dismiss'] as const)('clears a pending release immediately on %s and never fires a stale timer',async(kind)=>{
 await startTall();await deferredResize();await releaseAt(pointInButtonCenter(state.zones.cancel));
 expect(action).not.toHaveBeenCalled();
 await act(async()=>{
   if(kind==='background')state.background?.('background');
   else if(kind==='back')state.back?.();
   else dismissMobileVoiceOverlay('synthetic');
 });
 const actions=kind==='background'?['interrupted']:kind==='back'?['cancel']:[];
 expect(action.mock.calls.flat()).toEqual(actions);
 await settleNext();await settleNext();await advance(500);expect(action.mock.calls.flat()).toEqual(actions);
 expect(getMobileVoiceOverlaySnapshot()).toBeNull();
 expect(vi.getTimerCount()).toBe(0);
});
it('preserves an ordinary fast release before any initial native measurement; explicit tap is also immediate',async()=>{
 await raise(false); await releaseAt({x:240,y:700});
 expect(action.mock.calls.flat()).toEqual(['send']);
 await act(async()=>dismissMobileVoiceOverlay('synthetic'));
 await raise(true); await act(async()=>id('cancel')!.click());
 expect(action.mock.calls.flat()).toEqual(['send','cancel']);
});
it('a hold recording limit cannot bypass an already pending Cancel deferral',async()=>{
 state.dims={width:420,height:690,scale:2,fontScale:2};await raise(false,1);
 state.zones=issueZones(690);await emitCurrentRoot();await transcript();await advance(32);
 await advance(840);await deferredResize();
 await releaseAt(pointInButtonCenter(state.zones.cancel));
 await advance(98);
 expect(action).not.toHaveBeenCalled();
 await settleNext();await settleNext();
 expect(action.mock.calls.flat()).toEqual(['cancel']);
});
it('does not inherit coordinate readiness or a deferred point across two openings with the same session id',async()=>{
 state.dims={width:420,height:690,scale:2,fontScale:2};state.measureDeferred=true;await raise(false);
 state.zones=issueZones(690);await emitCurrentRoot();await advance(32);
 const oldGeometry=getMobileVoiceOverlaySnapshot()!.geometryInstanceId;
 const stale=state.pendingMeasures.splice(0);expect(stale.length).toBeGreaterThanOrEqual(2);
 await act(async()=>dismissMobileVoiceOverlay('synthetic'));
 state.dims={...state.dims,height:360};state.measureDeferred=false;
 await raise(false);state.zones=issueZones(360);await emitCurrentRoot();await advance(32);
 const newGeometry=getMobileVoiceOverlaySnapshot()!.geometryInstanceId;
 expect(newGeometry).not.toBe(oldGeometry);
 await act(async()=>{for(const fn of stale)fn();});
 await releaseAt(pointInButtonCenter(state.zones.cancel));
 expect(action.mock.calls.flat()).toEqual(['cancel']);
});

it('does not auto-Send at the hold limit without a fresh pointer after a measured resize',async()=>{
 state.dims={width:420,height:690,scale:2,fontScale:2};await raise(false,1);
 state.zones=issueZones(690);await emitCurrentRoot();await transcript();await advance(32);
 await act(async()=>{pointer(215,666);});
 state.zones=issueZones(360);await rootResize(360);await advance(1000);
 expect(action.mock.calls.flat()).toEqual(['edit']);
});
it('does not treat a zero native rectangle as a paired result for a pending release',async()=>{
 await startTall();state.measureDeferred=true;state.zones=issueZones(360);state.zones.edit[2]=0;await rootResize(360);
 await releaseAt(pointInButtonCenter(state.zones.cancel));await settleNext();await settleNext();
 expect(action).not.toHaveBeenCalled();
 await advance(150);expect(action.mock.calls.flat()).toEqual(['edit']);
});

it('revokes outstanding coordinates on a post-initial zero root and never sends on release there',async()=>{
 await startTall();
 state.measureDeferred=true;
 await emitCurrentRoot();expect(state.pendingMeasures).toHaveLength(2);
 await rootResize(0);
 await releaseAt({x:215,y:40});expect(action).not.toHaveBeenCalled();
 await settleNext();await settleNext();expect(action).not.toHaveBeenCalled();
 state.measureDeferred=false;state.zones=issueZones(360);
 await rootResize(360);expect(action.mock.calls.flat()).toEqual(['edit']);
 await advance(500);expect(action.mock.calls.flat()).toEqual(['edit']);
});
it('blocks new child and window-width-triggered measurements while the recorded root is invalid',async()=>{
 await startTall();await rootResize(0);
 const count=state.count;
 await act(async()=>{state.wrapperLayouts.cancel?.();state.wrapperLayouts.edit?.();});
 await rootResize(0,421,false);
 expect(state.count).toBe(count);
 state.zones=issueZones(360);await rootResize(360,421);
 await releaseAt(pointInButtonCenter(state.zones.cancel));
 expect(action.mock.calls.flat()).toEqual(['cancel']);
});
it('bounds a release through repeated invalid root events and falls back once to Edit',async()=>{
 await startTall();await rootResize(0);
 await releaseAt({x:215,y:40});
 await rootResize(0);expect(action).not.toHaveBeenCalled();
 await advance(117);expect(action).not.toHaveBeenCalled();
 await advance(1);expect(action.mock.calls.flat()).toEqual(['edit']);
 await advance(500);expect(action.mock.calls.flat()).toEqual(['edit']);
});
it('an initial zero followed by a positive root is not treated as a resize and accepts a normal Cancel',async()=>{
 state.dims={width:420,height:0,scale:2,fontScale:2};
 await raise(false);await emitCurrentRoot();await advance(32);
 expect(state.count).toBe(0);
 state.zones=issueZones(360);await rootResize(360);
 await releaseAt(pointInButtonCenter(state.zones.cancel));
 expect(action.mock.calls.flat()).toEqual(['cancel']);
});
it('initial zero neither blocks an ordinary fast hold release nor changes explicitly tapped Cancel',async()=>{
 state.dims={width:420,height:0,scale:2,fontScale:2};
 await raise(false);await emitCurrentRoot();await releaseAt({x:215,y:700});
 expect(action.mock.calls.flat()).toEqual(['send']);
 await act(async()=>dismissMobileVoiceOverlay('synthetic'));
 await raise(true);await emitCurrentRoot();await act(async()=>id('cancel')!.click());
 expect(action.mock.calls.flat()).toEqual(['send','cancel']);
});

// Only recover pre-dispatch conditions. Never reacquire focus to relabel a
// post-dispatch sample as continuously foreground.
export async function requirePackageForeground({read,focus,save}){
 const samples=[];const valid=s=>s.native?.visible===true&&s.native?.focused===true&&s.native?.minimized===false&&s.domFocused===true;
 for(let attempt=0;attempt<3;attempt++){
  if(attempt)await focus();
  const sample=await read();samples.push(sample);
  if(valid(sample)){await save({confirmed:true,attempts:samples.length,samples});return sample.native;}
 }
 await save({confirmed:false,attempts:samples.length,samples});throw Error('foreground-before-dispatch');
}

export function packageForegroundFailure(ui){
 if(ui?.nativeAfterDom?.focused===false||ui?.nativeAfter?.focused===false)return 'native-focus-lost-after-dispatch';
 if(ui?.focusAtDom===false)return 'renderer-focus-lost-at-dom';
 if(ui?.visibleAtDom===false||ui?.inViewport===false)return 'marker-not-visible-in-viewport';
 return 'reply-evidence-incomplete';
}

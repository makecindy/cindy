// Functional evidence projection only. Never infer native truncation from unrelated prompt/tool descriptions.
import {createHash} from 'node:crypto';
export function observeD5Result(value,fixtureText,marker){
 const sha=v=>createHash('sha256').update(v).digest('hex'),strings=[];
 function walk(v,path,depth=0){
  if(typeof v==='string'){
   if(!v.includes(marker))return;
   const full=v.includes(fixtureText),externalized=/<persisted-output>[\s\S]*Output too large \(/.test(v),truncated=/^Warning: truncated output \(/.test(v)||/\d+ (?:chars|tokens) truncated/.test(v);
   strings.push({path,bytes:Buffer.byteLength(v),sha256:sha(v),fullFixtureVisible:full,markerVisible:true,
    explicitTruncationSignal:truncated,externalizedPreview:externalized,jsonDecodedDepth:depth});
   if(depth<4&&/^[\s]*[\[{]/.test(v)){
    try{const decoded=JSON.parse(v);if(decoded&&typeof decoded==='object')walk(decoded,path+'#json',depth+1);}catch{/* A native truncation warning is not reparsed or repaired. */}
   }
  }else if(v&&typeof v==='object')for(const [key,child] of Object.entries(v))walk(child,path+'.'+key,depth);
 }walk(value,'$');
 const fullFixtureVisible=strings.some(v=>v.fullFixtureVisible),markerVisible=strings.length>0,
  externalizedPreview=strings.some(v=>v.externalizedPreview),explicitTruncationSignal=strings.some(v=>v.explicitTruncationSignal);
 return {fullFixtureVisible,markerVisible,explicitTruncationSignal,externalizedPreview,
  visibility:fullFixtureVisible?'full-result-visible':externalizedPreview?'externalized-preview-visible':explicitTruncationSignal?'explicit-truncation-visible':markerVisible?'partial-marker-visible':'result-not-visible',strings};
}

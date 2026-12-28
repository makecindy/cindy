import { documentBlobScript, pdfRangeScript, usesPdfRanges, type DocumentPreviewData } from "./documentPreviewTransfer";
import {
  getCachedPdfRuntime,
  type MobilePdfRuntime,
} from "./webviewRuntimeAssets";

const EMPTY_PDF_RUNTIME: MobilePdfRuntime = {
  js: "",
  css: "",
  binaryAssets: {},
};

const scriptValue = (value: unknown) =>
  JSON.stringify(value).replace(/</g, "\\u003c");

const READABLE_STREAM_ASYNC_ITERATOR_POLYFILL =
  "if(typeof ReadableStream!=='undefined'&&typeof Symbol!=='undefined'&&Symbol.asyncIterator&&!ReadableStream.prototype[Symbol.asyncIterator]){const __cindyReadableStreamValues=function(options){const reader=this.getReader();return(async function*(){let finished=false;try{while(true){const{done,value}=await reader.read();if(done){finished=true;return;}yield value;}}finally{if(!finished&&!(options&&options.preventCancel)){try{await reader.cancel();}catch{}}reader.releaseLock();}})();};if(!ReadableStream.prototype.values){Object.defineProperty(ReadableStream.prototype,'values',{configurable:true,writable:true,value:__cindyReadableStreamValues});}Object.defineProperty(ReadableStream.prototype,Symbol.asyncIterator,{configurable:true,writable:true,value:ReadableStream.prototype.values});}";

export function buildPdfWebViewHtml(
  data: DocumentPreviewData,
  colors: { surface: string; textPrimary: string },
  runtime: MobilePdfRuntime = getCachedPdfRuntime() ?? EMPTY_PDF_RUNTIME,
): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data: blob:; worker-src blob:"><style>${runtime.css}
html,body{margin:0;background:${colors.surface};color:${colors.textPrimary}}#pages{padding:12px;box-sizing:border-box;touch-action:pan-x pan-y}.page{position:relative;margin:0 auto 12px;background:white;box-shadow:0 1px 3px #0002}.page canvas{display:block;width:100%;height:100%}.textLayer{position:absolute;inset:0;overflow:clip;line-height:1;opacity:1}.textLayer :is(span,br){color:transparent;position:absolute;white-space:pre;transform-origin:0 0;cursor:text}.textLayer ::selection{background:Highlight;color:transparent}.hit{background:Highlight!important}
</style></head><body><main id="pages"></main><script>${READABLE_STREAM_ASYNC_ITERATOR_POLYFILL}
${runtime.js.replace(/<\/script/gi, "<\\/script")}
const send=(value)=>window.ReactNativeWebView?.postMessage(JSON.stringify(value));
const decode=(value)=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const assets=${scriptValue(runtime.binaryAssets)};
class LocalBinaryDataFactory{async fetch({kind,filename}){const value=assets[kind]?.[filename];if(!value)throw new Error('Missing bundled PDF resource');return decode(value);}}
let pdf,task,passwordReply,zoom=1,current=1,generation=0,searchGeneration=0;
const MIN_ZOOM=1,MAX_ZOOM=5,DOUBLE_TAP_ZOOM=2.5;
const pages=document.getElementById('pages'), entries=[],visible=new Set();
function fittedWidth(ratio){return Math.min(Math.max(1,innerWidth-24),Math.max(1,innerHeight-24)/ratio);}
function status(){send({type:'status',page:current,pages:pdf?.numPages||0,zoom});}
async function paint(entry){
 if(entry.rendering||entry.rendered||!pdf)return;
 const epoch=generation,token={};entry.rendering=true;entry.token=token;
 const active=()=>epoch===generation&&entry.token===token&&visible.has(entry);
 try{
  const page=await pdf.getPage(entry.number);entry.page=page;if(!active())return;
  const natural=page.getViewport({scale:1});entry.ratio=natural.height/natural.width;const scale=fittedWidth(entry.ratio)/natural.width*zoom;
  const viewport=page.getViewport({scale});entry.element.style.width=viewport.width+'px';entry.element.style.height=viewport.height+'px';
  const ratio=Math.min(devicePixelRatio||1,2,Math.sqrt(4000000/(viewport.width*viewport.height)));
  const canvas=document.createElement('canvas');canvas.width=Math.ceil(viewport.width*ratio);canvas.height=Math.ceil(viewport.height*ratio);entry.canvas=canvas;entry.element.replaceChildren(canvas);
  const render=page.render({canvasContext:canvas.getContext('2d'),viewport,transform:[ratio,0,0,ratio,0,0],background:'rgb(255,255,255)'});entry.task=render;await render.promise;
  if(!active())return;
  const layer=document.createElement('div');layer.className='textLayer';layer.style.setProperty('--scale-factor',viewport.scale);layer.style.setProperty('--total-scale-factor',viewport.scale);entry.element.append(layer);
  const text=await page.getTextContent();if(!active())return;
  const textLayer=new pdfjsLib.TextLayer({textContentSource:text,container:layer,viewport});entry.task=textLayer;await textLayer.render();
  entry.rendered=active();
 }catch(error){if(active()&&error?.name!=='RenderingCancelledException')send({type:'error'});}
 finally{
  entry.rendering=false;entry.task=null;
  if(!active()){releasePage(entry);if(visible.has(entry))paint(entry);}
 }
}
function releasePage(entry){
 entry.token=null;entry.task?.cancel?.();
 if(entry.canvas){entry.canvas.width=0;entry.canvas.height=0;entry.canvas=null;}
 entry.element.replaceChildren();entry.rendered=false;
 if(!entry.rendering){entry.page?.cleanup?.();entry.page=null;}
}
const observer=new IntersectionObserver(changes=>{for(const change of changes){const entry=entries[Number(change.target.dataset.page)-1];if(!entry)continue;if(change.isIntersecting){visible.add(entry);paint(entry);}else{visible.delete(entry);releasePage(entry);}}},{rootMargin:'400px 0px'});
function redraw(){generation++;for(const entry of entries){releasePage(entry);entry.element.style.width=fittedWidth(entry.ratio)*zoom+'px';entry.element.style.height=fittedWidth(entry.ratio)*zoom*entry.ratio+'px';}for(const entry of visible)paint(entry);status();}
function pageForViewportY(y,includeBoundary=false){
 const end=entries.length;
 if(!end)return;
 const reaches=(index)=>{
  const bottom=entries[index].element.getBoundingClientRect().bottom;
  return includeBoundary?bottom>=y:bottom>y;
 };
 const hint=Number.isInteger(current)?Math.min(end-1,Math.max(0,current-1)):0;
 let lo,hi;
 if(reaches(hint)){
  if(!hint||!reaches(hint-1))return entries[hint];
  if(hint===1||!reaches(hint-2))return entries[hint-1];
  lo=0;hi=hint-2;
 }else{
  if(hint+1===end||reaches(hint+1))return entries[hint+1];
  lo=hint+2;hi=end;
 }
 while(lo<hi){
  const mid=lo+Math.floor((hi-lo)/2);
  if(reaches(mid))hi=mid;else lo=mid+1;
 }
 return entries[lo];
}
// 手机缩放只靠手势(不放放大 / 缩小 / 适应按钮):WebView 自带的捏合只会把已画好的
// canvas 拉大而发糊,这里接管双指与双击,松手后按新倍率重新绘制,手指下的内容停在原处。
function anchorAt(x,y){const entry=pageForViewportY(y,true)||entries[entries.length-1];if(!entry)return null;const r=entry.element.getBoundingClientRect();return {entry,x,y,rx:(x-r.left)/(r.width||1),ry:(y-r.top)/(r.height||1)};}
function zoomTo(next,anchor){next=Math.max(MIN_ZOOM,Math.min(MAX_ZOOM,next));if(Math.abs(next-zoom)<0.01)return;zoom=next;redraw();if(anchor){const r=anchor.entry.element.getBoundingClientRect();scrollBy(r.left+anchor.rx*r.width-anchor.x,r.top+anchor.ry*r.height-anchor.y);}}
let pinch=null,tap=null,lastTap=null;
const spread=(touches)=>Math.hypot(touches[0].clientX-touches[1].clientX,touches[0].clientY-touches[1].clientY);
addEventListener('touchstart',event=>{
 const touches=event.touches;
 if(touches.length===2&&pdf){
  const x=(touches[0].clientX+touches[1].clientX)/2,y=(touches[0].clientY+touches[1].clientY)/2;
  pinch={distance:spread(touches)||1,scale:1,x0:x,y0:y,anchor:anchorAt(x,y)};tap=null;
  pages.style.transformOrigin=(scrollX+x)+'px '+(scrollY+y)+'px';event.preventDefault();
 }else if(touches.length===1)tap={x:touches[0].clientX,y:touches[0].clientY};
},{passive:false});
addEventListener('touchmove',event=>{
 if(pinch&&event.touches.length===2){event.preventDefault();pinch.scale=Math.max(MIN_ZOOM/zoom,Math.min(MAX_ZOOM/zoom,spread(event.touches)/pinch.distance));const mx=(event.touches[0].clientX+event.touches[1].clientX)/2,my=(event.touches[0].clientY+event.touches[1].clientY)/2;pinch.dx=mx-pinch.x0;pinch.dy=my-pinch.y0;pinch.anchor&&(pinch.anchor.x=mx,pinch.anchor.y=my);pages.style.transform='translate('+(mx-pinch.x0)+'px,'+(my-pinch.y0)+'px) scale('+pinch.scale+')';return;}
 const touch=event.touches[0];if(tap&&touch&&Math.hypot(touch.clientX-tap.x,touch.clientY-tap.y)>10)tap=null;
},{passive:false});
addEventListener('touchend',event=>{
 if(pinch){if(event.touches.length<2){const done=pinch;pinch=null;pages.style.transform='';const before=zoom;zoomTo(zoom*done.scale,done.anchor);if(zoom===before&&(done.dx||done.dy))scrollBy(-done.dx,-done.dy);}return;}
 if(!tap||event.touches.length)return;
 const now=Date.now(),point=tap;tap=null;
 if(lastTap&&now-lastTap.at<300&&Math.hypot(point.x-lastTap.x,point.y-lastTap.y)<30){lastTap=null;event.preventDefault();zoomTo(zoom>MIN_ZOOM+0.01?MIN_ZOOM:DOUBLE_TAP_ZOOM,anchorAt(point.x,point.y));}
 else lastTap={...point,at:now};
},{passive:false});
addEventListener('touchcancel',()=>{if(pinch){pinch=null;pages.style.transform='';}tap=null;});
function go(page){current=Math.max(1,Math.min(pdf.numPages,page));entries[current-1]?.element.scrollIntoView();status();}
window.__cindyPdfCommand=async function(command){
 if(command.type==='password'){passwordReply?.(command.value);return;}
 if(!pdf)return;
 if(command.type==='page')go(command.value);
 if(command.type==='zoom')zoomTo(command.value,null);
 if(command.type==='find'){
  const epoch=++searchGeneration,query=String(command.value).toLocaleLowerCase();let matches=0,first=0;
  try{
   for(let number=1;query&&number<=pdf.numPages;number++){
    if(epoch!==searchGeneration)return;
    const page=await pdf.getPage(number);
    try{
     if(epoch!==searchGeneration)return;
     const text=(await page.getTextContent()).items.map(item=>item.str||'').join(' ');
     if(text.toLocaleLowerCase().includes(query)){matches++;if(!first)first=number;}
    }finally{if(!visible.has(entries[number-1]))page.cleanup?.();}
   }
   if(epoch!==searchGeneration)return;
   if(first)go(first);send({type:'search',matches});
  }catch{if(epoch===searchGeneration)send({type:'error'});}
 }
};
let scrollFrame;addEventListener('scroll',()=>{
 if(scrollFrame)return;
 scrollFrame=requestAnimationFrame(()=>{
  scrollFrame=0;
  const root=document.scrollingElement;
  const atEnd=root&&root.scrollTop>0&&root.scrollHeight-root.clientHeight-root.scrollTop<=1;
  const entry=atEnd?entries[entries.length-1]:pageForViewportY(24);
  if(entry&&current!==entry.number){current=entry.number;status();}
 });
},{passive:true});
addEventListener('resize',redraw);
function openPdf(input){
task=pdfjsLib.getDocument({...input,BinaryDataFactory:LocalBinaryDataFactory,useWorkerFetch:false,isEvalSupported:false,useWasm:false,isImageDecoderSupported:false,enableXfa:false,canvasMaxAreaInBytes:16000000});
task.onPassword=(update,reason)=>{passwordReply=update;send({type:'password',incorrect:reason===2});};
task.promise.then(async document=>{pdf=document;const first=await pdf.getPage(1),view=first.getViewport({scale:1}),ratio=view.height/view.width;for(let number=1;number<=pdf.numPages;number++){const element=documentOwner.createElement('section');element.className='page';element.dataset.page=number;element.style.width=fittedWidth(ratio)+'px';element.style.height=fittedWidth(ratio)*ratio+'px';const entry={number,element,ratio,rendering:false,rendered:false};entries.push(entry);pages.append(element);observer.observe(element);}status();}).catch(()=>send({type:'error'}));
}
const documentOwner=window.document;
${typeof data === "string"
    ? `openPdf({data:decode(${scriptValue(data)})});`
    : usesPdfRanges(data)
      ? `try{openPdf(${pdfRangeScript(data.size)});}catch{send({type:'error'});}`
      : `${documentBlobScript(data.size, 'application/pdf')}.then(blob=>blob.arrayBuffer()).then(buffer=>openPdf({data:new Uint8Array(buffer)})).catch(()=>send({type:'error'}));`}
addEventListener('pagehide',()=>{searchGeneration++;generation++;observer.disconnect();visible.clear();for(const entry of entries)releasePage(entry);task?.destroy();});
</script></body></html>`;
}

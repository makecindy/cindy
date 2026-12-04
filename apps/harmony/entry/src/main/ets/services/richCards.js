import { RichAnswerStream, RichInteractionMemory, RichSubmissionController, richResolvedValues,
  richAction, richSendText, richLabel, richOptions, richRange, richChart, richLinePlot, richVector, richMediaSource, richTableColumns, richTableRows, richDisplay, richSafeUrl,
  richOpenTarget, richRepeat, richRepeatScope, richCallPreview, richCallOptions, RichCallController,
  richMarkTools, richMarks, richMarksValue, richNextMarkId, richVisualStyle, buildMessageContentLayout,
  mobileMarkdownImageUrlForWorkdir, mobileMarkdownManagedImagePreviewUrl, parseAttachmentOssRef } from './protocol.generated';

export class TaskAnswerCards {
  constructor(storage, sender, canSend = () => true, media, caller, imageOrigin) {
    this.canSend = canSend;
    this.media = media;
    this.imageOrigin = imageOrigin;
    this.memory = new RichInteractionMemory(storage);
    this.submissions = new RichSubmissionController(this.memory);
    this.sender = sender;
    this.caller = caller;
    this.calls = new RichCallController(this.memory);
  }
  card(key) { return new AnswerCard(this,key); }
}

function answerImageFile(src, name, origin, key) {
  if (!origin || !src) return;
  let previewPath, path;
  if (/^https:\/\//i.test(src) || parseAttachmentOssRef(src)) {
    previewPath = path = src;
  } else if (!/^http:\/\//i.test(src)) {
    const {workdir, ssh, task} = origin;
    previewPath = mobileMarkdownManagedImagePreviewUrl(src, workdir, key, ssh, task);
    // Keep the scoped URL for both sizes. An outside file only has an explicit-open URL.
    path = previewPath || mobileMarkdownImageUrlForWorkdir(src, workdir, key, ssh, task);
  }
  if (path) return { name, path, previewPath: previewPath || undefined, image: true, mimeType: 'image/*' };
}

export function answerImageFrame(screenWidth, available, style) {
  const layout = buildMessageContentLayout({screenWidth});
  const column = Math.max(1, available);
  const requested = typeof style?.width === 'number' ? style.width : style?.width === 'auto' ? column :
    typeof style?.width === 'string' ? column * parseFloat(style.width) / 100 : layout.imagePreviewWidth;
  const width = Math.min(column, Math.max(1, requested));
  const natural = width * layout.imagePreviewHeight / layout.imagePreviewWidth;
  const height = Math.min(typeof style?.maxHeight === 'number' ? style.maxHeight : Infinity,
    Math.max(typeof style?.minHeight === 'number' ? style.minHeight : 0, typeof style?.height === 'number' ? style.height : natural));
  return {width, height: Math.max(1, height)};
}
const clean = value => String(value ?? '').replace(/[&<>"']/g, s => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'}[s]));
function vectorXml(node,palette) {
  const vector = richVector(node,palette);
  const xml = vector.shapes.map(s => {
    const attrs = Object.entries(s.props).map(([k,v]) => ' '+k.replace(/[A-Z]/g,c=>'-'+c.toLowerCase())+'="'+clean(v)+'"').join('');
    return '<'+s.type+attrs+'>'+clean(s.text)+'</'+s.type+'>';
  }).join('');
  return { svg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="'+vector.viewBox+'">'+xml+'</svg>', aspect:Number(vector.viewBox.split(' ')[2])/Number(vector.viewBox.split(' ')[3]) };
}
function chartXml(node,values,palette) {
  const data = richChart(node,values);
  if (!data.length) return {};
  const plot = richLinePlot(data,320,node.props);
  const shapes = [];
  const line = (x1,y1,x2,y2,color) => shapes.push({type:'line',x1,y1,x2,y2,stroke:color});
  const label = (x,y,text,anchor='middle') => shapes.push({type:'text',x,y,text,fill:'secondary',fontSize:11,textAnchor:anchor});
  for (const t of plot.ticks) {
    if (node.props.showGrid !== false) line(plot.left,t.y,320-plot.right,t.y,'tertiary');
    label(plot.left-4,t.y+3,t.label,'end');
  }
  const tone = node.props.color || 'primary';
  if (node.props.variant === 'line') {
    shapes.push({type:'polyline',points:plot.points.map(p=>p.x+','+p.y).join(' '),fill:'none',stroke:tone,strokeWidth:2});
    if (node.props.showPoints !== false) for (const p of plot.points) shapes.push({type:'circle',cx:p.x,cy:p.y,r:2,fill:tone});
  } else {
    const w = Math.max(1,(320-plot.left-plot.right)/data.length*.62);
    const zero = plot.max <= 0 ? plot.ticks.at(-1).y : plot.min >= 0 ? plot.ticks[0].y :
      plot.ticks[0].y+(plot.ticks.at(-1).y-plot.ticks[0].y)*(-plot.min)/(plot.max-plot.min);
    for (const [i,p] of plot.points.entries()) shapes.push({type:'rect',x:p.x-w/2,y:Math.min(p.y,zero),width:w,height:Math.max(1,Math.abs(zero-p.y)),fill:node.props.colors?.[i]||tone});
  }
  if (plot.showValues) for (const p of plot.points) label(p.x,p.y-5,String(p.value));
  for (const t of plot.labels) label(t.x,plot.labelY,t.label);
  return vectorXml({props:{viewBox:[0,0,320,plot.height],shapes}},palette);
}
export class AnswerCard {
  constructor(scope,key) { this.scope=scope; this.key=key; this.stream=new RichAnswerStream(); }
  media(src,kind,visible,cancel) { return this.scope.media(src,kind,visible,cancel); }
  async load() { await this.scope.memory.load(); }
  update(source,complete,palette) {
    this.document=this.stream.update(source,complete);
    this.complete=complete && !this.document.issues;
    this.values=richResolvedValues(this.document,this.scope.memory.get(this.key));
    const items = new Map();
    this.controls = new Map();
    let expanded = 0;
    const nodeOf = (nodeId, values, path = '') => {
      if (++expanded > 2000) return [];
      const n = this.document.nodes.get(nodeId), id = nodeId + path;
      const p = n.props, bind = typeof p.bind === 'string' ? p.bind : nodeId, v = values[bind];
      const text = richLabel(n, values);
      const repeat = n.kind === 'repeat' ? richRepeat(n, values) : undefined;
      const children = repeat ? repeat.items.flatMap((row, i) => {
        const scope = richRepeatScope(values, repeat.as, row, i, repeat.items.length);
        return n.children.flatMap(child => nodeOf(child, scope, path + '#' + i));
      }) : n.children.flatMap(child => nodeOf(child, values, path));
      this.controls.set(id,{ n, values, bind });
      const button = n.kind === 'button' || n.kind === 'form';
      const opening = button && Object.prototype.hasOwnProperty.call(p,'open');
      const url = opening ? richOpenTarget(n, values) : undefined;
      const calling = button && !opening && Object.prototype.hasOwnProperty.call(p,'call');
      const request = calling ? richCallPreview(n,values).request : undefined;
      const callState = request && this.scope.calls.state(this.key+':call:'+id,request);
      const shouldSend = button && !opening && !calling && Object.prototype.hasOwnProperty.call(p,'send');
      const sendText = shouldSend ? richSendText(n,values) : undefined;
      const status = calling ? callState?.status : shouldSend ? this.scope.submissions.status(this.key+':sent:'+id,sendText) : '';
      let table;
      if (n.kind === 'table') {
        const cols = richTableColumns(n);
        table = richTableRows(n,values).map((row,i) => cols.map(col => ({key:col.key, label:col.label,
          value:richDisplay(row?.[col.key]), url:col.link ? richSafeUrl(row?.[col.link]) : undefined,
          input:typeof p.bind === 'string' && col.value === undefined ? col.input : undefined, options:col.options || []})));
      }
      const media = ['image','video','audio','annotate'].includes(n.kind) ? richMediaSource(n,values) : undefined;
      const label = String(n.kind === 'image' ? p.alt || p.label || '' : p.label ?? p.alt ?? '');
      const item = { id,kind:n.kind,label,text,role:p.style?.color||'',children,
        columns:Math.min(4,Math.max(1,Number(p.mobileColumns)||1)), options:richOptions(n),
        value:v===undefined?'':String(v), checked:v===true, range:n.kind==='range'?richRange(n,v):undefined,
        tab:n.kind==='tabs' && !n.children.includes(v)?n.children[0]:v, caption:String(p.caption||''),
        media, ...(n.kind === 'image' && media ? {
          imageFile: answerImageFile(media, label, this.scope.imageOrigin?.(), this.key + ':' + id),
          imageStyle: richVisualStyle(n),
        } : {}),
        table, editableTable: n.kind === 'table' && typeof p.bind === 'string', addLabel: typeof p.addLabel === 'string' ? p.addLabel : '', url, calling, error:callState?.error || callState?.errorCode,
        tools:n.kind==='annotate'?richMarkTools(n):undefined, marks:n.kind==='annotate'?richMarks(v):undefined,
        icon:p.name,send:shouldSend,sendText,status,enabled: opening ? !!url : calling ? !!request && !!this.scope.caller && this.complete && this.scope.canSend() && status !== 'calling' && !(richCallOptions(n).once && status === 'done') : !shouldSend||(this.complete && this.scope.canSend() && !!sendText && !['sending','sent'].includes(status)),
        ...(n.kind==='svg'?vectorXml(n,palette):n.kind==='chart'?chartXml(n,values,palette):{})
      };
      items.set(id, item);
      return item;
    };
    const roots = this.document.roots.flatMap(id => nodeOf(id,this.values));
    return { issue:this.document.issues>0, roots, items };
  }
  set(id,value) {
    const control = this.controls?.get(id);
    if (!control) return;
    const {n,bind,values}=control;
    const patch=['input','range','check','select','tabs','details'].includes(n.kind) ? {[bind]:value} : richAction(n,values);
    this.scope.memory.set(this.key,patch);
  }
  resizeTable(id, index) {
    const control = this.controls?.get(id);
    if (control?.n.kind !== 'table' || typeof control.n.props.bind !== 'string') return;
    const columns = richTableColumns(control.n);
    const computed = new Set(columns.filter(col => col.value !== undefined).map(col => col.key));
    const rows = richTableRows(control.n, control.values).map(row =>
      Object.fromEntries(Object.entries(row).filter(([key]) => !computed.has(key))));
    if (index === undefined && rows.length < 200) rows.push({});
    else if (Number.isInteger(index) && index >= 0 && index < rows.length) rows.splice(index, 1);
    else return;
    this.scope.memory.set(this.key, { [control.bind]: rows });
  }
  editCell(id, index, key, value) {
    const c=this.controls?.get(id);
    if (c?.n.kind !== 'table' || typeof c.n.props.bind !== 'string') return;
    const cols=richTableColumns(c.n);
    const col=cols.find(k=>k.key===key && k.input && k.value===undefined);
    if (!col || (col.input==='select' && !col.options?.some(o=>o.value===value))) return;
    const rows=richTableRows(c.n,c.values);
    if (!rows[index]) return;
    const cells=rows.map(r=>Object.fromEntries(Object.entries(r).filter(([k])=>!cols.some(computed=>computed.key===k && computed.value!==undefined))));
    cells[index][key]=col.input==='number' && value!=='' && Number.isFinite(Number(value)) ? Number(value) : String(value).slice(0,1024);
    this.scope.memory.set(this.key,{[c.bind]:cells});
  }
  mark(id,type,points,note,remove) {
    const c=this.controls?.get(id);
    if(c?.n.kind!=='annotate') return;
    let marks=richMarks(c.values[c.bind]);
    if(remove) marks=marks.filter(m=>m.id!==remove);
    else if(points.length && marks.length<50 && richMarkTools(c.n).includes(type)) {
      const [x,y]=points[0], [x2,y2]=points.at(-1);
      const mark={id:richNextMarkId(marks),type,x,y,note};
      if(type==='box') Object.assign(mark,{x:Math.min(x,x2),y:Math.min(y,y2),w:Math.abs(x2-x),h:Math.abs(y2-y)});
      if(type==='arrow') Object.assign(mark,{x2,y2});
      if(type==='brush') mark.points=points;
      marks.push(mark);
    }
    this.scope.memory.set(this.key,{[c.bind]:richMarksValue(richMarks(marks))});
  }
  async send(id) {
    const c = this.controls?.get(id);
    if (!c || !this.complete || !this.scope.canSend()) return;
    if (Object.prototype.hasOwnProperty.call(c.n.props,'call')) {
      const request=richCallPreview(c.n,c.values).request;
      if(request && this.scope.caller) await this.scope.calls.call(this.key+':call:'+id,
        {stateKey:this.key,...richCallOptions(c.n)},request,this.scope.caller);
      return;
    }
    const text=richSendText(c.n,c.values);
    if (text) await this.scope.submissions.submit(this.key+':sent:'+id,text,this.scope.sender);
  }
}

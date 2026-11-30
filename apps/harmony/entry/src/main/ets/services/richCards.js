import { RichAnswerStream, RichInteractionMemory, RichSubmissionController, richResolvedValues,
  richAction, richSendText, richLabel, richOptions, richRange, richChart, richLinePlot, richVector, richMediaSource } from './protocol.generated';

export class TaskAnswerCards {
  constructor(storage, sender, canSend = () => true, media) {
    this.canSend = canSend;
    this.media = media;
    this.memory = new RichInteractionMemory(storage);
    this.submissions = new RichSubmissionController(this.memory);
    this.sender = sender;
  }
  card(key) { return new AnswerCard(this,key); }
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
    const nodeOf=id=>{
      const n=this.document.nodes.get(id);
      const p=n.props, bind=typeof p.bind==='string'?p.bind:id, v=this.values[bind];
      const text=richLabel(n,this.values);
      const children=n.children.map(nodeOf);
      const shouldSend=(n.kind==='button'||n.kind==='form') && Object.prototype.hasOwnProperty.call(p,'send');
      const sendText=shouldSend?richSendText(n,this.values):undefined;
      const status=shouldSend?this.scope.submissions.status(this.key+':sent:'+id,sendText):'';
      const item = { id,kind:n.kind,label:String(p.label??p.alt??''),text,role:p.style?.color||'',children,
        columns:Math.min(4,Math.max(1,Number(p.mobileColumns)||1)), options:richOptions(n),
        value:v===undefined?'':String(v), checked:v===true, range:n.kind==='range'?richRange(n,v):undefined,
        tab:n.kind==='tabs' && !n.children.includes(v)?n.children[0]:v, caption:String(p.caption||''),
        media:['image','video','audio'].includes(n.kind)?richMediaSource(n):undefined,
        icon:p.name,send:shouldSend,sendText,status,enabled:!shouldSend||(this.complete && this.scope.canSend() && !!sendText && !['sending','sent'].includes(status)),
        ...(n.kind==='svg'?vectorXml(n,palette):n.kind==='chart'?chartXml(n,this.values,palette):{})
      };
      items.set(id, item);
      return item;
    };
    const roots = this.document.roots.map(nodeOf);
    return { issue:this.document.issues>0, roots, items };
  }
  set(id,value) {
    const node=this.document?.nodes.get(id);
    if (!node) return;
    const bind=typeof node.props.bind==='string'?node.props.bind:id;
    const patch=['input','range','check','select','tabs','details'].includes(node.kind) ? {[bind]:value} : richAction(node,this.values);
    this.scope.memory.set(this.key,patch);
  }
  async send(id) {
    const n=this.document?.nodes.get(id);
    const text=n && richSendText(n,this.values);
    if (text && this.complete) await this.scope.submissions.submit(this.key+':sent:'+id,text,this.scope.sender);
  }
}

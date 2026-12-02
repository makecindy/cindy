import {PreviewAsset} from '../services/workspace';
import {AnswerCard,CardItem,AnswerMark} from '../services/richCards';
@Component
export struct AnswerMedia {
  @Prop @Watch('sourceChanged') node:CardItem;
  card?:AnswerCard;
  changed:()=>void=()=>{};
  @State private ratio:number=1.5;
  @State private tool:string='';
  private points:number[][]=[];
  private canvas:CanvasRenderingContext2D=new CanvasRenderingContext2D(new RenderingContextSettings(true));
  private draw():void {
    const c=this.canvas,w=c.width,h=c.height;
    if(!w || !h) return;
    c.clearRect(0,0,w,h);
    c.strokeStyle='#e34a36';c.fillStyle='#e34a36';c.lineWidth=3;
    for(const m of this.node.marks || []) {
      const x=m.x*w,y=m.y*h;
      if(m.type==='box') c.strokeRect(x,y,(m.w||0)*w,(m.h||0)*h);
      else if(m.type==='point'){c.beginPath();c.arc(x,y,5,0,Math.PI*2);c.fill();}
      else {
        c.beginPath();c.moveTo(x,y);
        if(m.type==='arrow'){
          const ex=(m.x2??m.x)*w,ey=(m.y2??m.y)*h,a=Math.atan2(ey-y,ex-x);
          c.lineTo(ex,ey);c.lineTo(ex-9*Math.cos(a-.5),ey-9*Math.sin(a-.5));
          c.moveTo(ex,ey);c.lineTo(ex-9*Math.cos(a+.5),ey-9*Math.sin(a+.5));
        } else for(const pt of m.points || []) c.lineTo(pt[0]*w,pt[1]*h);
        c.stroke();
      }
      c.fillText(m.id,x+6,y+12);
    }
  }
  private title(tool:string):Resource {
    switch(tool){
      case 'box':return $r('app.string.answer_mark_box');
      case 'brush':return $r('app.string.answer_mark_brush');
      case 'arrow':return $r('app.string.answer_mark_arrow');
      default:return $r('app.string.answer_mark_point');
    }
  }
  private touch(e:TouchEvent):void {
    const p=e.changedTouches[0] || e.touches[0], w=this.canvas.width,h=this.canvas.height;
    if(e.type===TouchType.Cancel){this.points=[];this.draw();return;}
    if(!p || !w || !h) return;
    const coord=[Math.max(0,Math.min(1,p.x/w)),Math.max(0,Math.min(1,p.y/h))];
    if(e.type===TouchType.Down) this.points=[coord];
    else if(this.points.length && e.type===TouchType.Move && this.points.length<399) this.points.push(coord);
    else if(this.points.length && e.type===TouchType.Up){
      this.points.push(coord);this.card?.mark(this.node.id,this.tool||this.node.tools?.[0]||'point',this.points,'','');this.points=[];this.changed();
    }
  }
  @State private url:string='';
  @State private failed:boolean=false;
  private active:boolean=false;
  private generation:number=0;
  private current:string='';
  private sourceChanged():void { if (this.current!==this.node.kind+'|'+this.node.media) this.reload(); else if(this.node.kind==='annotate') this.draw(); }
  private asset?:PreviewAsset;
  private cancel?:()=>void;
  private release():void {
    this.generation++; this.cancel?.();this.cancel=undefined;
    this.asset?.dispose?.();this.asset=undefined;this.url='';this.failed=false;
  }
  aboutToDisappear():void { this.active=false;this.release(); }
  private async reload():Promise<void> {
    this.release();
    this.current=this.node.kind+'|'+this.node.media;
    if (!this.active || !this.node.media || !this.card) return;
    const revision=this.generation;
    try {
      const valid=():boolean=>this.active && revision===this.generation;
      const a=await this.card.media(this.node.media,this.node.kind==='annotate'?'image':this.node.kind,valid,(fn:()=>void)=>{if(valid()) this.cancel=fn; else fn();});
      if(!valid()){await a.dispose?.();return;}
      this.asset=a;this.url=a.url;
    } catch { if(this.active && this.generation===revision) this.failed=true; }
  }
  build(){
    Column(){
      if(this.url && this.node.kind==='annotate'){
        Stack(){
          Image(this.url).width('100%').height('100%').objectFit(ImageFit.Contain).accessibilityText(this.node.label)
            .onComplete(e=>{if(e && e.width>0 && e.height>0) this.ratio=e.width/e.height;})
          Canvas(this.canvas).width('100%').height('100%').onReady(()=>this.draw()).onAreaChange(()=>this.draw()).onTouch((e:TouchEvent)=>this.touch(e))
        }.width('100%').aspectRatio(this.ratio)
        Flex({wrap:FlexWrap.Wrap}){
          ForEach(this.node.tools || [],(tool:string)=>{
            Button(this.title(tool)).fontSize(13).fontColor((this.tool||this.node.tools?.[0])===tool?$r('app.color.on_action'):$r('app.color.ink'))
              .backgroundColor((this.tool||this.node.tools?.[0])===tool?$r('app.color.action'):$r('app.color.chip')).onClick(()=>{this.tool=tool;})
          })
          if(this.node.marks?.length){
            Button($r('app.string.answer_mark_undo')).onClick(()=>{
              const marks:AnswerMark[]=this.node.marks || [];
              if(marks.length){this.card?.mark(this.node.id,'',[],'',marks[marks.length-1].id);this.changed();}
            })
          }
        }
      } else if(this.url && this.node.kind==='image'){Image(this.url).width('100%').height(170).objectFit(ImageFit.Contain).accessibilityText(this.node.label)}
      else if(this.url){Video({src:this.url}).width('100%').height(this.node.kind==='audio'?54:180).controls(true).autoPlay(false)}
      else if(this.failed){Button($r('app.string.attachment_retry')).onClick(()=>this.reload())}
      else{LoadingProgress().width(20).height(20)}
      if(this.node.caption){Text(this.node.caption).fontColor($r('app.color.muted'))}
    }.width('100%').onVisibleAreaChange([0.0],(visible:boolean,_ratio:number)=>{
      if(this.active === visible) return; this.active=visible;if(visible) this.reload(); else this.release();
    })
  }
}

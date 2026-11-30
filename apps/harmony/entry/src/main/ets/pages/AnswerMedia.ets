import {PreviewAsset} from '../services/workspace';
import {AnswerCard,CardItem} from '../services/richCards';
@Component
export struct AnswerMedia {
  @Prop @Watch('sourceChanged') node:CardItem;
  card?:AnswerCard;
  @State private url:string='';
  @State private failed:boolean=false;
  private active:boolean=false;
  private generation:number=0;
  private current:string='';
  private sourceChanged():void { if (this.current!==this.node.kind+'|'+this.node.media) this.reload(); }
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
      const a=await this.card.media(this.node.media,this.node.kind,valid,(fn:()=>void)=>{if(valid()) this.cancel=fn; else fn();});
      if(!valid()){await a.dispose?.();return;}
      this.asset=a;this.url=a.url;
    } catch { if(this.active && this.generation===revision) this.failed=true; }
  }
  build(){
    Column(){
      if(this.url && this.node.kind==='image'){Image(this.url).width('100%').height(170).objectFit(ImageFit.Contain).accessibilityText(this.node.label)}
      else if(this.url){Video({src:this.url}).width('100%').height(this.node.kind==='audio'?54:180).controls(true).autoPlay(false)}
      else if(this.failed){Button($r('app.string.attachment_retry')).onClick(()=>this.reload())}
      else{LoadingProgress().width(20).height(20)}
      if(this.node.caption){Text(this.node.caption).fontColor($r('app.color.muted'))}
    }.width('100%').onVisibleAreaChange([0.0],(visible:boolean,_ratio:number)=>{
      if(this.active === visible) return; this.active=visible;if(visible) this.reload(); else this.release();
    })
  }
}

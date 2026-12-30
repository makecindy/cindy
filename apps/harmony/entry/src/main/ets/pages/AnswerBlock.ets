import util from '@ohos.util';
import { AnswerCard, AnswerView, RichCell, CardItem, CardPalette, TaskAnswerCards, RichChoice, AnswerImageActions } from '../services/richCards';
import { MessageSpan, messageSpans } from '../services/taskModel';
import { AnswerMedia } from './AnswerMedia';
import { AnswerImage } from './AnswerImage';
import { AnswerFormula } from './AnswerFormula';

@Component
export struct AnswerBlock {
  @StorageProp('colorBlindFriendly') @Watch('refresh') private colorBlind: boolean = false;
  cards?: TaskAnswerCards;
  images?: AnswerImageActions;
  @Prop @Watch('refresh') linked: boolean = false;
  @Prop identity: string = '';
  @Prop @Watch('refresh') source: string = '';
  @Prop @Watch('refresh') complete: boolean = false;
  @StorageProp('displayMode') @Watch('refresh') appearance: string = 'system';
  openLink: (url:string) => void = () => {};
  @State private view: AnswerView = {roots:[],issue:false,items:new Map()};
  @Provide('richAnswerItems') private items: Map<string, CardItem> = new Map();
  @State private ink: string = '';
  private card?: AnswerCard;
  private mounted: boolean = false;
  private color(res:Resource):string {
    const color = this.getUIContext().getHostContext()!.resourceManager.getColorSync(res.id);
    return '#' + (color & 0xffffff).toString(16).padStart(6,'0');
  }
  private refresh():void {
    if (!this.card) return;
    const palette:CardPalette = {primary:this.color($r('app.color.ink')),secondary:this.color($r('app.color.muted')),
      tertiary:this.color($r('app.color.faint')),warning:this.color($r('app.color.warning')),success:this.color((this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_done'))),
      danger:this.color($r('app.color.danger')),border:this.color($r('app.color.line'))};
    this.ink=palette.primary;
    this.view=this.card.update(this.source,this.complete,palette);
    this.items=this.view.items;
  }
  aboutToAppear():void {
    this.mounted=true; this.card=this.cards?.card(this.identity);
    this.refresh(); this.card?.load().then(() => { if (this.mounted) this.refresh(); });
  }
  aboutToDisappear():void { this.mounted=false; }
  private change(id:string,value:string|number|boolean):void { this.card?.set(id,value); this.refresh(); }
  private async send(id:string):Promise<void> { const done=this.card?.send(id); this.refresh(); await done; if (this.mounted) this.refresh(); }
  build() {
    Column({space:6}) {
      ForEach(this.view.roots,(node:CardItem) => {
        AnswerItem({ initial:node, card:this.card,ink:this.ink,openLink:this.openLink,images:this.images,linked:this.linked,
          change:(id:string,v:string|number|boolean)=>this.change(id,v),send:(id:string)=>this.send(id) })
      },(n:CardItem)=>n.id)
      if (this.view.issue) { Text($r('app.string.answer_incomplete')).fontSize(12).fontColor($r('app.color.muted')) }
    }.id('message-answer-card').width('100%').alignItems(HorizontalAlign.Start)
  }
}

@Component
struct AnswerItem {
  @Prop initial: CardItem;
  images?: AnswerImageActions;
  @Prop linked: boolean = false;
  @Consume('richAnswerItems') private items: Map<string, CardItem>;
  card?: AnswerCard;
  @Prop ink: string = '';
  change: (id:string,v:string|number|boolean)=>void = ()=>{};
  send: (id:string)=>void = ()=>{};
  openLink: (url:string)=>void = ()=>{};
  build() {
    AnswerNode({node:this.items.get(this.initial.id) || this.initial, card:this.card, ink:this.ink,images:this.images,linked:this.linked,
      change:this.change, send:this.send, openLink:this.openLink})
  }
}

@Component
struct AnswerNode {
  @StorageProp('colorBlindFriendly') private colorBlind: boolean = false;
  images?: AnswerImageActions;
  @Prop linked: boolean = false;
  @Prop node: CardItem;
  card?:AnswerCard;
  @Prop ink:string = '';
  @StorageProp('messageTypeScale') private textScale:number = 1;
  change:(id:string,v:string|number|boolean)=>void = ()=>{};
  send:(id:string)=>void = ()=>{};
  openLink:(url:string)=>void = ()=>{};
  private vector(xml:string):string {
    return 'data:image/svg+xml;base64,' + new util.Base64Helper().encodeToStringSync(new util.TextEncoder().encodeInto(xml));
  }
  private role():Resource {
    if (this.node.role==='secondary') return $r('app.color.muted');
    if (this.node.role==='tertiary') return $r('app.color.faint');
    if (this.node.role==='danger') return $r('app.color.danger');
    if (this.node.role==='success') return (this.colorBlind ? $r('app.color.accessible_done') : $r('app.color.status_done'));
    if (this.node.role==='warning') return $r('app.color.warning');
    return $r('app.color.ink');
  }
  private icon():Resource {
    switch (this.node.icon) {
      case 'users': return $r('sys.symbol.person_2');
      case 'folder': return $r('sys.symbol.folder');
      case 'check': return $r('sys.symbol.checkmark');
      case 'clock': return $r('sys.symbol.clock');
      case 'image': return $r('sys.symbol.picture');
      case 'mail': return $r('sys.symbol.envelope');
      case 'calendar': return $r('sys.symbol.calendar');
      case 'star': return $r('sys.symbol.star');
      case 'chart': return $r('sys.symbol.histogram');
      case 'location': return $r('sys.symbol.location_up');
      case 'coffee': return $r('sys.symbol.cup');
      default: return $r('sys.symbol.info_circle');
    }
  }
  @Builder child(node:CardItem) {
    AnswerItem({initial:node,card:this.card,ink:this.ink,openLink:this.openLink,images:this.images,linked:this.linked,change:this.change,send:this.send})
  }
  @Builder childrenList() {
    ForEach(this.node.children,(child:CardItem)=>{ this.child(child) },(n:CardItem)=>n.id)
  }
  private cell(i: number, j: number): RichCell {
    return this.node.table?.[i]?.[j] || { key:'', label:'', value:'', options:[] };
  }
  @Builder tableCell(i: number, j: number) {
    Row({space:8}) {
      Text(this.cell(i,j).label).fontSize(13*this.textScale).fontColor($r('app.color.muted')).layoutWeight(1)
      if (this.cell(i,j).input==='select') {
        Select(this.cell(i,j).options.map((o:RichChoice):SelectOption=>({value:o.label})))
          .value(this.cell(i,j).options.find((o:RichChoice)=>o.value===this.cell(i,j).value)?.label || this.cell(i,j).value)
          .onSelect((index:number)=>{const c=this.cell(i,j); if(c.options[index]) this.updateCell(i,c,c.options[index].value);})
      } else if (this.cell(i,j).input) {
        TextInput({text:this.cell(i,j).value, placeholder:this.cell(i,j).input==='date'?'YYYY-MM-DD':''})
          .accessibilityText(this.cell(i,j).label).layoutWeight(2).maxLength(1024)
          .onChange((v:string)=>{const c=this.cell(i,j); if(c.value!==v) this.updateCell(i,c,v);})
      } else {
        Text(this.cell(i,j).value || this.cell(i,j).url || '').fontSize(15*this.textScale).fontColor(this.role()).layoutWeight(2)
          .copyOption(CopyOptions.InApp).onClick(()=>{const url=this.cell(i,j).url; if(url) this.openLink(url);})
      }
    }.width('100%')
  }
  private updateCell(index:number,cell:RichCell,value:string):void {
    this.card?.editCell(this.node.id,index,cell.key,value); this.change('',true);
  }
  @Builder action() {
    if (this.node.sendText) { Text(this.node.sendText).fontSize(14*this.textScale).fontColor($r('app.color.muted')).copyOption(CopyOptions.InApp) }
    Button(this.node.status==='sent' ? $r('app.string.answer_sent') : this.node.label || this.node.text || $r('app.string.send'))
      .enabled(this.node.enabled).onClick(()=>{ if(this.node.url) this.openLink(this.node.url); else if(this.node.send || this.node.calling) this.send(this.node.id); else this.change(this.node.id,true); })
    if (this.node.status==='failed' || this.node.error) { Text($r('app.string.operation_failed')).fontSize(12).fontColor($r('app.color.danger')) }
  }
  build() {
    Column({space:5}) {
      if (['stack','group','repeat'].includes(this.node.kind)) { this.childrenList() }
      else if (this.node.kind==='row' || this.node.kind==='grid') {
        GridRow({columns:this.node.columns,gutter:6}) {
          ForEach(this.node.children,(child:CardItem)=>{ GridCol(){ this.child(child) } },(n:CardItem)=>n.id)
        }
      } else if (this.node.kind==='divider') { Divider() }
      else if (this.node.kind==='details') {
        Button((this.node.checked?'▾  ':'▸  ')+this.node.label).fontColor(this.role()).backgroundColor(Color.Transparent)
          .onClick(()=>this.change(this.node.id,!this.node.checked))
        if (this.node.checked) { this.childrenList() }
      } else if (this.node.kind==='tabs') {
        Scroll() { Row({space:4}) {
          ForEach(this.node.children,(child:CardItem)=>{
            Button(this.node.children.find((n: CardItem) => n.id === child.id)?.label || child.id).fontSize(13).backgroundColor(this.node.tab===child.id ? $r('app.color.action'):$r('app.color.chip'))
              .fontColor(this.node.tab===child.id?$r('app.color.on_action'):$r('app.color.ink')).onClick(()=>this.change(this.node.id,child.id))
          },(n:CardItem)=>n.id)
        } }.scrollable(ScrollDirection.Horizontal)
        ForEach(this.node.children.filter((n:CardItem)=>n.id===this.node.tab),(child:CardItem)=>{this.child(child)},(n:CardItem)=>n.id)
      } else if (this.node.kind==='table') {
        if (this.node.label) { Text(this.node.label).fontColor(this.role()).fontWeight(FontWeight.Medium) }
        ForEach((this.node.table || []).map((_: RichCell[], i: number) => i), (i: number) => {
          Column({space:4}) {
            ForEach((this.node.table?.[i] || []).map((_: RichCell, j: number) => j), (j: number) => {
              this.tableCell(i, j)
            }, (j: number) => String(j))
            if (this.node.editableTable) {
              Button($r('app.string.answer_remove_row')).onClick(() => { this.card?.resizeTable(this.node.id,i); this.change('',true); })
            }
          }.padding(10).backgroundColor($r('app.color.chip')).borderRadius(8)
        }, (i: number) => String(i))
        if (this.node.editableTable && (this.node.table?.length || 0) < 200) {
          Button(this.node.addLabel || $r('app.string.answer_add_row')).onClick(() => { this.card?.resizeTable(this.node.id); this.change('',true); })
        }
      } else if (this.node.kind==='form' || this.node.kind==='button') {
        this.childrenList()
        this.action()
      } else if (this.node.kind==='range' && this.node.range) {
        Text(this.node.label+'  '+this.node.value).fontColor(this.role())
        Slider({min:this.node.range.min,max:this.node.range.max,step:this.node.range.step,value:this.node.range.value})
          .onChange((v:number)=>{ if (v !== this.node.range?.value) this.change(this.node.id,v); })
      } else if (this.node.kind==='check') {
        Row({space:8}) {
          Checkbox().select(this.node.checked).onChange((v:boolean)=>{ if (v!==this.node.checked) this.change(this.node.id,v); })
          Text(this.node.label).fontColor(this.role()).onClick(()=>this.change(this.node.id,!this.node.checked))
        }
      } else if (this.node.kind==='select') {
        Text(this.node.label).fontColor(this.role())
        Select(this.node.options.map((opt:RichChoice):SelectOption=>({value:opt.label})))
          .selected(this.node.options.findIndex((opt:RichChoice)=>opt.value===this.node.value))
          .onSelect((i:number)=>{if(this.node.options[i]) this.change(this.node.id,this.node.options[i].value);})
      } else if (this.node.kind==='input') {
        TextInput({text:this.node.value,placeholder:this.node.label}).accessibilityText(this.node.label)
          .onChange((v:string)=>{ if (v !== this.node.value) this.change(this.node.id,v); })
      } else if (this.node.kind==='math' || this.node.kind==='diagram') {
        AnswerFormula({text:this.node.text,kind:this.node.kind,ink:this.ink,dark:parseInt(this.ink.slice(1,3),16)>160})
      } else if (this.node.svg) {
        if (this.node.label) {Text(this.node.label).fontColor(this.role())}
        Image(this.vector(this.node.svg)).width('100%').aspectRatio(this.node.aspect || 1.5).objectFit(ImageFit.Contain).accessibilityText(this.node.label)
      } else if (this.node.kind === 'image' && this.node.media) {
        AnswerImage({node:this.node, actions:this.images, linked:this.linked})
      } else if (['video','audio','annotate'].includes(this.node.kind) && this.node.media) {
        AnswerMedia({node:this.node,card:this.card,changed:()=>this.change('',true)})
      } else if (this.node.kind==='icon') {
        Row({space:6}) { SymbolGlyph(this.icon()).fontSize(20).fontColor([this.role()]); Text(this.node.label || this.node.text).fontColor(this.role()) }
      } else if (this.node.kind==='stat') {
        Text(this.node.label).fontSize(13*this.textScale).fontColor($r('app.color.muted'))
        Text(this.node.text).fontSize(25*this.textScale).fontWeight(FontWeight.Bold).fontColor(this.role())
      } else if (this.node.kind==='markdown') {
        Text() {
          ForEach(messageSpans(this.node.text,true),(span:MessageSpan)=>{
            Span(span.text).fontWeight(span.bold?FontWeight.Bold:FontWeight.Normal)
              .decoration({type:span.url?TextDecorationType.Underline:TextDecorationType.None}).onClick(()=>{ if(span.url) this.openLink(span.url); })
          })
        }.fontSize(16*this.textScale).fontColor(this.role()).copyOption(CopyOptions.InApp)
      } else {
        Text(this.node.text || this.node.label).fontSize((this.node.kind==='heading'?19:16)*this.textScale)
          .fontWeight(this.node.kind==='heading'?FontWeight.Bold:FontWeight.Normal).fontFamily(this.node.kind==='code'?'monospace':'sans-serif')
          .fontColor(this.role()).copyOption(CopyOptions.InApp)
      }
    }.width('100%').alignItems(HorizontalAlign.Start)
  }
}

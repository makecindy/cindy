import { Row as Item, Workspace } from '../services/workspace';
import { managementText } from '../services/homeManagement';
import { PillAction, IconAction } from './Controls';

@Component
export struct CompanionHistory {
  workspace?: Workspace;
  @Prop message:string='';
  @Prop locale:string='zh-CN';
  @State private rows:Item[]=[];
  @State private busy:boolean=false;
  @State private failed:boolean=false;
  @State private rename:string='';
  @State private title:string='';
  private generation:number=0;

  aboutToAppear():void { this.load(); }
  aboutToDisappear():void { this.generation++; }

  private async load():Promise<void> {
    const turn=++this.generation;
    this.busy=true;
    this.failed=false;
    try {
      const rows=this.message ? await this.workspace!.directMessages(this.message) : await this.workspace!.topicRows();
      if (turn===this.generation) this.rows=rows;
    } catch { if(turn===this.generation) this.failed=true; }
    finally { if(turn===this.generation) this.busy=false; }
  }

  private async apply(id:string,value?:string):Promise<void> {
    if (this.busy) return;
    const turn=this.generation;
    this.busy=true;
    try {
      await this.workspace!.topicAction(id,value);
      if(turn!==this.generation) return;
      this.rename='';
      if (value!==undefined) await this.load();
    } catch {
      if(turn===this.generation) this.getUIContext().getPromptAction().showToast({message:$r('app.string.feedback_action_unavailable')});
    } finally { if(turn===this.generation) this.busy=false; }
  }

  build() {
    Column({space:12}) {
      if (this.rename) {
        Text(managementText(this.locale,'topic.renameTopicTitle')).fontSize(18).fontColor($r('app.color.ink'))
        TextInput({text:this.title,placeholder:managementText(this.locale,'topic.renameTopicPlaceholder')})
          .maxLength(80).onChange((v:string)=>{this.title=v;}).id('topic-name')
        Row({space:12}) {
          PillAction({label:$r('app.string.cancel'),available:!this.busy,onTap:()=>{this.rename='';}})
          PillAction({label:$r('app.string.save'),available:!this.busy && !!this.title.trim(),prominent:true,
            onTap:()=>this.apply(this.rename,this.title.trim())})
        }
      } else if (this.busy) {
        LoadingProgress().height(28).width(28)
      } else if (this.failed) {
        PillAction({label:$r('app.string.retry'),onTap:()=>this.load()})
      } else if (!this.rows.length) {
        Text($r('app.string.session_empty')).fontSize(15).fontColor($r('app.color.muted'))
      } else {
        List({ space:8 }) {
          ForEach(this.rows,(item:Item)=>{
            ListItem() {
              if (this.message) {
                Column({space:4}) {
                  Text(item.title+'  '+(item.stamp||'')).fontColor($r('app.color.muted')).fontSize(13)
                  Text(item.detail||'').copyOption(CopyOptions.InApp).fontColor($r('app.color.ink')).fontSize(16).lineHeight(24)
                }.width('100%').padding(12).alignItems(HorizontalAlign.Start)
              } else {
                Row() {
                Button({type:ButtonType.Normal}) {
                  Column({space:4}) {
                    Text(item.title).fontColor($r('app.color.ink')).fontSize(16).maxLines(2).textOverflow({overflow:TextOverflow.Ellipsis})
                    if (item.detail && item.detail!==item.title) {
                      Text(item.detail).fontColor($r('app.color.muted')).fontSize(14).maxLines(1).textOverflow({overflow:TextOverflow.Ellipsis})
                    }
                  }.alignItems(HorizontalAlign.Start).width('100%').padding(12)
                }.id('buddy-topic-'+item.id).layoutWeight(1).constraintSize({minHeight:52}).backgroundColor(Color.Transparent)
                  .onClick(()=>this.apply(item.id))
                IconAction({image:$r('app.media.message_edit'),controlId:'rename-topic-'+item.id,
                  label:$r('app.string.message_edit'),onTap:()=>{this.rename=item.id;this.title=item.title;}})
                }.width('100%')
              }
            }
          },(item:Item)=>JSON.stringify([item.id,item.title,item.detail]))
        }.layoutWeight(1).width('100%')
      }
    }.padding(16).layoutWeight(1).width('100%')
  }
}

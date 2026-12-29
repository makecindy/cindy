import { IncomingLinks, LinkHost, LinkReply } from '../services/incomingLinks';
import { managementText } from '../services/homeManagement';
import { OptionRow, PillAction } from './Controls';

@Component
export struct LinkInvitation {
  links?:IncomingLinks;
  @Prop locale:string='zh-CN';
  close:()=>void=()=>{};
  @State private result:LinkReply={phase:'loading'};
  @State private note:string='';
  @State private busy:boolean=false;
  private active:boolean=false;
  private provider:boolean=false;

  aboutToAppear():void {
    this.active=true;
    this.provider=this.links?.kind==='provider';
    this.run('start');
  }
  aboutToDisappear():void { this.active=false; }

  private copy(key:string):string {
    const r=this.result;
    return managementText(this.locale,(this.provider?'providerShare.link.':'groupInvite.')+key,
      { name:r.inviter || '',device:r.device || '',owner:r.owner || '',provider:r.provider || '',code:r.code || '' });
  }

  private async run(action:string,value:string=''):Promise<void> {
    if(this.busy || !this.links) return;
    this.busy=true;
    try {
      const reply=await this.links.run(action,value);
      if(!this.active) return;
      this.result=reply;
      if(reply.phase==='opened') this.close();
    } catch {
      if (this.active) this.result={phase:this.provider && action==='confirm'?'uncertain':'failed'};
    } finally { this.busy=false; }
  }

  @Builder
  paragraph(text:ResourceStr) {
    Text(text).fontSize(16).lineHeight(24).fontColor($r('app.color.ink')).width('100%')
  }

  build() {
    Scroll() {
      Column({space:16}) {
        if(this.busy) {
          LoadingProgress().height(28).width(28)
        } else if (this.result.phase==='failed' || this.result.phase==='offline') {
          if (this.result.phase==='offline') { this.paragraph(this.copy('offline')) }
          else { this.paragraph($r('app.string.feedback_action_unavailable')) }
          PillAction({label:$r('app.string.retry'),onTap:()=>this.run('start')})
        } else if (this.provider) {
          if (this.result.phase==='choose') {
            this.paragraph(this.copy('choose'))
            ForEach(this.result.hosts || [],(host:LinkHost)=>{
              OptionRow({label:host.name,control:'receive-share-'+host.id,action:()=>this.run('preview',host.id)})
            },(host:LinkHost)=>host.id)
          } else if(this.result.phase==='share') {
            this.paragraph(this.copy('heading'))
            this.paragraph(this.copy('body'))
            PillAction({label:this.copy('accept'),prominent:true,onTap:()=>this.run('confirm')}).id('receive-share-accept')
          } else {
            if (this.result.phase==='withdrawn') { this.paragraph($r('app.string.share_request_withdrawn')) }
            else { this.paragraph(this.copy(this.result.phase)) }
            if(this.result.phase==='pending') {
              PillAction({label:$r('app.string.retry'),onTap:()=>this.run('status')}).id('receive-share-status')
            }
          }
        } else if (this.result.phase==='invalid') {
          this.paragraph(this.copy('externalFormatError'))
        } else {
          if(this.result.name) {
            Text(this.result.name).fontSize(20).fontWeight(FontWeight.Medium).fontColor($r('app.color.ink')).width('100%')
          }
          if(this.result.inviter && this.result.phase!=='joined') { this.paragraph(this.copy('invitedBy')) }
          if (this.result.phase==='waiting') {
            this.paragraph(this.copy('pendingHint'))
            PillAction({label:this.copy('withdrawRequest'),onTap:()=>this.run('withdraw')}).id('join-group-withdraw')
          } else if(['join','joined','request'].includes(this.result.phase)) {
            if(this.result.phase==='request') {
              this.paragraph(this.copy('approvalRequiredHint'))
              TextInput({text:this.note,placeholder:this.copy('notePlaceholder')}).maxLength(100)
                .onChange((v:string)=>{this.note=v;})
            }
            PillAction({label:this.copy(this.result.phase==='request'?'requestJoin':this.result.phase==='joined'?'openGroup':'accept'),
              prominent:true,onTap:()=>this.run('confirm',this.note)}).id('join-group-confirm')
          }
        }
      }.width('100%').padding(12)
    }.width('100%').layoutWeight(1).align(Alignment.Top)
  }
}

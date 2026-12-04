import { util } from '@kit.ArkTS';
import { image } from '@kit.ImageKit';
import { ChoiceRow, PillAction } from './Controls';
import { Companion, CreationHost, Row, Workspace } from '../services/workspace';

interface CreationFailure { code?: string }

@Component
export struct BuddyCreate {
  workspace?:Workspace;
  @Prop hosts:CreationHost[] = [];
  @Prop devices:Row[] = [];
  @Prop buddies:Companion[] = [];
  close:(key:string)=>void = ()=>{};
  openImport:(hostId:string)=>void = ()=>{};
  @State private host:string = '';
  @State private kind:string = '';
  @State private name:string = '';
  @State private members:string[] = [];
  @State private preset:number = 0;
  @State private busy:boolean = false;
  @State private error:ResourceStr = '';
  @State private locked:boolean = false;
  private request:string = '';
  private live:boolean = false;
  private portraits:Resource[] = [$r('app.media.buddy_cindy'),$r('app.media.buddy_dash'),$r('app.media.buddy_lizi')];

  aboutToAppear():void { this.live = true; }
  aboutToDisappear():void { this.live = false; }

  private start(host:string, kind:string):void {
    this.host=host; this.kind=kind; this.request=util.generateRandomUUID(true);
    this.members=[]; this.name=''; this.error=''; this.locked=false;
  }
  private membersOnHost():Companion[] { return this.buddies.filter((row:Companion)=>row.host===this.host && !row.group && !row.actor); }
  private async portrait():Promise<string> {
    const manager=this.getUIContext().getHostContext()!.resourceManager;
    const bytes=await manager.getMediaContent(this.portraits[this.preset].id);
    const source=image.createImageSource(bytes.slice().buffer as ArrayBuffer);
    const packer=image.createImagePacker();
    try {
      const packed=await packer.packToData(source,{format:'image/jpeg',quality:72});
      return new util.Base64Helper().encodeToStringSync(new Uint8Array(packed));
    } finally { await packer.release(); await source.release(); }
  }
  private async submit():Promise<void> {
    if (this.busy || !this.workspace || !this.name.trim()) return;
    if (!this.hosts.some((h:CreationHost)=>h.id===this.host && (this.kind==='bot'?h.bot:h.group))) {
      this.error=$r('app.string.offline'); return;
    }
    this.busy=true; this.error='';
    try {
      const photo=this.kind==='bot'?await this.portrait():'';
      if (!this.live) return;
      this.locked=true;
      const key=await this.workspace.createHomeCompanion(this.host,this.kind,this.name.trim(),this.members,photo,this.request);
      if (this.live) this.close(key);
    } catch (reason) {
      if (this.live) {
        const code = (reason as CreationFailure)?.code || '';
        if (['CREATE_REJECTED', 'INVALID_PARAMS', 'BAD_INPUT', 'NOT_FOUND', 'PERMISSION_DENIED', 'CHANNEL_NOT_ALLOWED'].includes(code)) this.locked = false;
        this.error = $r('app.string.operation_failed');
      }
    } finally { this.busy=false; }
  }
  build() {
    Scroll() {
      Column({space:8}) {
        if (!this.host) {
          ForEach(this.hosts,(host:CreationHost)=>{
            if (host.bot) { ChoiceRow({label:$r('app.string.home_opt_add_buddy'),detail:this.devices.find((r:Row)=>r.id===host.id)?.title || host.id,
              control:'create-bot-'+host.id,action:()=>this.start(host.id,'bot')}) }
            if (host.group) { ChoiceRow({label:$r('app.string.home_opt_add_group'),detail:this.devices.find((r:Row)=>r.id===host.id)?.title || host.id,
              control:'create-group-'+host.id,action:()=>this.start(host.id,'group')}) }
            if (host.bot) { ChoiceRow({label:$r('app.string.companion_import_entry'),detail:this.devices.find((r:Row)=>r.id===host.id)?.title || host.id,
              control:'import-bot-'+host.id,action:()=>this.openImport(host.id)}) }
          },(h:CreationHost)=>h.id)
        } else {
          TextInput({text:this.name,placeholder:$r('app.string.home_opt_name')}).id('buddy-create-name').enabled(!this.locked && !this.busy)
            .maxLength(120).onChange((v:string)=>{this.name=v;})
          if (this.kind==='bot') {
            Row({space:8}) {
              ForEach(this.portraits,(portrait:Resource,i:number)=>{
                Button({type:ButtonType.Circle}) { Image(portrait).width(44).height(44).borderRadius(22) }
                  .width(48).height(48).padding(2).backgroundColor(this.preset===i?$r('app.color.action'):Color.Transparent)
                  .enabled(!this.locked && !this.busy).id('buddy-create-avatar-'+i).onClick(()=>{this.preset=i;})
              },(r:Resource)=>r.id.toString())
            }
          } else {
            ForEach(this.membersOnHost(),(row:Companion)=>{
              ChoiceRow({label:row.title,multi:true,selected:this.members.includes(row.id),control:'create-member-'+row.id,
                available:!this.locked && !this.busy && (this.members.includes(row.id)||this.members.length<6),
                action:()=>{this.members=this.members.includes(row.id)?this.members.filter((v:string)=>v!==row.id):this.members.concat(row.id);}})
            },(r:Companion)=>r.key)
          }
          if (this.error) { Text(this.error).fontColor($r('app.color.danger')) }
          PillAction({label:this.kind==='bot'?$r('app.string.home_opt_add_buddy'):$r('app.string.home_opt_add_group'),prominent:true,
            available:!this.busy && !!this.name.trim() && (this.kind==='bot' || !this.locked),onTap:()=>this.submit()})
        }
      }.width('100%')
    }.width('100%').layoutWeight(1)
  }
}

import { Workspace, Row as DeviceRow } from '../services/workspace';
import { ManagementView, ManageRow, ResourceDetail, ResourceAction, ManagedField } from '../services/homeManagement';
import { PillAction } from './Controls';

@Component
export struct HomeManagementPage {
  workspace?:Workspace;
  @Prop kind:string='';
  @Prop devices:DeviceRow[]=[];
  close:()=>void=()=>{};
  @State private host:string='';
  @State private layer:string='main';
  @State private busy:boolean=false;
  @State private problem:string='';
  @State private rows:ManageRow[]=[];
  @State private selected?:ManageRow=undefined;
  @State private collection?:ManageRow=undefined;
  @State private collectionActions:ResourceAction[]=[];
  openTask:(host:string,id:string)=>Promise<void>=async()=>{};
  @State private cursor:string='';
  @State private detail?:ResourceDetail=undefined;
  @State private action?:ResourceAction=undefined;
  @State private values:Record<string,string>={};
  @State private name:string='';
  @State private prompt:string='';
  @State private cron:string='';
  @State private zone:string='';
  private session?:ManagementView;
  private labels(k:string):string {return this.getUIContext().getHostContext()!.resourceManager.getStringByNameSync('manage_'+k);}
  private chooseHost():boolean {return !['accounts','devices'].includes(this.kind);}
  aboutToAppear():void{if(!this.chooseHost())this.selectHost('');}
  aboutToDisappear():void{this.session?.close();this.session=undefined;}
  private selectHost(id:string):void {
    this.session?.close();this.host=id;this.busy=false;this.rows=[];this.problem='';this.layer='main';this.selected=undefined;
    this.session=this.workspace!.management.open(this.kind,id);
    this.run(async(s:ManagementView)=>{this.rows=await s.list();});
  }
  private async run(work:(s:ManagementView)=>Promise<void>):Promise<void>{
    const s=this.session;if(!s||this.busy)return;this.busy=true;this.problem='';
    try{await work(s);}catch(e){if(s===this.session)this.problem=(e as Error).message;}
    finally{if(s===this.session)this.busy=false;}
  }
  private confirm(title:string,message:string):Promise<boolean>{
    return new Promise<boolean>((resolve: (value: boolean) => void): void => {
      AlertDialog.show({title,message,
      primaryButton:{value:$r('app.string.cancel'),action:()=>resolve(false)},
      secondaryButton:{value:$r('app.string.manage_allow'),action:()=>resolve(true)},cancel:()=>resolve(false)});
    });
  }
  private async loadCollection(s:ManagementView,append:boolean):Promise<void>{
    if(!this.collection)return;
    const page=await s.collection(this.collection.id,append?this.cursor:undefined);
    this.collectionActions=s.collectionActions();
    this.rows=append?[...this.rows,...page.rows]:page.rows;this.cursor=page.cursor;this.layer='collection';
  }
  private async perform(s:ManagementView,r:ManageRow,action:string):Promise<void>{
    this.selected=r;
    if(this.kind==='accounts'){
      if(await this.confirm(r.title,this.labels('account_switch')))await this.workspace!.switchAccount(r.id||undefined);
      return;
    }
    if(this.kind==='resources'){
      if(this.layer==='main'){this.collection=r;await this.loadCollection(s,false);}
      else{this.detail=await s.detail(r.id);this.layer='resource';}
      return;
    }
    if(this.kind==='devices'){
      if(action==='rename'){this.name=r.title;this.layer='rename';}
      else if(await this.confirm(r.title,this.labels('remove_explain'))){await s.device('remove',r.id);this.rows=await s.list();}
      return;
    }
    if(this.kind==='schedules'){
      if(action==='add'||action==='edit'){
        const f=action==='add'?undefined:await s.schedule(r.id);
        this.name=f?.name||'';this.prompt=f?.prompt||'';this.cron=f?.cron||'';this.zone=f?.zone||Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';this.layer='schedule';
      }else if(action==='history'){this.rows=await s.scheduleAction(action,r.id);this.layer='history';}
      else if(await this.confirm(this.labels(action),r.title)){await s.scheduleAction(action,r.id);this.rows=await s.list();}
      return;
    }
    if(this.kind==='plugins' && await this.confirm(this.labels(action),r.title)){
      await s.plugin(action,r.id,(message:string)=>this.confirm(r.title,message));this.rows=await s.list();
    }
  }
  private async save(s:ManagementView):Promise<void>{
    if(this.layer==='rename'){await s.device('rename',this.selected!.id,this.name);}
    else{await s.writeSchedule(this.selected?.id||'',{name:this.name,prompt:this.prompt,cron:this.cron,zone:this.zone});}
    this.layer='main';this.selected=undefined;
    this.rows=await s.list();
  }
  private back():boolean{
    if(this.busy){this.session?.close();this.close();return true;}
    if(this.layer==='fields'){this.layer=this.selected?'resource':'collection';return true;}
    if(this.layer==='resource'){this.run((s:ManagementView)=>this.loadCollection(s,false));return true;}
    if(this.layer!=='main'){this.layer='main';this.selected=undefined;this.run(async(s:ManagementView)=>{this.rows=await s.list();});return true;}
    if(this.chooseHost()&&this.host){this.session?.close();this.session=undefined;this.host='';this.rows=[];this.problem='';return true;}
    this.close();return true;
  }
  private updateField(id: string, value: string): void {
    const next: Record<string, string> = {};
    for (const key of Object.keys(this.values)) next[key] = this.values[key];
    next[id] = value;
    this.values = next;
  }
  @Builder fields(f:ManagedField) {
    Column(){
      Text(f.title).fontColor($r('app.color.ink'))
      if(f.kind==='toggle'){Toggle({type:ToggleType.Switch,isOn:this.values[f.id]==='true'}).onChange((on:boolean)=>this.updateField(f.id,String(on)))}
      else if(f.kind==='select'){Select(f.options.map((o:DeviceRow):SelectOption=>({value:o.title}))).onSelect((i:number)=>this.updateField(f.id,f.options[i].id))}
      else{TextInput({text:this.values[f.id]||''}).onChange((v:string)=>this.updateField(f.id,v))}
    }.alignItems(HorizontalAlign.Start).width('100%')
  }
  @Builder entry(r:ManageRow) {
    Column({space:4}){
      if(['accounts','resources'].includes(this.kind)){
        Button(r.title).backgroundColor(Color.Transparent).fontColor($r('app.color.ink')).onClick(()=>this.run((s:ManagementView)=>this.perform(s,r,'')))
      }else{Text(r.title).fontSize(17).fontColor($r('app.color.ink'))}
      if(r.detail){Text(r.detail).fontSize(14).fontColor($r('app.color.muted'))}
      if(r.actions.length){Flex({wrap:FlexWrap.Wrap}){
        ForEach(r.actions,(a:string)=>{PillAction({label:this.labels(a),available:!this.busy,onTap:()=>this.run((s:ManagementView)=>this.perform(s,r,a))})})
      }}
    }.id('management-row-'+r.id).width('100%').alignItems(HorizontalAlign.Start).padding({top:8,bottom:8})
  }
  build(){NavDestination(){Column({space:6}){
    if(this.chooseHost()&&!this.host){
      List(){ForEach(this.devices,(d:DeviceRow)=>{ListItem(){PillAction({label:d.title,available:!d.offline,onTap:()=>this.selectHost(d.id)})}.id('management-host-'+d.id)},(d:DeviceRow)=>d.id)
        if(!this.devices.length){ListItem(){Text($r('app.string.manage_empty'))}}
      }.id('management-hosts').layoutWeight(1).width('100%')
    }else if(this.layer==='rename'||this.layer==='schedule'){
      Scroll(){Column({space:8}){
        TextInput({text:this.name,placeholder:$r('app.string.manage_name')}).onChange((v:string)=>{this.name=v})
        if(this.layer==='schedule'){
          TextArea({text:this.prompt,placeholder:$r('app.string.manage_prompt')}).onChange((v:string)=>{this.prompt=v})
          TextInput({text:this.cron,placeholder:$r('app.string.manage_cron')}).onChange((v:string)=>{this.cron=v})
          TextInput({text:this.zone,placeholder:$r('app.string.manage_zone')}).onChange((v:string)=>{this.zone=v})
        }
        PillAction({label:$r('app.string.save'),available:!this.busy&&!!this.name.trim(),onTap:()=>this.run((s:ManagementView)=>this.save(s))})
      }}.layoutWeight(1)
    }else if(this.layer==='resource'&&this.detail){
      Scroll(){Column({space:8}){
        Text(this.detail.title).fontColor($r('app.color.ink')).fontSize(20)
        Text(this.detail.detail).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
        ForEach(this.detail.actions,(a:ResourceAction)=>{PillAction({label:a.title,onTap:()=>{this.action=a;this.values={};this.layer='fields';}})})
      }.width('100%').alignItems(HorizontalAlign.Start)}.layoutWeight(1)
    }else if(this.layer==='fields'&&this.action){
      Scroll(){Column({space:8}){
        ForEach(this.action.fields,(f:ManagedField)=>{this.fields(f)},(f:ManagedField)=>f.id)
        PillAction({label:this.action.title,available:!this.busy,onTap:()=>this.run(async(s:ManagementView)=>{
          const a=this.action!,id=this.selected?.id||'';if(a.confirmation && !await this.confirm(a.title,a.confirmation))return;
          const effects=await s.act(id,a.id,this.values);
          for (const e of effects) {
            if (e.kind==='toast' && e.value) this.getUIContext().getPromptAction().showToast({message:e.value});
            if (e.kind==='session') {await this.openTask(this.host,e.id);return;}
            if (e.kind==='resource') {
              const sets=await s.list();this.collection=sets.find((r:ManageRow)=>r.id===e.value);
              if(this.collection){await this.loadCollection(s,false);const r=this.rows.find((item:ManageRow)=>item.id===e.id);
                if(r){this.selected=r;this.detail=await s.detail(r.id);this.layer='resource';return;}}
              return;
            }
          }
          if (id){this.detail=await s.detail(id);this.layer='resource';} else {await this.loadCollection(s,false);}
        })})
      }}.layoutWeight(1)
    }else{
      if(this.layer==='collection'){
        ForEach(this.collectionActions,(a:ResourceAction)=>{PillAction({label:a.title,onTap:()=>{this.selected=undefined;this.action=a;this.values={};this.layer='fields';}})},(a:ResourceAction)=>a.id)
      }
      if(this.kind==='schedules'&&this.layer==='main'){PillAction({label:$r('app.string.manage_add'),onTap:()=>this.run((s:ManagementView)=>this.perform(s,{id:'',title:'',detail:'',actions:[]},'add'))})}
      if(this.kind==='accounts'){PillAction({label:$r('app.string.manage_account_add'),onTap:()=>this.run((s:ManagementView)=>this.perform(s,{id:'',title:this.labels('account_add'),detail:'',actions:[]},''))})}
      List(){ForEach(this.rows,(r:ManageRow)=>{ListItem(){this.entry(r)}},(r:ManageRow)=>JSON.stringify([r.id,r.title,r.detail,r.actions]))
        if(this.layer==='collection'&&this.cursor){ListItem(){PillAction({label:$r('app.string.older'),onTap:()=>this.run((s:ManagementView)=>this.loadCollection(s,true))})}}
        if(!this.rows.length&&!this.busy&&!this.problem){ListItem(){Text($r('app.string.manage_empty')).fontColor($r('app.color.muted')).padding(12)}}
      }.id('management-list').layoutWeight(1).width('100%').divider({strokeWidth:0.5,color:$r('app.color.chip')})
    }
    if(this.busy){LoadingProgress().id('management-loading').width(32).height(32)}
    if(this.problem){Text(this.problem).id('management-problem').fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
      PillAction({label:$r('app.string.refresh'),onTap:()=>this.selectHost(this.host)})}
  }.width('100%').height('100%').padding(12).backgroundColor($r('app.color.canvas'))}
    .title(this.layer==='collection'?this.collection?.title||this.labels(this.kind):this.labels(this.kind)).onBackPressed(()=>this.back())}
}

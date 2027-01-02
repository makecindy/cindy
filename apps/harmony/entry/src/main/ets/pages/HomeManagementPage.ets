import { Workspace, Row as DeviceRow } from '../services/workspace';
import { ManagementView, ManageRow, ResourceDetail, ResourceAction, ManagedField, ScheduleRunInfo, managementText } from '../services/homeManagement';
import { IconAction, PillAction } from './Controls';
import { DeviceManagementList, ManagementListRow } from './ManagementRows';
import { DeviceMachineStatusCard, PeerUpdateSheet, ScheduleRunDetailSheet, SessionImportSheet } from './HomeManagementSubsheets';
import { PluginDetailSheet } from './PluginSubsheets';
import { DeviceControls } from '../services/deviceControls';
import { ComputerSettingsSheet } from './ComputerSettingsSheet';
import { DeviceTerminalSheet } from './DeviceTerminalSheet';
import { ProviderSharesSheet } from './SettingsSubpages';
import { titleTypography } from './titleTypography';

@Component
export struct HomeManagementPage {
  @StorageProp('uiTypeScale') private uiScale: number = 1;
  workspace?:Workspace;
  @Prop locale:string='zh-CN';
  @Prop kind:string='';
  @Prop initialHost:string='';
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
  openUrl:(url:string)=>void=()=>{};
  showDeviceTasks:(id:string)=>void=()=>{};
  openDesktop:(id:string)=>void=()=>{};
  private controls?: DeviceControls;
  @State private controlActions:string[]=[];

  private openComputer(row:ManageRow):void {
    this.selected=row;
    this.layer='device';
    this.controlActions=[];
    const controls=this.session?.controls(row.id);
    this.controls=controls;
    if (!controls || row.device?.section==='other') return;
    controls.inspect().then((actions:string[])=>{
      if (controls===this.controls && this.selected?.id===row.id) this.controlActions=actions;
    }).catch(()=>{});
  }

  private controlLabel(action:string):string {
    if(action==='terminal')return this.copy('terminal.title');
    if(action==='lock')return this.copy('screen.lockButton');
    return this.copy('wol.'+action+'Button');
  }

  private async control(row:ManageRow,action:string):Promise<void> {
    const controls=this.controls;
    if (!controls || this.busy || row.id!==this.selected?.id || !this.controlActions.includes(action)) return;
    if (action==='terminal') { this.subsheet='terminal'; return; }
    const power=['shutdown','restart','sleep'].includes(action);
    const description=power ? managementText(this.locale,'wol.'+action+'ConfirmDescription',{name:row.title,appName:'Cindy'}) : row.title;
    if (!await this.confirm(this.controlLabel(action),description)) return;
    if (controls!==this.controls || this.selected?.id!==row.id || this.layer!=='device') return;
    this.run(async()=>{
      try {
        await controls.perform(action);
        const key=action==='lock'?'screen.locked':action==='wake'?'wol.feedback.sent':'wol.feedback.'+action+'Sent';
        if (this.controls===controls) this.getUIContext().getPromptAction().showToast({message:managementText(this.locale,key,{name:row.title})});
      } catch {
        if (this.controls===controls) this.getUIContext().getPromptAction().showToast({message:$r('app.string.feedback_action_unavailable')});
      }
    });
  }

  private canOpenComputer(row:ManageRow):boolean {
    return !!row.device?.ready && this.devices.some((d:DeviceRow)=>d.id===row.id && !d.offline);
  }
  @State private offlineExpanded:boolean=false;
  @State private otherExpanded:boolean=false;
  @State private query:string='';
  @State private statusFilter:string='all';
  private listScroller:ListScroller=new ListScroller();
  private renameOrigin:string='main';
  @State private cursor:string='';
  @State private detail?:ResourceDetail=undefined;
  @State private action?:ResourceAction=undefined;
  @State private values:Record<string,string>={};
  @State private name:string='';
  @State private prompt:string='';
  @State private cron:string='';
  @State private zone:string='';
  @State private scheduleDir:string='';
  @State private scheduleModel:string='';
  @State private subsheet:string='';
  @State private selectedRun?:ScheduleRunInfo=undefined;
  private session?:ManagementView;
  private labels(k:string):string {return this.getUIContext().getHostContext()!.resourceManager.getStringByNameSync('manage_'+k);}
  private copy(key:string):string {return managementText(this.locale,key);}
  private chooseHost():boolean {return this.kind!=='devices';}
  aboutToAppear():void {
    if (!this.chooseHost()) this.selectHost('');
    else if (this.initialHost && this.devices.some((d:DeviceRow)=>d.id===this.initialHost && !d.offline)) this.selectHost(this.initialHost);
  }
  aboutToDisappear():void{this.session?.close();this.session=undefined;}
  private selectHost(id:string):void {
    this.session?.close();this.host=id;this.busy=false;this.rows=[];this.problem='';this.layer='main';this.selected=undefined;
    this.query='';this.statusFilter='all';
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
    if(this.kind==='resources'){
      if(this.layer==='main'){this.collection=r;await this.loadCollection(s,false);}
      else{this.detail=await s.detail(r.id);this.layer='resource';}
      return;
    }
    if(this.kind==='devices'){
      if(action==='rename'){this.renameOrigin=this.layer;this.name=r.device?.rawName || '';this.layer='rename';}
      else if(action==='remove' && await this.confirm(r.title,this.labels('remove_explain'))){
        await s.device('remove',r.id);this.rows=await s.list();this.layer='main';this.selected=undefined;
      }
      return;
    }
    if(this.kind==='schedules'){
      if(action==='add'||action==='edit'){
        const f=action==='add'?undefined:await s.schedule(r.id);
        this.name=f?.name||'';this.prompt=f?.prompt||'';this.cron=f?.cron||'0 9 * * *';
        this.zone=f?.zone||Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
        this.scheduleDir=f?.workingDir||'';this.scheduleModel=f?.model||'';
        this.layer='schedule';
      }else if(action==='history'){this.rows=await s.scheduleAction(action,r.id);this.layer='history';}
      else if(await this.confirm(this.labels(action),r.title)){
        const before=this.rows;
        this.rows=s.scheduleRowsAfter(before,action,r.id);
        try{await s.scheduleAction(action,r.id);}catch(error){this.rows=before;throw error as Error;}
        this.rows=await s.list();
      }
      return;
    }
    if(this.kind==='plugins' && await this.confirm(this.labels(action),r.title)){
      await s.plugin(action,r.id,(message:string)=>this.confirm(r.title,message));this.rows=await s.list();
    }
  }
  private async save(s:ManagementView):Promise<void>{
    if(this.layer==='rename'){
      const id=this.selected!.id;await s.device('rename',id,this.name);this.rows=await s.list();
      this.selected=this.rows.find((item:ManageRow)=>item.id===id);
      this.layer=this.selected?this.renameOrigin:'main';return;
    }
    else{await s.writeSchedule(this.selected?.id||'',{name:this.name,prompt:this.prompt,cron:this.cron,zone:this.zone,workingDir:this.scheduleDir,model:this.scheduleModel});}
    this.layer='main';this.selected=undefined;
    this.rows=await s.list();
  }
  private back():boolean{
    if(this.busy){this.session?.close();this.close();return true;}
    if(this.layer==='rename'){this.layer=this.renameOrigin;return true;}
    if(this.layer==='device'){this.controls?.dispose();this.controls=undefined;this.layer='main';this.selected=undefined;return true;}
    if(this.layer==='fields'){this.layer=this.selected?'resource':'collection';return true;}
    if(this.layer==='resource'){this.run((s:ManagementView)=>this.loadCollection(s,false));return true;}
    if(this.layer!=='main'){this.layer='main';this.selected=undefined;this.run(async(s:ManagementView)=>{this.rows=await s.list();});return true;}
    if(this.chooseHost()&&this.host&&this.host!==this.initialHost){this.session?.close();this.session=undefined;this.host='';this.rows=[];this.problem='';return true;}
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
  private title():string {
    if(this.layer==='device') return this.selected?.title || this.copy('details');
    if(this.layer==='rename') return this.labels('rename');
    if(this.layer==='schedule') return this.labels(this.selected?.id?'edit':'add');
    if(this.layer==='history') return this.labels('history');
    if(this.layer==='fields') return this.action?.title||this.labels(this.kind);
    if(this.layer==='resource') return this.detail?.title||this.labels(this.kind);
    if(this.layer==='collection') return this.collection?.title||this.labels(this.kind);
    return this.labels(this.kind);
  }
  private filtered():ManageRow[] {
    if(this.layer!=='main' || (this.kind!=='schedules' && this.kind!=='plugins')) return this.rows;
    const query=this.query.trim().toLocaleLowerCase();
    return this.rows.filter((r:ManageRow)=>(!query||r.title.toLocaleLowerCase().includes(query)) &&
      (this.kind!=='schedules'||this.statusFilter==='all'||r.detail===this.statusFilter));
  }
  private act(row:ManageRow, action:string):void {
    this.run((s:ManagementView)=>this.perform(s,row,action));
  }
  private menu(row:ManageRow):MenuElement[] {
    return row.actions.map((key:string):MenuElement=>({value:this.labels(key),action:()=>this.act(row,key)}));
  }
  private sectionRows(prefix:string):ManageRow[] {
    const rows=this.filtered();
    return prefix ? rows.filter((row:ManageRow)=>row.id.startsWith(prefix)) : rows;
  }
  @Builder rowGroup(prefix:string, heading:string) {
    if(this.sectionRows(prefix).length){
      if(heading){ListItem(){Text(heading).fontSize(13*this.uiScale).fontColor($r('app.color.faint')).fontWeight(FontWeight.Medium)
        .width('100%').padding({left:28,right:20,top:12,bottom:8})}}
      ListItemGroup() {
        ForEach(this.sectionRows(prefix),(r:ManageRow)=>{
          ListItem(){
            ManagementListRow({title:r.title, subtitle:this.kind==='schedules'&&this.layer==='main'?
              this.copy('filters.'+r.detail)||r.detail:r.detail,
              icon:this.kind==='schedules'?$r('sys.symbol.clock'):this.kind==='resources'?$r('sys.symbol.folder'):undefined,
              control:'management-row-'+r.id, active:!this.busy, menu:this.menu(r),
              chevron:this.kind==='resources' || this.kind==='plugins' || (this.kind==='schedules'&&this.layer==='history'&&!!r.run),
              open:this.kind==='resources'?()=>this.act(r,''):
                this.kind==='plugins'?()=>{this.selected=r;this.subsheet='plugin-detail';}:
                this.kind==='schedules'&&this.layer==='main'?()=>this.act(r,'history'):
                this.kind==='schedules'&&this.layer==='history'&&r.run?()=>{this.selectedRun=r.run;this.subsheet='run-detail';}:undefined})
          }
        },(r:ManageRow)=>JSON.stringify(r))
      }.margin({left:16,right:16}).border({width:'1px',color:$r('app.color.line'),radius:12}).clip(true)
        .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:16})
    }
  }

  @Builder deviceDetails(r:ManageRow) {
    List({space:16}) {
      ListItemGroup() {
        ForEach(r.device?.fields||[],(field:DeviceRow)=>{
          ListItem(){Row({space:12}){
            Text(field.title).fontSize(16*this.uiScale).fontColor($r('app.color.ink')).layoutWeight(1)
            Text(field.detail).fontSize(15*this.uiScale).fontColor($r('app.color.muted')).textAlign(TextAlign.End)
              .constraintSize({maxWidth:'65%'}).copyOption(CopyOptions.InApp)
          }.id('management-field-'+field.id).width('100%').constraintSize({minHeight:52}).padding({left:16,right:16,top:10,bottom:10})}
        },(field:DeviceRow)=>JSON.stringify(field))
      }.margin({left:16,right:16}).backgroundColor($r('app.color.panel')).borderRadius(16).clip(true)
        .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:16,endMargin:16})
      ListItemGroup() {
        ForEach(r.actions,(action:string)=>{
          ListItem(){ ManagementListRow({title:this.labels(action),control:'device-detail-'+action, destructive:action==='remove',
            icon:action==='rename'?$r('sys.symbol.square_and_pencil'):$r('sys.symbol.trash'),open:()=>this.act(r,action)}) }
        },(action:string)=>action)
        if(this.canOpenComputer(r)) {
          ListItem(){ ManagementListRow({title:this.copy('tasks'),chevron:true,control:'device-detail-tasks',open:()=>this.showDeviceTasks(r.id)}) }
          ListItem(){ ManagementListRow({title:$r('app.string.task_desktop'),chevron:true,control:'device-detail-desktop',open:()=>this.openDesktop(r.id)}) }
          ListItem(){ ManagementListRow({title:this.copy('mcp.title'),chevron:true,control:'device-detail-mcp',open:()=>{this.subsheet='mcp';}}) }
          ListItem(){ ManagementListRow({title:$r('app.string.peer_update_title'),chevron:true,control:'device-detail-update',open:()=>{this.subsheet='peer-update';}}) }
          ListItem(){ ManagementListRow({title:$r('app.string.session_import_title'),chevron:true,control:'device-detail-import',open:()=>{this.subsheet='session-import';}}) }
          ListItem(){ ManagementListRow({title:$r('app.string.provider_shares_title'),chevron:true,control:'device-detail-shares',open:()=>{this.subsheet='provider-shares';}}) }
        }
      }.margin({left:16,right:16}).backgroundColor($r('app.color.panel')).borderRadius(16).clip(true)
        .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:16,endMargin:16})
      if(this.controlActions.length) {
        ListItemGroup() {
          ForEach(this.controlActions,(action:string)=>{
            if ((action==='wake' && !this.canOpenComputer(r)) || (action!=='wake' && this.canOpenComputer(r))) {
              ListItem(){ ManagementListRow({title:this.controlLabel(action),control:'device-control-'+action,chevron:action==='terminal',
                destructive:action==='shutdown'||action==='restart',open:()=>this.control(r,action)}) }
            }
          },(action:string)=>action)
        }.margin({left:16,right:16}).backgroundColor($r('app.color.panel')).borderRadius(16).clip(true)
          .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:16,endMargin:16})
      }
      if(this.canOpenComputer(r)) {
        ListItemGroup() {
          ListItem() { DeviceMachineStatusCard({ view: this.session, hostId: r.id }) }
        }.margin({left:16,right:16}).backgroundColor($r('app.color.panel')).borderRadius(16).clip(true)
      }
    }.id('device-details').width('100%').height('100%').scrollBar(BarState.Auto).contentStartOffset(16).contentEndOffset(24)
  }
  @Builder menus() {
    if(this.layer==='device' && this.selected && this.canOpenComputer(this.selected)) {
      IconAction({icon:$r('sys.symbol.desktop'),label:$r('app.string.task_desktop'),controlId:'management-desktop',
        onTap:()=>{if(this.selected && this.canOpenComputer(this.selected))this.openDesktop(this.selected.id);}}).margin({right:12})
    } else if(this.kind==='schedules'&&this.host&&this.layer==='main') {
      IconAction({icon:$r('sys.symbol.plus'),label:$r('app.string.manage_add'),controlId:'management-add',available:!this.busy,
        onTap:()=>this.act({id:'',title:'',detail:'',actions:[]},'add')}).margin({right:12})
    }
  }
  @Builder editor() {
    Scroll(){Column({space:8}){
      TextInput({text:this.name,placeholder:$r('app.string.manage_name')}).id('management-name').maxLength(this.layer==='rename'?64:undefined).fontSize(16*this.uiScale).onChange((v:string)=>{this.name=v})
      if(this.layer==='schedule'){
        TextArea({text:this.prompt,placeholder:$r('app.string.manage_prompt')}).onChange((v:string)=>{this.prompt=v})
        Text($r('app.string.schedule_cadence_presets')).fontSize(13*this.uiScale).fontColor($r('app.color.muted')).width('100%')
        Flex({ wrap: FlexWrap.Wrap }) {
          PillAction({label:$r('app.string.schedule_preset_hourly'),prominent:this.cron==='0 * * * *',onTap:()=>{this.cron='0 * * * *';}}).margin({ right: 8, bottom: 8 })
          PillAction({label:$r('app.string.schedule_preset_daily'),prominent:this.cron==='0 9 * * *',onTap:()=>{this.cron='0 9 * * *';}}).margin({ right: 8, bottom: 8 })
          PillAction({label:$r('app.string.schedule_preset_weekdays'),prominent:this.cron==='0 9 * * 1-5',onTap:()=>{this.cron='0 9 * * 1-5';}}).margin({ right: 8, bottom: 8 })
          PillAction({label:$r('app.string.schedule_preset_weekly'),prominent:this.cron==='0 9 * * 1',onTap:()=>{this.cron='0 9 * * 1';}}).margin({ right: 8, bottom: 8 })
        }.width('100%')
        TextInput({text:this.cron,placeholder:$r('app.string.manage_cron')}).onChange((v:string)=>{this.cron=v})
        TextInput({text:this.zone,placeholder:$r('app.string.manage_zone')}).onChange((v:string)=>{this.zone=v})
        TextInput({text:this.scheduleDir,placeholder:$r('app.string.schedule_workspace_placeholder')}).onChange((v:string)=>{this.scheduleDir=v})
        TextInput({text:this.scheduleModel,placeholder:$r('app.string.schedule_model_placeholder')}).onChange((v:string)=>{this.scheduleModel=v})
      }
      PillAction({label:$r('app.string.save'),prominent:true,available:!this.busy&&!!this.name.trim() && (this.layer!=='rename'||this.name.trim()!==this.selected?.device?.rawName),onTap:()=>this.run((s:ManagementView)=>this.save(s))})
    }.padding(16).width('100%')}.width('100%').height('100%').align(Alignment.Top).scrollBar(BarState.Auto)
  }
  @Builder devicePages() {
    Stack() {
      DeviceManagementList({rows:this.rows,locale:this.locale,busy:this.busy,failed:!!this.problem,
        offlineExpanded:$offlineExpanded,otherExpanded:$otherExpanded,scroller:this.listScroller,
        refresh:()=>this.run(async(s:ManagementView)=>{this.rows=await s.list();}),
        open:(r:ManageRow)=>this.openComputer(r),
        act:(r:ManageRow,key:string)=>this.act(r,key)})
        .visibility(this.layer==='main'?Visibility.Visible:Visibility.Hidden)
      if(this.selected && (this.layer==='device' || (this.layer==='rename' && this.renameOrigin==='device'))) {
        Column() { this.deviceDetails(this.selected) }
          .width('100%').height('100%').visibility(this.layer==='device'?Visibility.Visible:Visibility.Hidden)
      }
      if(this.layer==='rename') { this.editor() }
    }.width('100%').layoutWeight(1)
  }
  @Builder subsheetContent() {
    if (this.subsheet === 'peer-update' && this.selected) {
      PeerUpdateSheet({ view: this.session, hostId: this.selected.id, hostName: this.selected.title, close: () => { this.subsheet = ''; } })
    } else if (this.subsheet === 'session-import' && this.selected) {
      SessionImportSheet({
        view: this.session, hostId: this.selected.id, hostName: this.selected.title,
        onImported: (sessionId: string) => {
          const hid = this.selected?.id || '';
          this.subsheet = '';
          if (sessionId && hid) this.openTask(hid, sessionId);
        }
      })
    } else if (this.subsheet === 'provider-shares' && this.selected) {
      ProviderSharesSheet({ service: this.workspace?.settings, hostId:this.selected.id })
    } else if (this.subsheet === 'mcp' && this.selected) {
      ComputerSettingsSheet({ service:this.workspace?.settings, mcp:true, hostId:this.selected.id })
    } else if (this.subsheet === 'terminal' && this.selected && this.canOpenComputer(this.selected)) {
      DeviceTerminalSheet({ controls:this.controls,locale:this.locale,computer:this.selected.title })
    } else if (this.subsheet === 'plugin-detail' && this.selected) {
      PluginDetailSheet({
        view: this.session,
        rowId: this.selected.id,
        initialTitle: this.selected.title,
        openUrl: this.openUrl,
        onLifecycle: (action: string) => {
          const target = this.selected;
          this.subsheet = '';
          if (target) this.act(target, action);
        },
      })
    } else if (this.subsheet === 'run-detail' && this.selectedRun) {
      ScheduleRunDetailSheet({
        run: this.selectedRun,
        openSession: (sid: string) => {
          this.subsheet = '';
          if (sid && this.host) this.openTask(this.host, sid);
        }
      })
    }
  }
  build(){NavDestination(){Column(){
    if(this.problem){
      Column({space:8}) {
        Text(this.problem).id('management-problem').fontSize(14*this.uiScale).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
        PillAction({label:$r('app.string.refresh'),onTap:()=>this.selectHost(this.host)})
      }.width('100%').alignItems(HorizontalAlign.Start).padding({left:16,right:16,top:12,bottom:8})
    } else if(this.busy&&!this.rows.length) {
      LoadingProgress().id('management-loading').width(24).height(24).color($r('app.color.muted')).margin(12)
    }
    if(this.chooseHost()&&!this.host){
      List(){
        ForEach(this.devices,(d:DeviceRow,i:number)=>{
          ListItem(){
            ManagementListRow({title:d.title,subtitle:d.offline?this.copy('status.offline'):'',icon:$r('sys.symbol.desktop'),chevron:!d.offline,
              active:!d.offline, control:'management-host-'+d.id,open:()=>this.selectHost(d.id)})
          }.margin({left:16,right:16}).borderRadius({topLeft:i===0?16:0,topRight:i===0?16:0,
            bottomLeft:i===this.devices.length-1?16:0,bottomRight:i===this.devices.length-1?16:0}).clip(true)
        },(d:DeviceRow,i:number)=>JSON.stringify([d.id,d.title,d.offline,i,this.devices.length]))
        if(!this.devices.length){ListItem(){Text($r('app.string.no_hosts')).fontSize(15*this.uiScale)
          .fontColor($r('app.color.muted')).width('100%').padding(16)}}
      }.id('management-hosts').layoutWeight(1).width('100%').scrollBar(BarState.Auto).contentStartOffset(16).contentEndOffset(24)
        .divider({strokeWidth:'1px',color:$r('app.color.line'),startMargin:32,endMargin:32})
    }else if(this.kind==='devices'){
      this.devicePages()
    }else if(this.layer==='schedule'){
      Column() { this.editor() }.width('100%').layoutWeight(1)
    }else if(this.layer==='resource'&&this.detail){
      Scroll(){Column({space:8}){
        Text(this.detail.detail).fontColor($r('app.color.ink')).copyOption(CopyOptions.InApp)
        ForEach(this.detail.actions,(a:ResourceAction)=>{PillAction({label:a.title,onTap:()=>{this.action=a;this.values={};this.layer='fields';}})})
      }.width('100%').padding(16).alignItems(HorizontalAlign.Start)}.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Auto)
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
      }.padding(16).width('100%')}.width('100%').layoutWeight(1).align(Alignment.Top).scrollBar(BarState.Auto)
    }else{
      if(this.layer==='collection'){
        ForEach(this.collectionActions,(a:ResourceAction)=>{PillAction({label:a.title,onTap:()=>{this.selected=undefined;this.action=a;this.values={};this.layer='fields';}})},(a:ResourceAction)=>a.id)
      }
      if((this.kind==='schedules'||this.kind==='plugins')&&this.layer==='main') {
        Search({value:this.query,placeholder:this.copy(this.kind==='plugins'?'searchPlugins':'searchSchedules')})
          .id('management-search').fontColor($r('app.color.ink')).backgroundColor($r('app.color.chip'))
          .margin({left:16,right:16,top:12,bottom:8}).onChange((value:string)=>{this.query=value;})
        if(this.kind==='schedules') {
          Row({space:8}){ForEach(['all','active','paused'],(key:string)=>{
            PillAction({label:this.copy('filters.'+key),prominent:this.statusFilter===key,onTap:()=>{this.statusFilter=key;}})
          },(key:string)=>key)}.padding({left:16,right:16,bottom:8}).width('100%')
        }
      }
      List(){
        if(this.kind==='plugins'){
          this.rowGroup('installed:',this.copy('installed'))
          this.rowGroup('market:',this.labels('install'))
        }else if(this.kind==='usage'){
          this.rowGroup('plan:',this.copy('plans'))
          this.rowGroup('day:',this.labels('usage'))
        }else{this.rowGroup('','')}
        if(this.layer==='collection'&&this.cursor){ListItem(){PillAction({label:$r('app.string.older'),onTap:()=>this.run((s:ManagementView)=>this.loadCollection(s,true))})}}
        if(!this.filtered().length&&!this.busy&&!this.problem){ListItem(){Text($r('app.string.manage_empty')).fontSize(15*this.uiScale)
          .fontColor($r('app.color.muted')).padding(16)}}
      }.id('management-list').layoutWeight(1).width('100%').scrollBar(BarState.Auto).contentStartOffset(12).contentEndOffset(24)
    }
  }.width('100%').height('100%').backgroundColor($r('app.color.canvas'))
    .bindSheet(!!this.subsheet, this.subsheetContent(), {
      height: SheetSize.LARGE, dragBar: true, showClose: true, backgroundColor: $r('app.color.panel'),
      onWillDismiss: (event: DismissSheetAction) => { this.subsheet = ''; event.dismiss(); }
    })}
    .title(this.title(),titleTypography(this.uiScale,$r('app.color.canvas'))).menus(this.menus()).onBackPressed(()=>this.back())}
}
